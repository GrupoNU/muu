package main

import (
	"context"
	"errors"
	"flag"
	"fmt"

	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/push"
	"github.com/GrupoNU/muu/internal/store"
)

func keyCommand(ctx context.Context, e *env, args []string) error {
	if len(args) == 0 {
		return usageErrorf("key needs a subcommand (generate, rotate)")
	}
	switch args[0] {
	case "generate":
		return keyGenerate(e, args[1:])
	case "rotate":
		return keyRotate(ctx, e, args[1:])
	default:
		return usageErrorf("unknown key subcommand %q (want generate or rotate)", args[0])
	}
}

// keyGenerate prints a fresh master key.
//
// The key goes to stdout and nowhere else: not to a file, not to a log, not
// into the repository. Writing it somewhere is the operator's decision, made
// with their own secret manager, and a CLI that helpfully dropped a master key
// into a file would be creating a copy nobody asked for.
func keyGenerate(e *env, args []string) error {
	fs := flag.NewFlagSet("key generate", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	id := fs.Uint("id", 1, "key id to label the output with (1-255)")
	bare := fs.Bool("bare", false, "print only the base64 key, without the id prefix or guidance")
	fs.Usage = func() {
		out(e.stderr, "Usage: muuctl key generate [-id N] [-bare]\n\n"+
			"Prints a new AES-256 master key. Nothing is written to disk.\n\n")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	if fs.NArg() != 0 {
		return usageErrorf("key generate takes no arguments")
	}
	if *id == 0 || *id > 255 {
		return usageErrorf("key id must be between 1 and 255, got %d", *id)
	}

	material, err := crypto.GenerateKey()
	if err != nil {
		return err
	}
	encoded := crypto.EncodeKey(material)

	if *bare {
		outln(e.stdout, encoded)
		return nil
	}

	// The guidance goes to stderr so that `muuctl key generate | ...` still
	// pipes only the key itself.
	outf(e.stdout, "%d:%s\n", *id, encoded)
	outf(e.stderr, `
Set this as %s (or put it in a file named by %s).

  %s="%d:%s"

Keep it outside the database: a database dump plus this key is a full
credential compromise, and a dump without it is useless. Losing it means every
provisioned account must be provisioned again.

To rotate later, put the NEW key first and keep the old one loaded:

  %s="2:<new key>,%d:<this key>"

then run "muuctl key rotate", and only remove the old key once
"muuctl account list" shows no account still using it.
`, crypto.EnvMasterKey, crypto.EnvMasterKeyFile,
		crypto.EnvMasterKey, *id, encoded, crypto.EnvMasterKey, *id)
	return nil
}

// keyRotate re-seals every stored credential under the primary key.
//
// It is step 3 of the rotation procedure documented in internal/crypto. The
// operation is idempotent and interruptible: a row already under the primary
// key is verified and skipped, so the command may be re-run after a failure or
// a Ctrl-C without doing damage.
func keyRotate(ctx context.Context, e *env, args []string) error {
	fs := flag.NewFlagSet("key rotate", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	dryRun := fs.Bool("dry-run", false, "report what would be re-sealed without writing anything")
	fs.Usage = func() {
		out(e.stderr, "Usage: muuctl key rotate [-dry-run]\n\n"+
			"Re-seals every stored credential, and the keys of the phones signed in,\n"+
			"under the primary key of MUU_MASTER_KEY.\n"+
			"Load both the new and the old key before running this, and restart muud with\n"+
			"them first: a muud still running with the old key alone goes on sealing with it.\n\n")
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	if fs.NArg() != 0 {
		return usageErrorf("key rotate takes no arguments")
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

	accounts, err := st.ListAccounts(ctx)
	if err != nil {
		return err
	}

	primary := keyring.PrimaryID()
	outf(e.stdout, "Primary key is %d; keys loaded: %v.\n", primary, keyring.IDs())

	var resealed, alreadyCurrent, skipped, failed int
	for _, a := range accounts {
		if len(a.IMAPAppPassword) == 0 {
			// A pending account has no credential to rotate.
			skipped++
			continue
		}

		aad := crypto.AccountAAD(a.ID)
		envelope, changed, err := keyring.Rotate(a.IMAPAppPassword, aad)
		if err != nil {
			// One unreadable row must not stop the pass: the remaining
			// accounts are still rotatable, and stopping would leave the
			// deployment unable to drop the old key at all. Every failure is
			// reported and the command exits non-zero at the end.
			failed++
			outf(e.stderr, "  account %d (%s): %v\n", a.ID, a.Email, err)
			if errors.Is(err, crypto.ErrUnknownKey) {
				outf(e.stderr,
					"    this row needs a key that is not loaded; add it to %s and re-run\n",
					crypto.EnvMasterKey)
			}
			continue
		}
		if !changed {
			alreadyCurrent++
			continue
		}

		if *dryRun {
			outf(e.stdout, "  would re-seal account %d (%s)\n", a.ID, a.Email)
			resealed++
			continue
		}

		if err := st.SetAccountCredentials(ctx, a.ID, a.IMAPUsername, envelope); err != nil {
			failed++
			outf(e.stderr, "  account %d (%s): storing the re-sealed credential: %v\n",
				a.ID, a.Email, err)
			continue
		}
		resealed++
		e.logger.Debug("re-sealed credential", "account_id", a.ID, "key_id", primary)
	}

	// What server push keeps sealed: the application server key and what
	// addresses each phone. All or nothing, unlike the accounts: a value that
	// does not open means the old key is still needed.
	pushMoved, err := push.Reseal(ctx, st, keyring, *dryRun)
	if err != nil {
		failed++
		outf(e.stderr, "  server push: %v\n", err)
	}
	resealed += pushMoved
	if pushMoved > 0 && !*dryRun {
		outf(e.stdout, "Server push: %d value(s) moved. If muud was not restarted with the new key first, "+
			"a phone may have subscribed meanwhile under the old one: run this again before removing it.\n", pushMoved)
	}

	verb := "Re-sealed"
	if *dryRun {
		verb = "Would re-seal"
	}
	outf(e.stdout, "%s %d credential(s); %d already current, %d without a credential, %d failed.\n",
		verb, resealed, alreadyCurrent, skipped, failed)

	devices, devicesFailed, err := resealDevices(ctx, e, st, keyring, *dryRun)
	if err != nil {
		return fmt.Errorf("the phones signed in: %w; the old key must stay loaded", err)
	}
	outf(e.stdout, "%s the keys of %d device session(s); %d failed.\n", verb, devices, devicesFailed)
	resealed += devices

	if failed+devicesFailed > 0 {
		return fmt.Errorf("%d credential(s) and %d device session(s) could not be rotated; the old key must stay loaded",
			failed, devicesFailed)
	}
	if !*dryRun && resealed > 0 {
		outf(e.stdout,
			"Every credential is now under key %d. "+
				"Verify with \"muuctl account list\", then remove the old key from %s.\n",
			primary, crypto.EnvMasterKey)
	}
	return nil
}

// deviceKeyStore is the part of the store the keys of the phones need.
type deviceKeyStore interface {
	SealedDeviceKeys(ctx context.Context, afterID int64, limit int) ([]store.SealedDeviceKey, error)
	ResealDeviceKey(ctx context.Context, sessionID int64, was, sealed []byte) error
}

// deviceKeyPage is how many sessions are read at a time.
const deviceKeyPage = 500

// resealDevices re-seals what the refresh tokens of each device session are
// derived from. Without it, taking the old key out would leave every phone
// unable to refresh. One that cannot be read does not stop the others.
func resealDevices(ctx context.Context, e *env, st deviceKeyStore, keyring *crypto.Keyring, dryRun bool) (resealed, failed int, err error) {
	var after int64
	for {
		page, err := st.SealedDeviceKeys(ctx, after, deviceKeyPage)
		if err != nil {
			return resealed, failed, err
		}
		for _, k := range page {
			after = k.SessionID
			sealed, changed, err := keyring.Rotate(k.Sealed, crypto.SessionAAD(k.PublicID))
			if err == nil && changed && !dryRun {
				err = st.ResealDeviceKey(ctx, k.SessionID, k.Sealed, sealed)
			}
			switch {
			case err != nil:
				failed++
				outf(e.stderr, "  device session %s: %v\n", k.PublicID, err)
			case changed:
				resealed++
			}
		}
		if len(page) < deviceKeyPage {
			return resealed, failed, nil
		}
	}
}

// compile-time assertion that the store satisfies what key rotate needs, so a
// signature change in internal/store fails here rather than at runtime.
var _ interface {
	ListAccounts(context.Context) ([]store.Account, error)
	SetAccountCredentials(context.Context, int64, string, []byte) error
} = (*store.Store)(nil)
