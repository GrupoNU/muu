package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"time"

	"github.com/GrupoNU/muu/internal/config"
	"github.com/GrupoNU/muu/internal/epoch"
	"github.com/GrupoNU/muu/internal/store"
)

// `muuctl epoch` is for the one case muud cannot see by itself: a copy of the
// disk that was put back, with the database and the blobs together
// (docs/specs/L2-exact-changes.md §6).

const epochUsage = `muuctl epoch — which life of the store its ids and states are of

Usage:
  muuctl epoch show     print the epoch, since when, and whether the database is still the one it began in
  muuctl epoch renew    give the store another

Run "renew" after putting back a COPY OF THE DISK (a volume or a machine
snapshot), before or right after starting muud. Phones then compare the mail
they keep with the server's, once, and act on no message that is not the one
they show. After restoring a dump with pg_restore it is not needed: muud notices.

Messages that wait to be sent are held until Muu has looked for them in Sent,
because they may have left after the copy was made. Those it cannot tell about
wait for their owner, who can cancel them in Scheduled.

Renewing without need loses no mail and downloads none again. But whoever pressed
Send in the last seconds has to send again.
`

// checkEpoch does what muud does when it starts, for a command that may run before
// it. Without the blobs' directory it only knows what the database says of itself.
func checkEpoch(ctx context.Context, e *env, st epoch.Store) error {
	dir := os.Getenv("MUU_BLOB_ROOT")
	if dir == "" {
		dir = config.DefaultBlobRoot
	}
	if err := epoch.New(st, dir, e.logger).Check(ctx); err != nil {
		return fmt.Errorf("checking that the store is the one it was (if it was just restored, start muud first): %w", err)
	}
	return nil
}

type epochStore interface {
	Epoch(ctx context.Context) (store.Epoch, error)
	RenewEpoch(ctx context.Context, r store.Renewal) (string, error)
	CountHeldSends(ctx context.Context) (int, error)
	AppendAudit(ctx context.Context, l store.AuditLine) error
}

func epochCommand(ctx context.Context, e *env, args []string) error {
	if len(args) == 0 {
		return usageErrorf("epoch needs a subcommand (show or renew)")
	}
	if args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		out(e.stdout, epochUsage)
		return nil
	}
	if args[0] != "show" && args[0] != "renew" {
		return usageErrorf("unknown epoch subcommand %q", args[0])
	}
	fs := flag.NewFlagSet("epoch "+args[0], flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	fs.Usage = func() { out(e.stderr, epochUsage) }
	if err := fs.Parse(args[1:]); err != nil {
		return errUsage
	}
	if fs.NArg() != 0 {
		return usageErrorf("epoch %s takes no arguments", args[0])
	}
	st, err := openStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()
	return runEpoch(ctx, e, st, args[0] == "renew")
}

func runEpoch(ctx context.Context, e *env, st epochStore, renew bool) error {
	now, err := st.Epoch(ctx)
	if err != nil {
		return err
	}
	if !renew {
		outf(e.stdout, "epoch    %s\nsince    %s\nrenewed  %d times\n",
			now.Epoch, now.RenewedAt.UTC().Format(time.RFC3339), now.Renewals)
		if now.Moved {
			outln(e.stdout, "\nThe database is not the one this epoch began in. muud gives it another when it starts, or within half a minute.")
		}
		return nil
	}
	epoch, err := st.RenewEpoch(ctx, store.Renewal{Was: now.Epoch, Renewals: now.Renewals, LastID: now.LastID})
	if err != nil {
		return err
	}
	outf(e.stdout, "The epoch of the store was %s and is now %s.\nClients learn of it with their next request. muud does not have to be restarted.\n", now.Epoch, epoch)
	if held, err := st.CountHeldSends(ctx); err != nil {
		e.logger.Warn("the messages that are held could not be counted", "error", err)
	} else if held > 0 {
		outf(e.stdout, "%d messages that wait to be sent are held until muud has looked for them in Sent.\n", held)
	}
	if err := st.AppendAudit(ctx, store.AuditLine{
		ActorID: "muuctl", Action: "epoch.renew", Result: "ok", Note: now.Epoch + " -> " + epoch,
	}); err != nil {
		e.logger.Warn("the epoch was renewed, but its audit line could not be written", "error", err)
	}
	return nil
}
