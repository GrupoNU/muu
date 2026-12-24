package main

import (
	"context"
	"flag"
	"fmt"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// `muuctl signin forget` is the way out for a person whose mailbox password is
// the same text as an app password of theirs that no longer exists.
//
// muud remembers every secret it has recognized as an app password, because a
// deleted one can go on being accepted by Dovecot (docs/specs/
// L2-device-sessions.md §5.19). It cannot tell that memory from a mailbox
// password with the same text, and no waiting period would make it safe to
// guess. An operator who has asked the person can.

func signinCommand(ctx context.Context, e *env, args []string) error {
	if len(args) == 0 {
		return usageErrorf("signin needs a subcommand (forget)")
	}
	switch args[0] {
	case "forget":
		return signinForget(ctx, e, args[1:])
	case "help", "-h", "--help":
		out(e.stdout, signinUsage)
		return nil
	default:
		return usageErrorf("unknown signin subcommand %q", args[0])
	}
}

const signinUsage = `muuctl signin — what Muu remembers about sign-ins

Usage:
  muuctl signin forget <email>

Forgets the app passwords Muu has recognized at this mailbox's sign-ins. Use it
when a person's MAILBOX password is refused as an app password because one of
their former app passwords had the same text.

Do not use it for a mailbox whose app password was just deleted because it
leaked: until Dovecot forgets it too, it could then sign in as the mailbox
password.
`

// signinStore is what the command needs of the store.
type signinStore interface {
	GetAccountByEmailFold(ctx context.Context, email string) (store.Account, error)
	ForgetSigninSeen(ctx context.Context, accountID int64) ([]store.SigninSeen, error)
	AppendAudit(ctx context.Context, l store.AuditLine) error
}

func signinForget(ctx context.Context, e *env, args []string) error {
	fs := flag.NewFlagSet("signin forget", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	fs.Usage = func() { out(e.stderr, signinUsage) }
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	if fs.NArg() != 1 {
		return usageErrorf("signin forget takes one mailbox address")
	}
	st, err := openStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()
	return runSigninForget(ctx, e, st, fs.Arg(0))
}

func runSigninForget(ctx context.Context, e *env, st signinStore, email string) error {
	acct, err := st.GetAccountByEmailFold(ctx, email)
	if err != nil {
		return err
	}
	forgotten, err := st.ForgetSigninSeen(ctx, acct.ID)
	if err != nil {
		return err
	}
	if len(forgotten) == 0 {
		outf(e.stdout, "Nothing is remembered for %s.\n", acct.Email)
		return nil
	}
	for _, r := range forgotten {
		state := "still listed in Mailcow when last typed"
		if r.UnlistedSince != nil {
			state = "not listed in Mailcow since " + r.UnlistedSince.UTC().Format(time.RFC3339)
		}
		outf(e.stdout, "Forgot app password %d: last typed %s, %s.\n",
			r.AppPasswordID, r.LastSeenAt.UTC().Format(time.RFC3339), state)
	}
	outf(e.stdout, "\nThe mailbox password of %s works again within a minute. If the text is still that of an app\n"+
		"password that exists in Mailcow, it will be recognized again: change one of the two.\n", acct.Email)
	if err := st.AppendAudit(ctx, store.AuditLine{
		ActorID: "muuctl", Action: "signin.forget", Address: acct.Email, Result: "ok",
		Note: fmt.Sprintf("%d remembered app passwords", len(forgotten)),
	}); err != nil {
		e.logger.Warn("the memory was cleared, but its audit line could not be written", "error", err)
	}
	return nil
}
