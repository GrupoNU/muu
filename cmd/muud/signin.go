package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmaphttp"
	"github.com/GrupoNU/muu/internal/mailcow"
	"github.com/GrupoNU/muu/internal/metrics"
	"github.com/GrupoNU/muu/internal/store"
)

// signinStore is what the sign-in wiring needs of the store.
type signinStore interface {
	authn.SeenStore
	GetAccount(ctx context.Context, id int64) (store.Account, error)
	ActiveCredential(ctx context.Context, accountID int64) (store.CredentialRecord, error)
	ListAccounts(ctx context.Context) ([]store.Account, error)
	AppendAudit(ctx context.Context, l store.AuditLine) error
}

// buildSigninClassifier assembles what tells an app password from the mailbox
// password at sign-in (docs/specs/L2-device-sessions.md §5.21), or returns nil
// when the installation has no Mailcow API key.
//
// The key is the daemon's write key, the only one muud holds, used here for
// reads alone. Without it the webmail accepts what Dovecot accepts, as it
// always has, and the startup log says what that leaves open.
func buildSigninClassifier(st signinStore, keyring *crypto.Keyring, ttl time.Duration, logger *slog.Logger) (*authn.Classifier, error) {
	mcCfg, ok, err := mailcow.LoadWriteConfig()
	if err != nil {
		return nil, fmt.Errorf("loading the Mailcow key for sign-in: %w", err)
	}
	if !ok {
		logger.Warn("sign-in: without a Mailcow API key Muu cannot tell an app password from the mailbox "+
			"password; an app password that can only read mail can also send mail and create forwarding "+
			"rules in the webmail", "fix", mailcow.EnvWriteKey+" enables the check")
		return nil, nil //nolint:nilnil // "no key" is a supported, non-error outcome
	}
	mc, err := mailcow.New(mcCfg)
	if err != nil {
		return nil, fmt.Errorf("building the Mailcow client for sign-in: %w", err)
	}
	key, err := keyring.Derive(authn.SeenKeyLabel)
	if err != nil {
		return nil, fmt.Errorf("deriving the key that remembers app passwords: %w", err)
	}
	c, err := authn.New(authn.Config{
		Mailcow: mc, Own: ownCredentials{st: st, keyring: keyring},
		Seen: st, SeenKey: key, SeenTTL: ttl, Logger: logger,
	})
	if err != nil {
		return nil, fmt.Errorf("MUU_SIGNIN_SEEN_TTL: %w", err)
	}
	return c, nil
}

// ownCredentials reads what Muu runs an account on: the registry row for its
// id and origin, the account row for the sealed secret.
type ownCredentials struct {
	st      signinStore
	keyring *crypto.Keyring
}

func (o ownCredentials) OwnCredential(ctx context.Context, accountID int64) (authn.OwnCredential, error) {
	var own authn.OwnCredential
	rec, err := o.st.ActiveCredential(ctx, accountID)
	switch {
	case err == nil:
		own.Minted = rec.Source == "muu"
		if rec.MailcowAppPasswordID != nil {
			own.ID = *rec.MailcowAppPasswordID
		}
	case !errors.Is(err, store.ErrNotFound):
		return own, err
	}
	acct, err := o.st.GetAccount(ctx, accountID)
	if err != nil {
		return own, err
	}
	secret, err := o.keyring.Open(acct.IMAPAppPassword, crypto.AccountAAD(accountID))
	if err != nil {
		return own, fmt.Errorf("opening the stored credential of account %d: %w", accountID, err)
	}
	own.Secret = string(secret)
	return own, nil
}

// signinCheckAccounts is how many mailboxes the startup check tries before it
// reports a problem: one with a credential of its own must not stand for all.
const signinCheckAccounts = 3

// The wait before repeating a startup check that failed: a minute at first,
// for a Mailcow that is still starting, then longer.
const (
	signinCheckRetry    = time.Minute
	signinCheckRetryMax = 15 * time.Minute
)

// watchSignin proves that app passwords can really be told apart here, and
// says so either way. A key that lists app passwords without their hashes, or
// that Mailcow refuses from this address, would otherwise look like protection
// and be none: every sign-in would count as unverifiable.
//
// It repeats until it succeeds, so that a Mailcow that was not up yet does not
// leave a warning as the last word. Each different failure is logged once.
func watchSignin(ctx context.Context, c *authn.Classifier, st signinStore, retry time.Duration, logger *slog.Logger) {
	reported := ""
	for {
		err := checkSignin(ctx, c, st)
		if err == nil {
			logger.Info("sign-in: app passwords are told apart from the mailbox password")
			return
		}
		if ctx.Err() != nil {
			return
		}
		if err.Error() != reported && !errors.Is(err, errNoSigninAccount) {
			reported = err.Error()
			logger.Warn("sign-in: app passwords can NOT be told apart from the mailbox password; an app password "+
				"that can only read mail can also send mail and create forwarding rules in the webmail. "+
				"The check is repeated until it succeeds", "error", err)
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(retry):
		}
		retry = min(2*retry, signinCheckRetryMax)
	}
}

// errNoSigninAccount is an installation with no active mailbox yet: nothing to
// check and nothing to warn about.
var errNoSigninAccount = errors.New("no active mailbox to check with")

// checkSignin tries the check on a few mailboxes; one success is enough.
func checkSignin(ctx context.Context, c *authn.Classifier, st signinStore) error {
	accounts, err := st.ListAccounts(ctx)
	if err != nil {
		return err
	}
	last := errNoSigninAccount
	tried := 0
	for _, a := range accounts {
		if a.State != store.AccountActive || a.Suspended || a.IsDeleting() {
			continue
		}
		if last = c.CheckList(ctx, authn.Subject{AccountID: a.ID, Mailbox: a.Email}); last == nil {
			return nil
		}
		if tried++; tried == signinCheckAccounts {
			break
		}
	}
	return last
}

// signinAudit writes the refusals to account_audit.
type signinAudit struct {
	st     signinStore
	logger *slog.Logger
}

// auditTimeout bounds the one insert; the refusal itself never waits longer.
const auditTimeout = 3 * time.Second

// AppPasswordRefused implements jmaphttp.SigninAuditor.
func (a signinAudit) AppPasswordRefused(ctx context.Context, address string, appPasswordID int64) {
	ctx, cancel := context.WithTimeout(ctx, auditTimeout)
	defer cancel()
	if err := a.st.AppendAudit(ctx, store.AuditLine{
		ActorID: "signin", Action: "signin.app_password_refused", Address: address, Result: "refused",
		Note: fmt.Sprintf("app password %d", appPasswordID),
	}); err != nil {
		a.logger.Warn("sign-in: a refused app password could not be written to the audit", "error", err)
	}
}

// The counter is passed as an interface; a drifted signature must not become
// a silent nil.
var _ jmaphttp.SigninRecorder = (*metrics.Metrics)(nil)
