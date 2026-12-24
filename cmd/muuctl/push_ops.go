package main

import (
	"bufio"
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"strings"
	"text/tabwriter"
	"time"

	"github.com/GrupoNU/muu/internal/config"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/push"
	"github.com/GrupoNU/muu/internal/store"
)

// The push commands that look at a running installation (docs/specs/L2-push.md
// §15). None shows an endpoint: it is the address of somebody's phone.

func pushStatus(ctx context.Context, e *env, args []string) error {
	fs := flag.NewFlagSet("push status", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	fs.Usage = func() {
		out(e.stderr, "Usage: muuctl push status\n\nShows the push subscriptions by service and state, and the queue.\n")
	}
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	if fs.NArg() != 0 {
		return usageErrorf("push status takes no arguments")
	}
	st, err := openStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()

	key, err := st.ActiveVAPIDKey(ctx)
	if errors.Is(err, store.ErrNotFound) {
		outln(e.stdout, "Server push has never been on: there is no key to sign notifications with.")
		return nil
	}
	if err != nil {
		return err
	}
	counts, err := st.PushSubscriptionCounts(ctx)
	if err != nil {
		return err
	}
	pending, oldest, err := st.PushQueue(ctx)
	if err != nil {
		return err
	}
	outf(e.stdout, "Signing key:  since %s\n", key.CreatedAt.Format(time.DateOnly))
	queue := fmt.Sprintf("%d waiting", pending)
	if oldest != nil {
		queue += ", the oldest for " + time.Since(*oldest).Round(time.Second).String()
	}
	outf(e.stdout, "Queue:        %s\n\n", queue)
	if len(counts) == 0 {
		outln(e.stdout, "No phone is subscribed.")
		return nil
	}
	w := tabwriter.NewWriter(e.stdout, 0, 0, 2, ' ', 0)
	outln(w, "SERVICE\tSTATE\tPHONES\tFAILING\tLAST ACCEPTED")
	for _, c := range counts {
		last := "never"
		if c.LastSuccess != nil {
			last = c.LastSuccess.UTC().Format("2006-01-02 15:04 UTC")
		}
		outf(w, "%s\t%s\t%d\t%d\t%s\n", c.Service, c.State, c.Count, c.Failing, last)
	}
	return w.Flush()
}

func pushVAPID(ctx context.Context, e *env, args []string) error {
	if len(args) == 0 {
		return usageErrorf("push vapid needs a subcommand (want show or rotate)")
	}
	fs := flag.NewFlagSet("push vapid "+args[0], flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	yes := false
	switch args[0] {
	case "show":
		fs.Usage = func() {
			out(e.stderr, "Usage: muuctl push vapid show\n\nPrints the public key that signs this installation's notifications.\n")
		}
	case "rotate":
		fs.BoolVar(&yes, "yes", false, "do not ask")
		fs.Usage = func() {
			out(e.stderr, `Usage: muuctl push vapid rotate [-yes]

Replaces the key that signs this installation's notifications. EVERY phone stops
being notified until its app is opened again: a subscription belongs to the key
it was made with. Do it if the key may have leaked, and not as a routine.

`)
			fs.PrintDefaults()
		}
	default:
		return usageErrorf("unknown push vapid subcommand %q (want show or rotate)", args[0])
	}
	if err := fs.Parse(args[1:]); err != nil {
		return errUsage
	}
	if fs.NArg() != 0 {
		return usageErrorf("push vapid %s takes no arguments", args[0])
	}
	st, err := openStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()

	key, err := st.ActiveVAPIDKey(ctx)
	if errors.Is(err, store.ErrNotFound) {
		return errors.New("there is no key yet: muud makes it the first time it starts with server push on")
	}
	if err != nil {
		return err
	}
	if args[0] == "show" {
		outln(e.stdout, key.PublicKey)
		return nil
	}

	keyring, err := crypto.LoadKeyring()
	if err != nil {
		return err
	}
	counts, err := st.PushSubscriptionCounts(ctx)
	if err != nil {
		return err
	}
	var phones int64
	for _, c := range counts {
		phones += c.Count
	}
	if !yes {
		outf(e.stderr, "This destroys %d subscription(s). Those phones are not notified again until their app is opened.\n"+
			"Type \"rotate\" to go on: ", phones)
		line, err := bufio.NewReader(io.LimitReader(e.stdin, 100)).ReadString('\n')
		if err != nil && !errors.Is(err, io.EOF) {
			return fmt.Errorf("reading the answer: %w", err)
		}
		if strings.TrimSpace(line) != "rotate" {
			return errors.New("nothing was changed")
		}
	}
	destroyed, err := push.RotateKey(ctx, st, keyring)
	if err != nil {
		return err
	}
	outf(e.stdout, "The key was replaced and %d subscription(s) destroyed. muud notices within seconds; no restart is needed.\n", destroyed)
	return nil
}

func pushTest(ctx context.Context, e *env, args []string) error {
	fs := flag.NewFlagSet("push test", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	fs.Usage = func() {
		out(e.stderr, `Usage: muuctl push test <email>

Sends a test notification to every phone subscribed to an account, and says what
the push service answered. "accepted" means that the service took it: whether the
phone showed it, only the phone can say.

It reads MUU_PUSH_ALLOW and MUU_MASTER_KEY as muud does: run it in muud's
container.
`)
	}
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	if fs.NArg() != 1 {
		return usageErrorf("push test needs one email address")
	}
	cfg, err := config.LoadPush()
	if err != nil {
		return err
	}
	allow, err := push.ParseAllow(cfg.Allow)
	if err != nil {
		return fmt.Errorf("MUU_PUSH_ALLOW: %w", err)
	}
	keyring, err := crypto.LoadKeyring()
	if err != nil {
		return err
	}
	st, err := openStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()
	account, err := st.GetAccountByEmail(ctx, fs.Arg(0))
	if err != nil {
		return err
	}
	results, err := push.Test(ctx, push.TestOptions{Store: st, Keyring: keyring, Allow: allow, SendTimeout: cfg.SendTimeout}, account.ID)
	if err != nil {
		return err
	}
	if len(results) == 0 {
		return fmt.Errorf("no phone is subscribed to %s", account.Email)
	}
	w := tabwriter.NewWriter(e.stdout, 0, 0, 2, ' ', 0)
	outln(w, "SUBSCRIPTION\tSERVICE\tSTATE\tRESULT")
	accepted := 0
	for _, r := range results {
		if r.Accepted {
			accepted++
		}
		outf(w, "%s\t%s\t%s\t%s in %s\n", r.ID, r.Service, r.State, r.Outcome, r.Took.Round(time.Millisecond))
	}
	if err := w.Flush(); err != nil {
		return err
	}
	if accepted == 0 {
		return errors.New("no notification was accepted")
	}
	return nil
}
