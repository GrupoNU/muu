package jmaphttp

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// What the sign-in page does with an address and a password
// (docs/specs/L2-device-sessions.md §5.5, §5.19). No HTTP here: one call, one
// outcome.
//
// # It must not say which mailboxes exist
//
// A wrong password, a mailbox Muu does not serve and a string that is no
// address at all are one answer. For that they also have to COST the same, and
// to cost it at the same moment, or two requests sent together would tell what
// one cannot:
//
//   - the failure is charged to the global and the per-address budgets before
//     anything is looked up, and given back if it was not a failure;
//   - attempts for one address and mailbox run one at a time, and the lockout
//     is struck when the answer leaves, not when the cause is known;
//   - no failure leaves before the floor, and the client hanging up shortens
//     nothing.
//
// # It takes two LOGINs
//
// Dovecot can accept a password that is no longer valid (§5.19). So the first
// LOGIN is followed by a fresh look at the Mailcow API, and that by a second
// LOGIN; anything short of three good answers gives no session.

// The outcomes a person can see, `data-code` in the page (spec §6.3).
const (
	signinOK                = ""
	signinInvalid           = "invalid_credentials"
	signinRateLimited       = "rate_limited"
	signinBackend           = "backend_unavailable"
	signinAppPasswordScope  = "app_password_scope"
	signinUnverifiable      = "unverifiable"
	signinSuspended         = "suspended"
	signinDisabled          = "disabled"
	signinDeleting          = "deleting"
	signinCredentialRevoked = "credential_revoked" // #nosec G101 -- an outcome, not a credential
	signinWrongHost         = "wrong_host"
	signinTooManyDevices    = "too_many_devices"
	signinExpired           = "expired"
	signinClientInvalid     = "client_invalid"
)

// signinWhereAuthorize is this path's `where` label of
// muu_signin_classification_total.
const signinWhereAuthorize = "authorize"

const (
	// Correct sign-ins cost LOGINs, an API call and hash comparisons, and no
	// other limit counts them.
	signinsPerAccount = 10
	signinsPerIP      = 30
	signinsWindow     = 10 * time.Minute

	// maxSigninQueue is how many attempts for one address and mailbox may wait
	// for the one in progress.
	maxSigninQueue = 3

	// budgetWait is the Retry-After when the global budget is spent.
	budgetWait = 30 * time.Second
)

// SecretExaminer says what a secret is, asking the API now. *authn.Classifier
// satisfies it.
type SecretExaminer interface {
	Examine(ctx context.Context, who authn.Subject, secret string) (authn.Evidence, error)
}

// ReachabilityChecker is what a CredentialValidator may also offer: whether the
// authority answers at all, without trying anybody's password.
type ReachabilityChecker interface {
	Reachable(ctx context.Context) error
}

// appSignin decides the attempts of the page.
type appSignin struct {
	auth       *Authenticator
	store      OAuthStore
	examiner   SecretExaminer
	limited    bool
	maxDevices int
	floor      time.Duration
	recorder   OAuthRecorder

	perAccount *ipRateLimiter
	// perIP is nil when clients cannot be told apart (AuthConfig
	// PerIPFailureBudget): one address's limit would be everybody's.
	perIP *ipRateLimiter
	queue attemptQueue

	now   func() time.Time
	sleep func(time.Duration)
}

func newAppSignin(c *OAuthConfig, auth *Authenticator, now func() time.Time) *appSignin {
	a := &appSignin{
		auth:       auth,
		store:      c.Store,
		examiner:   c.Classifier,
		limited:    c.LimitUnverified,
		maxDevices: c.DevicesPerAccount,
		floor:      c.FailureFloor,
		recorder:   c.Recorder,
		perAccount: newIPRateLimiter(signinsPerAccount, signinsWindow, now),
		now:        now,
		sleep:      c.sleep,
	}
	auth.chargeUnprovisioned = true
	if a.maxDevices <= 0 {
		a.maxDevices = DefaultDevicesPerAccount
	}
	if a.floor <= 0 {
		a.floor = DefaultOAuthFailureFloor
	}
	if auth.failureShare != nil {
		a.perIP = newIPRateLimiter(signinsPerIP, signinsWindow, now)
	}
	if a.sleep == nil {
		a.sleep = time.Sleep
	}
	return a
}

// signinAttempt is a submitted form.
type signinAttempt struct {
	host     string
	ip       string
	address  string
	password string
	binding  branding.Binding
}

// signinOutcome is what came of it. Everything but code, wait and owner is set
// only when code is signinOK.
type signinOutcome struct {
	code string
	// wait is the Retry-After of a throttled attempt.
	wait time.Duration
	// owner is the host the mailbox signs in at, for signinWrongHost.
	owner string

	account       store.Account
	authn         string
	appPasswordID int64
	marker        string

	// charged keeps the failure on the budgets: Dovecot was given, or would
	// have been given, a wrong password.
	charged bool
	// strike counts it against this address and mailbox.
	strike bool
}

// try decides one attempt. It is not cancelable: a client that could cut it
// short could tell by when the next attempt is let in how far it had got.
func (a *appSignin) try(ctx context.Context, at signinAttempt) signinOutcome {
	ctx = context.WithoutCancel(ctx)
	userKey := strings.ToLower(strings.TrimSpace(at.address))
	if len(userKey) > oauth.MaxAddressLen {
		userKey = userKey[:oauth.MaxAddressLen]
	}
	lockKey := at.ip + "|" + userKey

	leave, ok := a.queue.enter(lockKey)
	if !ok {
		return signinOutcome{code: signinRateLimited, wait: a.floor}
	}
	defer leave()

	// Refusals that depend only on what this client did before: they say
	// nothing about the mailbox, so they need no floor.
	if wait := a.auth.lockout.lockedFor(lockKey); wait > 0 {
		return signinOutcome{code: signinRateLimited, wait: wait}
	}
	share := a.auth.failureShare
	if share != nil {
		if ok, wait := share.take(at.ip); !ok {
			return signinOutcome{code: signinRateLimited, wait: wait}
		}
	}
	if !a.auth.lockout.reserveBudget() {
		if share != nil {
			share.refund(at.ip)
		}
		return signinOutcome{code: signinRateLimited, wait: budgetWait}
	}

	started := a.now()
	out := a.judge(ctx, at, userKey, lockKey)
	if !out.charged {
		a.auth.lockout.refundBudget()
		if share != nil {
			share.refund(at.ip)
		}
	}
	if out.code == signinOK {
		return out
	}
	if left := a.floor - a.now().Sub(started); left > 0 {
		a.sleep(left)
	} else if a.recorder != nil {
		a.recorder.IncOAuthFloorExceeded()
	}
	if out.strike {
		a.auth.lockout.recordFailure(lockKey)
	}
	return out
}

func (a *appSignin) judge(ctx context.Context, at signinAttempt, userKey, lockKey string) signinOutcome {
	wrong := signinOutcome{code: signinInvalid, charged: true, strike: true}
	backend := signinOutcome{code: signinBackend}

	// The store before Dovecot, as Basic does (AUTH-4): a mailbox Muu does not
	// serve never gets a LOGIN.
	acct, err := a.auth.directory.GetAccountByEmail(ctx, userKey)
	switch {
	case errors.Is(err, store.ErrNotFound):
		if !a.reachable(ctx) {
			// With Dovecot down a mailbox that exists gets "try later". So
			// must this one.
			return backend
		}
		return wrong
	case err != nil:
		a.auth.log.Error("oauth: account lookup failed", "error", err)
		return backend
	}

	valid, err := a.login(ctx, acct, at.password)
	if err != nil {
		a.auth.log.Error("oauth: credential validation unavailable", "account_id", acct.ID, "error", err)
		return backend
	}
	if !valid {
		a.auth.log.Info("oauth: authentication failed", "account_id", acct.ID)
		return wrong
	}

	// From here on the person has proven to know a password of the mailbox, and
	// can be told about it.
	if ok, wait := a.takeSuccess(at.ip, acct.ID); !ok {
		a.auth.countClassification(signinWhereAuthorize, signinRateLimited)
		return signinOutcome{code: signinRateLimited, wait: wait}
	}
	if code := accountProblem(acct); code != signinOK {
		return signinOutcome{code: code}
	}
	if v := at.binding.Admits(at.host, acct.Email); !v.OK {
		a.auth.log.Info("oauth: sign-in refused on the wrong host",
			"host", at.host, "account_id", acct.ID, "reason", v.Reason, "owner", v.Owner)
		return signinOutcome{code: signinWrongHost, owner: v.Owner}
	}

	out := a.examine(ctx, acct, lockKey, at.password)
	if out.code != signinOK {
		return out
	}

	// The second LOGIN, after the API answered: an expired entry of Dovecot's
	// cache gets here only if Mailcow failed to check passwords both times and
	// answered the API in between (§5.19).
	valid, err = a.login(ctx, acct, at.password)
	if err != nil || !valid {
		a.auth.log.Warn("oauth: a password accepted a moment ago was not accepted again; no session",
			"account_id", acct.ID, "refused", err == nil, "error", err)
		return signinOutcome{code: signinUnverifiable, charged: err == nil}
	}

	switch n, err := a.store.CountLiveDevices(ctx, acct.ID, a.now()); {
	case err != nil:
		a.auth.log.Error("oauth: counting devices failed", "account_id", acct.ID, "error", err)
		return backend
	case n >= a.maxDevices:
		return signinOutcome{code: signinTooManyDevices}
	}
	if out.authn != store.AuthnUnverified {
		// What could not be told apart from an app password that gives nothing
		// must not forgive guesses at the mailbox password.
		a.auth.lockout.recordSuccess(lockKey)
	}
	return out
}

// login is one LOGIN. Its failures are the caller's to charge.
func (a *appSignin) login(ctx context.Context, acct store.Account, password string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, validateTimeout)
	defer cancel()
	return a.auth.validator.Validate(ctx, acct.Email, password)
}

// reachable reports whether a LOGIN would have got an answer.
func (a *appSignin) reachable(ctx context.Context) bool {
	probe, ok := a.auth.validator.(ReachabilityChecker)
	if !ok {
		return true
	}
	ctx, cancel := context.WithTimeout(ctx, validateTimeout)
	defer cancel()
	return probe.Reachable(ctx) == nil
}

func (a *appSignin) takeSuccess(ip string, accountID int64) (bool, time.Duration) {
	if a.perIP != nil {
		if ok, wait := a.perIP.take(ip); !ok {
			return false, wait
		}
	}
	return a.perAccount.take(accountKey(accountID))
}

// accountProblem is why a mailbox is not served, whoever asks.
func accountProblem(acct store.Account) string {
	switch {
	case acct.IsDeleting():
		return signinDeleting
	case acct.Suspended:
		return signinSuspended
	case acct.State == store.AccountDisabled:
		return signinDisabled
	case acct.CredentialState == store.CredentialRevoked:
		return signinCredentialRevoked
	}
	return signinOK
}

// examine decides what the secret is worth (§5.19, "Qué se concede").
func (a *appSignin) examine(ctx context.Context, acct store.Account, lockKey, password string) signinOutcome {
	var ev authn.Evidence
	if a.examiner != nil {
		var err error
		if ev, err = a.examiner.Examine(ctx, authn.Subject{AccountID: acct.ID, Mailbox: acct.Email}, password); err != nil {
			a.auth.log.Warn("oauth: the secret could not be classified now", "account_id", acct.ID, "error", err)
			return signinOutcome{code: signinBackend}
		}
	}
	a.auth.countClassification(signinWhereAuthorize, ev.Result())

	out := signinOutcome{account: acct, marker: ev.PasswordMarker}
	switch {
	case ev.Kind == authn.AppPassword && ev.Sufficient:
		out.authn, out.appPasswordID = store.AuthnAppPassword, ev.AppPasswordID
	case ev.Kind == authn.AppPassword:
		a.auth.reportRefusedAppPassword(ctx, acct, lockKey, ev.Classification)
		return signinOutcome{code: signinAppPasswordScope}
	case ev.Kind == authn.MailboxPassword && !ev.RecentPassword:
		out.authn = store.AuthnMailboxPassword
	case ev.Kind == authn.MailboxPassword:
		// Dovecot may still be accepting the previous password.
		out.authn = store.AuthnUnverified
	case a.limited:
		out.authn = store.AuthnUnverified
	default:
		return signinOutcome{code: signinUnverifiable}
	}
	return out
}

// grantedScopes is what the code will carry: what was asked for and registered
// (oauth.ParseRequest saw to that), as far as this way of signing in allows.
func grantedScopes(asked []string, authnKind string) []string {
	allowed := grantableScopes(session.KindDevice, authnKind)
	return slices.DeleteFunc(slices.Clone(asked), func(s string) bool { return !slices.Contains(allowed, s) })
}

// attemptQueue lets one attempt per key run at a time.
type attemptQueue struct {
	mu   sync.Mutex
	keys map[string]*queued
}

type queued struct {
	turn chan struct{}
	n    int
}

// enter waits for the key's turn and returns how to give it back; ok is false
// when too many are waiting already.
func (q *attemptQueue) enter(key string) (leave func(), ok bool) {
	q.mu.Lock()
	if q.keys == nil {
		q.keys = make(map[string]*queued)
	}
	e := q.keys[key]
	if e == nil {
		e = &queued{turn: make(chan struct{}, 1)}
		q.keys[key] = e
	}
	if e.n > maxSigninQueue {
		q.mu.Unlock()
		return nil, false
	}
	e.n++
	q.mu.Unlock()

	e.turn <- struct{}{}
	return func() {
		<-e.turn
		q.mu.Lock()
		defer q.mu.Unlock()
		if e.n--; e.n == 0 {
			delete(q.keys, key)
		}
	}, true
}
