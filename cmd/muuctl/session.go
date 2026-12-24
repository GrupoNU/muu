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

	"github.com/GrupoNU/muu/internal/provision"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// `muuctl session` shows who is signed in from a phone or a portal, and ends
// what an operator says (docs/specs/L2-device-sessions.md §5.13). A revocation
// written here holds from the next request; the daemon closes what was left open
// within half a minute.

func sessionCommand(ctx context.Context, e *env, args []string) error {
	if len(args) == 0 {
		return usageErrorf("session needs a subcommand (list, revoke)")
	}
	switch args[0] {
	case "list":
		return sessionList(ctx, e, args[1:])
	case "revoke":
		return sessionRevoke(ctx, e, args[1:])
	case "help", "-h", "--help":
		out(e.stdout, sessionUsage)
		return nil
	default:
		return usageErrorf("unknown session subcommand %q (want list or revoke)", args[0])
	}
}

const sessionUsage = `muuctl session — the phones and portals signed in

Usage:
  muuctl session list   [-account <email>] [-all]
  muuctl session revoke (-id <dv_...> | -account <email>) [-wipe [-yes]]

list shows the sessions that are alive; -all, also what is left of the others.
What a device and an app are called is what they said, and nobody checked it.

revoke ends one phone, or every phone of a mailbox. The person can sign in again
with their password: if somebody else has it, change it first. -wipe also asks
the phone to erase the mail it keeps, which it does the next time it connects;
messages it had not sent yet are lost. It asks first; -yes is for scripts. With
-id it also works on a session that is over, as one is after the password changed.
The webmail and portals are not touched.
`

// sessionStore is what the commands need of the store.
type sessionStore interface {
	GetAccountByEmailFold(ctx context.Context, email string) (store.Account, error)
	ListSessions(ctx context.Context, accountID int64, now time.Time) ([]store.SessionLine, error)
	EndDevices(ctx context.Context, f store.DeviceFilter, reason string, wipe bool, actor string, now time.Time) ([]int64, error)
	OrderWipe(ctx context.Context, accountID int64, id session.DeviceID, actor string, now time.Time) (bool, error)
}

func sessionList(ctx context.Context, e *env, args []string) error {
	fs := flag.NewFlagSet("session list", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	account := fs.String("account", "", "only this mailbox")
	all := fs.Bool("all", false, "also the sessions that are over")
	fs.Usage = func() { out(e.stderr, sessionUsage) }
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	if fs.NArg() != 0 {
		return usageErrorf("session list takes no arguments")
	}
	st, err := openStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()
	return runSessionList(ctx, e, st, *account, *all, time.Now())
}

func runSessionList(ctx context.Context, e *env, st sessionStore, account string, all bool, now time.Time) error {
	id, err := accountIDOf(ctx, st, account)
	if err != nil {
		return err
	}
	lines, err := st.ListSessions(ctx, id, now)
	if err != nil {
		return err
	}
	w := tabwriter.NewWriter(e.stdout, 0, 4, 2, ' ', 0)
	outln(w, "ID\tMAILBOX\tKIND\tDEVICE\tAPP\tSIGNED IN\tLAST SEEN\tSTATE")
	n := 0
	for _, l := range lines {
		state := stateOf(l)
		if state != "active" && !all {
			continue
		}
		n++
		seen := "never"
		if l.LastSeenAt != nil {
			seen = l.LastSeenAt.UTC().Format(time.DateTime)
		}
		outf(w, "%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n", l.PublicID, orDash(l.Email), l.Kind,
			orDash(strings.TrimSpace(l.DeviceName+" "+platformOf(l.Platform))), orDash(l.ClientName),
			l.CreatedAt.UTC().Format(time.DateTime), seen, state)
	}
	if err := w.Flush(); err != nil {
		return err
	}
	outf(e.stdout, "%d session(s). Times are UTC.\n", n)
	return nil
}

// stateOf says where a session is, and of an order to erase whether the phone
// has had it.
func stateOf(l store.SessionLine) string {
	switch {
	case l.RevokedAt == nil && l.Over == "":
		return "active"
	case l.RevokedAt == nil:
		return "over: " + l.Over
	case l.Wipe && l.SignaledAt == nil:
		return "revoked: " + l.Reason + "; the phone has not been told to erase yet"
	case l.Wipe:
		return "revoked: " + l.Reason + "; told to erase " + l.SignaledAt.UTC().Format(time.DateTime)
	}
	return "revoked: " + l.Reason
}

func platformOf(p string) string {
	if p == "" || p == "unknown" {
		return ""
	}
	return "(" + p + ")"
}

func sessionRevoke(ctx context.Context, e *env, args []string) error {
	fs := flag.NewFlagSet("session revoke", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	id := fs.String("id", "", "one session, as session list shows it")
	account := fs.String("account", "", "every phone of this mailbox")
	wipe := fs.Bool("wipe", false, "also ask the phone to erase the mail it keeps")
	yes := fs.Bool("yes", false, "do not ask before -wipe")
	fs.Usage = func() { out(e.stderr, sessionUsage) }
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	if fs.NArg() != 0 || (*id == "") == (*account == "") {
		return usageErrorf("session revoke needs -id or -account, and only one of them")
	}
	if *id != "" && !strings.HasPrefix(*id, "dv_") {
		return usageErrorf("%q is not a phone's session: their ids begin with dv_", *id)
	}
	if *wipe && !*yes {
		if err := confirmWipe(e, *id, *account); err != nil {
			return err
		}
	}
	st, err := openStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()
	return runSessionRevoke(ctx, e, st, *id, *account, *wipe, time.Now())
}

// confirmWipe asks before what cannot be taken back.
func confirmWipe(e *env, id, account string) error {
	who := "the phone " + id
	if account != "" {
		who = "EVERY phone of " + account
	}
	outf(e.stderr, "This ends the session of %s and has it erase the mail it keeps. Messages it had not sent yet are lost.\n"+
		"Type \"erase\" to go on: ", who)
	line, err := bufio.NewReader(io.LimitReader(e.stdin, 100)).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("reading the answer: %w", err)
	}
	if strings.TrimSpace(line) != "erase" {
		return errors.New("nothing was changed")
	}
	return nil
}

func runSessionRevoke(ctx context.Context, e *env, st sessionStore, id, account string, wipe bool, now time.Time) error {
	filter := store.DeviceFilter{ID: session.DeviceID(id)}
	if account != "" {
		accountID, err := accountIDOf(ctx, st, account)
		if err != nil {
			return err
		}
		filter.AccountID = accountID
	}
	ended, err := st.EndDevices(ctx, filter, session.ReasonAdminRevoked, wipe, "muuctl", now)
	if err != nil {
		return err
	}
	if len(ended) == 0 {
		if id != "" && wipe {
			// Also one that is over: a phone is often reported after the password
			// was changed, which closed it.
			there, err := st.OrderWipe(ctx, 0, session.DeviceID(id), "muuctl", now)
			if err != nil {
				return err
			}
			if there {
				outln(e.stdout, "That session was over already. The phone is told to erase its mail the next time it asks.")
				return nil
			}
			return fmt.Errorf("there is no session %s", id)
		}
		if id != "" {
			return fmt.Errorf("no session %s is alive", id)
		}
		outf(e.stdout, "%s has no phone signed in.\n", account)
		return nil
	}
	outf(e.stdout, "Ended %d session(s). Each phone finds out the next time it connects.\n", len(ended))
	if wipe {
		outln(e.stdout, "It is then told to erase its mail; `muuctl session list -all` shows when it was.")
	}
	return nil
}

func accountIDOf(ctx context.Context, st sessionStore, email string) (int64, error) {
	if email == "" {
		return 0, nil
	}
	acct, err := st.GetAccountByEmailFold(ctx, provision.NormalizeAddress(email))
	if err != nil {
		return 0, fmt.Errorf("%s: %w", email, err)
	}
	return acct.ID, nil
}
