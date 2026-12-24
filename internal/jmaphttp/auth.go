package jmaphttp

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/netip"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Authentication per arbitration J-A1 (L2 §2.2): HTTP Basic, where the
// password is validated against Dovecot — the source of truth for auth
// (ADR §4) — by a real IMAP LOGIN. Positive results are cached (authcache.go)
// so not every request pays a LOGIN; failures are rate-limited (lockout.go)
// so Muu never becomes the IP Mailcow's fail2ban bans.
//
// Only provisioned accounts are served: a login Dovecot accepts for an
// account muuctl has not added answers 403 with a clear message. The server
// NEVER auto-provisions — provisioning creates state (app passwords, sync
// workers) that must remain an explicit operator action.

// CredentialValidator validates a username/password pair against the
// authentication authority.
//
// The contract separates the two failure modes an HTTP layer must never
// conflate: (false, nil) means the authority REJECTED the credentials → 401
// and a lockout strike; a non-nil error means the authority was UNREACHABLE
// or misbehaved → 503, no strike, because punishing users for an outage
// would lock everyone out exactly when the system is already hurting.
type CredentialValidator interface {
	Validate(ctx context.Context, username, password string) (bool, error)
}

// AccountDirectory is the slice of the store the auth layer needs:
// "is this authenticated user provisioned, and in what state". Satisfied by
// *store.Store.
//
// GetAccount (by id) exists for the token path: a minted token names the
// account by its stable row id, and its identity is resolved with the same
// per-request store consultation the Basic path does by email.
type AccountDirectory interface {
	GetAccountByEmail(ctx context.Context, email string) (store.Account, error)
	GetAccount(ctx context.Context, id int64) (store.Account, error)
}

// Identity is an authenticated, provisioned caller.
type Identity struct {
	// Account is the provisioned store account.
	Account store.Account

	// AccountID is the account's JMAP id (jmap.EncodeAccountID of the row id).
	AccountID string

	// Delegated is the session behind an `Authorization: Bearer` credential
	// (delegated.go), nil for Basic. It names HOW the caller authenticated;
	// the two routes that act on the session itself (renew, logout) read it,
	// nothing else does.
	Delegated *store.Session

	// session and tokenID say which sign-in the credential belongs to, so an
	// open stream can be ended with it (streams.go). session is zero for
	// Basic; tokenID is set only when a query-string token authenticated.
	session sessionKey
	tokenID string

	// Session is what the rest of the server may know about the session that
	// authenticated the request, also reachable with session.FromContext. Nil
	// for Basic and for a query-string token.
	Session *session.Info

	// scopes is what this caller may do (scopes.go). Each authentication path
	// sets it; one that forgot would authenticate a caller who may do nothing.
	scopes []string
}

// SecretClassifier tells an app password from the mailbox password.
// *authn.Classifier satisfies it.
type SecretClassifier interface {
	// Answered returns an answer already known, at no cost.
	Answered(who authn.Subject, secret string) (authn.Classification, bool)
	Classify(ctx context.Context, who authn.Subject, secret string) (authn.Classification, error)
}

// SigninRecorder counts classifications (muu_signin_classification_total).
type SigninRecorder interface {
	IncSigninClassification(where, result string)
}

// SigninAuditor records the refusal of an app password where an operator looks
// for what happened to a mailbox (account_audit).
type SigninAuditor interface {
	AppPasswordRefused(ctx context.Context, address string, appPasswordID int64)
}

// signinWhereBasic is this path's `where` label.
const signinWhereBasic = "basic"

// grant is what a validated Basic credential may do.
type grant int

const (
	// grantRefused: an app password without everything Muu would do on its
	// behalf. The zero value, so that forgetting to decide refuses.
	grantRefused grant = iota
	// grantMail: an app password with IMAP, SMTP and Sieve.
	grantMail
	// grantFull: the mailbox password, or a secret that could not be told
	// apart from it.
	grantFull
)

// grantOf is the §5.21 rule. Unverifiable is worth as much as the mailbox
// password HERE, as before the classifier existed: Muu cannot lock people out
// of the webmail because Mailcow's API is down or was never configured.
func grantOf(c authn.Classification) grant {
	switch {
	case c.Kind != authn.AppPassword:
		return grantFull
	case c.Sufficient:
		return grantMail
	default:
		return grantRefused
	}
}

// appPasswordScopeCode is the machine-readable `code` of the refusal. The PWA
// branches on it.
const appPasswordScopeCode = "appPasswordScope"

// AuthConfig configures NewAuthenticator. Validator and Directory are
// required; every other field has a production default.
type AuthConfig struct {
	Validator CredentialValidator
	Directory AccountDirectory

	// CacheTTL is how long a positive validation is remembered. Default 10
	// minutes (J-A1).
	CacheTTL time.Duration

	// LockoutBase is the lockout after the first failure for an IP+account
	// pair; each further failure doubles it up to LockoutMax. Defaults 5s /
	// 30m. With these values one pair can produce at most 7 upstream login
	// failures in any 10-minute window — under Mailcow netfilter's default
	// 10-failure ban threshold on its own, before the global budget below.
	LockoutBase time.Duration
	LockoutMax  time.Duration

	// GlobalFailureBudget / GlobalFailureWindow bound upstream login failures
	// ACROSS all clients: at most Budget failures reach Dovecot per Window,
	// refilling continuously. Defaults 20 per 10 minutes.
	GlobalFailureBudget int
	GlobalFailureWindow time.Duration

	// Classifier tells app passwords from the mailbox password. Nil — no
	// Mailcow API key — means nothing is told apart and every accepted secret
	// gets what the mailbox password gets.
	Classifier SecretClassifier

	// Recorder counts classifications. Optional.
	Recorder SigninRecorder

	// Auditor records refused app passwords. Optional.
	Auditor SigninAuditor

	// PerIPFailureBudget is how many of the GlobalFailureBudget one client IP
	// may spend per window, so that one address cannot leave everyone else
	// without sign-in. Zero means no share: right when the server cannot see
	// client addresses (no trusted proxy configured), where one share would be
	// everybody's.
	PerIPFailureBudget int

	// History remembers the addresses each mailbox signed in from, and AddressKey
	// (32 bytes) is what they are hashed under. With both, and with client
	// addresses visible (PerIPFailureBudget), somebody signing in from where
	// they usually do is not stopped by a global budget strangers have spent.
	History    SigninHistory
	AddressKey []byte

	// FailureFloor is the least a refused password takes. Zero means
	// DefaultFailureFloor.
	FailureFloor time.Duration

	// Realm is the Basic realm announced in WWW-Authenticate.
	Realm string

	// Logger receives auth events. Never logs passwords; usernames at most.
	Logger *slog.Logger

	// now and sleep override the clock in tests.
	now   func() time.Time
	sleep func(time.Duration)
}

// Authenticator implements the J-A1 flow. Safe for concurrent use.
type Authenticator struct {
	validator CredentialValidator
	directory AccountDirectory
	cache     *credentialCache
	lockout   *lockoutTable
	realm     string
	log       *slog.Logger

	classifier SecretClassifier
	recorder   SigninRecorder
	auditor    SigninAuditor
	// auditLimiter keeps a client that repeats a refused app password from
	// filling the audit table: one row an hour per address and app password.
	auditLimiter *ipRateLimiter
	// failureShare is each client IP's part of the global failure budget; nil
	// when there is none.
	failureShare *ipRateLimiter
	// classifyLimiter bounds classifications per client IP and account. Wrong
	// passwords never get this far; it bounds a client that holds a valid
	// secret and keeps varying it past what the caches recognize (bcrypt reads
	// 72 bytes, so everything after them is free).
	classifyLimiter *ipRateLimiter
	// chargeUnprovisioned makes a guess at a mailbox Muu does not serve cost the
	// global budget what a wrong password does. If it costs nothing the budget
	// itself says which mailboxes exist: drain it to the last token, try an
	// address, and see whether the next attempt is still admitted. The sign-in
	// page for apps promises not to say it, and shares the budget, so the page
	// turns this on (newAppSignin) for Basic as well.
	chargeUnprovisioned bool

	history    SigninHistory
	addressKey []byte
	floor      time.Duration
	now        func() time.Time
	sleep      func(time.Duration)
	// failing is how the last LOGIN of anybody went (login).
	failing atomic.Bool

	// inflight coalesces concurrent validations of the SAME credential pair
	// into one upstream LOGIN: a burst of parallel requests from one client
	// (a webmail opening ten fetches at once) must cost Dovecot one LOGIN,
	// not ten.
	inflightMu sync.Mutex
	inflight   map[string]*inflightAuth
}

type inflightAuth struct {
	done  chan struct{}
	valid bool
	grant grant
	err   error
}

// Defaults for AuthConfig.
const (
	DefaultAuthCacheTTL        = 10 * time.Minute
	DefaultLockoutBase         = 5 * time.Second
	DefaultLockoutMax          = 30 * time.Minute
	DefaultGlobalFailureBudget = 20
	DefaultGlobalFailureWindow = 10 * time.Minute
	DefaultRealm               = "Muu JMAP"

	// DefaultFailureFloor is the least a refused password takes. It has to be
	// more than Dovecot takes to refuse one, which starts at its own
	// auth_failure_delay of two seconds; docs/specs/L2-device-sessions.md §5.5
	// has the measurements.
	DefaultFailureFloor = 3 * time.Second

	// DefaultPerIPFailureBudget is one address's part of the global budget.
	DefaultPerIPFailureBudget = 5

	// classificationsPerMinute per client IP and account. A person signs in
	// with one secret, and its answer is cached.
	classificationsPerMinute = 10
)

// validateTimeout bounds one upstream LOGIN validation, independently of the
// request's own deadline.
const validateTimeout = 15 * time.Second

// errBudgetExhausted is the internal signal that the global failure budget
// refused an attempt before it reached Dovecot.
var errBudgetExhausted = errors.New("jmaphttp: global auth failure budget exhausted")

// errClassifyLimited is classifyLimiter refusing.
var errClassifyLimited = errors.New("jmaphttp: too many sign-ins with different secrets")

// NewAuthenticator builds an Authenticator.
func NewAuthenticator(cfg AuthConfig) (*Authenticator, error) {
	if cfg.Validator == nil || cfg.Directory == nil {
		return nil, errors.New("jmaphttp: AuthConfig requires Validator and Directory")
	}
	if cfg.CacheTTL <= 0 {
		cfg.CacheTTL = DefaultAuthCacheTTL
	}
	if cfg.LockoutBase <= 0 {
		cfg.LockoutBase = DefaultLockoutBase
	}
	if cfg.LockoutMax <= 0 {
		cfg.LockoutMax = DefaultLockoutMax
	}
	if cfg.GlobalFailureBudget <= 0 {
		cfg.GlobalFailureBudget = DefaultGlobalFailureBudget
	}
	if cfg.GlobalFailureWindow <= 0 {
		cfg.GlobalFailureWindow = DefaultGlobalFailureWindow
	}
	if cfg.Realm == "" {
		cfg.Realm = DefaultRealm
	}
	if cfg.Logger == nil {
		cfg.Logger = slog.Default()
	}
	if cfg.now == nil {
		cfg.now = time.Now
	}
	if cfg.sleep == nil {
		cfg.sleep = time.Sleep
	}
	if cfg.FailureFloor <= 0 {
		cfg.FailureFloor = DefaultFailureFloor
	}
	if cfg.History != nil && len(cfg.AddressKey) != sha256.Size {
		return nil, errors.New("jmaphttp: AuthConfig.History requires a 32-byte AddressKey")
	}

	cache, err := newCredentialCache(cfg.CacheTTL, cfg.now)
	if err != nil {
		return nil, err
	}
	var failureShare *ipRateLimiter
	if cfg.PerIPFailureBudget > 0 {
		failureShare = newIPRateLimiter(cfg.PerIPFailureBudget, cfg.GlobalFailureWindow, cfg.now)
	}
	return &Authenticator{
		validator: cfg.Validator,
		directory: cfg.Directory,
		cache:     cache,
		lockout: newLockoutTable(cfg.LockoutBase, cfg.LockoutMax,
			cfg.GlobalFailureBudget, cfg.GlobalFailureWindow, cfg.now),
		realm:           cfg.Realm,
		log:             cfg.Logger,
		classifier:      cfg.Classifier,
		recorder:        cfg.Recorder,
		auditor:         cfg.Auditor,
		auditLimiter:    newIPRateLimiter(1, time.Hour, cfg.now),
		failureShare:    failureShare,
		classifyLimiter: newIPRateLimiter(classificationsPerMinute, time.Minute, cfg.now),
		inflight:        make(map[string]*inflightAuth),
		history:         cfg.History,
		addressKey:      cfg.AddressKey,
		floor:           cfg.FailureFloor,
		now:             cfg.now,
		sleep:           cfg.sleep,
	}, nil
}

// InvalidateUser drops the user's cached credentials — the J-A1 invalidation
// hook. Call it when credentials are revoked upstream or the account is
// disabled; the very next request re-validates against Dovecot.
func (a *Authenticator) InvalidateUser(email string) {
	a.cache.invalidateUser(strings.ToLower(email))
}

// InvalidateAll drops every cached credential.
func (a *Authenticator) InvalidateAll() {
	a.cache.invalidateAll()
}

// Authenticate runs the full J-A1 flow for a request. On failure it writes
// the error response and returns ok=false.
func (a *Authenticator) Authenticate(w http.ResponseWriter, r *http.Request) (*Identity, bool) {
	user, pass, ok := r.BasicAuth()
	if !ok || user == "" {
		a.challenge(w, "authentication required")
		return nil, false
	}
	// Email local parts are case-sensitive in theory and case-insensitive in
	// every real deployment (Dovecot/Mailcow included); the lowercased form
	// is the cache/lockout/lookup key so "User@x" and "user@x" are one
	// principal, while the LOGIN itself forwards the bytes as received.
	userKey := strings.ToLower(user)

	if g, ok := a.cache.check(userKey, pass); ok {
		return a.admit(r.Context(), w, userKey, g)
	}

	lockKey := clientIP(r) + "|" + userKey
	if wait := a.lockout.lockedFor(lockKey); wait > 0 {
		a.tooMany(w, wait, "too many failed attempts for this account; retry later")
		return nil, false
	}

	// Before the store is asked, and spent below by every kind of failure, so
	// that running out says nothing about which mailboxes exist.
	if a.failureShare != nil {
		if ok, wait := a.failureShare.peek(clientIP(r)); !ok {
			a.tooMany(w, wait, "too many failed attempts from this address; retry later")
			return nil, false
		}
	}

	// AUTH-4: ask the store BEFORE Dovecot. A mailbox Muu does not serve
	// gets the wrong-password refusal without a LOGIN — otherwise Muu is a
	// password oracle for every mailbox on the Mailcow server (401 wrong,
	// 403 right), behind Mailcow's netfilter, and every guess spends the
	// global failure budget real users' logins depend on. The lockout is
	// still struck, so its Retry-After cannot tell the two cases apart.
	// Existing-but-disabled accounts still go to Dovecot: their 403 is only
	// ever shown after a correct password.
	acct, err := a.directory.GetAccountByEmail(r.Context(), userKey)
	switch {
	case errors.Is(err, store.ErrNotFound):
		// Not served, so there is no LOGIN; everything else is what a wrong
		// password goes through.
		acct = store.Account{}
	case err != nil:
		a.log.Error("jmaphttp: account lookup failed", "user", userKey, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "account lookup failed")
		return nil, false
	}

	valid, granted, err := a.validateCoalesced(r.Context(), acct, clientIP(r), userKey, user, pass)
	switch {
	case errors.Is(err, errBudgetExhausted):
		a.log.Warn("jmaphttp: auth refused by global failure budget", "user", userKey)
		a.budgetSpent(w)
		return nil, false
	case errors.Is(err, errClassifyLimited):
		a.log.Warn("jmaphttp: sign-in refused: too many different secrets", "user", userKey)
		a.tooMany(w, time.Minute, "too many sign-ins for this account; retry later")
		return nil, false
	case errors.Is(err, authn.ErrBusy):
		a.log.Warn("jmaphttp: sign-in refused: the server is busy classifying others", "user", userKey)
		w.Header().Set("Retry-After", "10")
		writeGenericProblem(w, http.StatusServiceUnavailable, "the server is busy; retry in a moment")
		return nil, false
	case err != nil:
		a.log.Error("jmaphttp: credential validation unavailable", "user", userKey, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable,
			"the authentication backend is temporarily unavailable")
		return nil, false
	case !valid:
		lock := a.recordFailure(r, lockKey)
		a.log.Info("jmaphttp: authentication failed", "user", userKey,
			"provisioned", acct.ID != 0, "lockout", lock.String())
		a.challenge(w, "invalid credentials")
		return nil, false
	}

	if granted != grantRefused {
		// A refused app password is not a sign-in: clearing the failures with
		// it would let its holder alternate it with guesses at the mailbox
		// password.
		a.lockout.recordSuccess(lockKey)
		a.rememberAddress(r.Context(), acct.ID, clientIP(r))
	}
	a.cache.put(userKey, pass, granted)
	return a.admit(r.Context(), w, userKey, granted)
}

// recordFailure strikes the lockout and spends the address's share.
func (a *Authenticator) recordFailure(r *http.Request, lockKey string) time.Duration {
	if a.failureShare != nil {
		a.failureShare.take(clientIP(r))
	}
	return a.lockout.recordFailure(lockKey)
}

// admit turns a validated credential into an Identity with what it grants, or
// writes the refusal. The account's own state is answered first: it is the
// reason that applies whatever the person types.
func (a *Authenticator) admit(ctx context.Context, w http.ResponseWriter, userKey string, g grant) (*Identity, bool) {
	id, ok := a.requireProvisioned(ctx, w, userKey)
	if !ok {
		return nil, false
	}
	if g == grantRefused {
		writeAccountProblem(w, appPasswordScopeCode,
			"this secret matches an app password that does not carry mail, sending and filters; sign in with "+
				"the mailbox password, or change it if it is the same text as an app password")
		return nil, false
	}
	id.scopes = basicScopes(g)
	return id, true
}

// requireProvisioned maps an authenticated user onto a provisioned, servable
// account, or writes the J-A1 403.
//
// The store lookup runs on EVERY request — the credential cache deliberately
// does not cache provisioning: disabling an account or deleting it must take
// effect on the next request, not after a TTL.
func (a *Authenticator) requireProvisioned(ctx context.Context, w http.ResponseWriter, userKey string) (*Identity, bool) {
	acct, err := a.directory.GetAccountByEmail(ctx, userKey)
	switch {
	case errors.Is(err, store.ErrNotFound):
		// J-A1: valid Dovecot login, no Muu account → a clear 403, never
		// auto-provisioning. Since AUTH-4 an uncached login never gets here
		// for an absent account (Authenticate refuses it before the LOGIN);
		// this answers an account removed between that check and now, and a
		// cached credential whose account has since been deleted.
		writeGenericProblem(w, http.StatusForbidden,
			"this mailbox authenticated correctly but is not provisioned in Muu; "+
				"an administrator must add it with `muuctl account add` first")
		return nil, false
	case err != nil:
		a.log.Error("jmaphttp: account lookup failed", "user", userKey, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "account lookup failed")
		return nil, false
	}

	if acct.State == store.AccountDisabled {
		writeGenericProblem(w, http.StatusForbidden,
			"this account is disabled in Muu")
		return nil, false
	}
	if refuseAccountLifecycle(w, acct) {
		return nil, false
	}

	return &Identity{Account: acct, AccountID: jmap.EncodeAccountID(acct.ID)}, true
}

// refuseAccountLifecycle writes the 403 for an account the accounts API has
// suspended or is deleting, and reports whether it did (AUTHZ-5).
//
// Suspend evicts the account's cached credentials, but that eviction is one
// of several steps and can fail on its own; and Muu serves mail from its own
// store, so a cached Basic credential never meets Dovecot's refusal. This
// check is the per-request backstop that makes the store's word final on
// every path — Basic, minted tokens and delegated sessions alike.
//
// `suspended` carries the same machine-readable body the delegated path has
// always answered (admitAccount), so the PWA shows the same screen whichever
// way the user signed in.
func refuseAccountLifecycle(w http.ResponseWriter, acct store.Account) bool {
	switch {
	case acct.Suspended:
		writeAccountProblem(w, "suspended", "this account is suspended")
		return true
	case acct.IsDeleting():
		writeGenericProblem(w, http.StatusForbidden, "this account is being deleted in Muu")
		return true
	}
	return false
}

// validateCoalesced validates one credential pair upstream and classifies it,
// deduplicating concurrent identical attempts: a tab opening ten requests
// costs one LOGIN and one classification.
//
// acct is the zero Account for a mailbox Muu does not serve, which takes the
// same path so that no difference between the two is left to keep in mind.
// Whoever goes first does it to the end even if their client leaves: cut short,
// one of the two would end sooner than the other.
func (a *Authenticator) validateCoalesced(ctx context.Context, acct store.Account, ip, userKey, user, pass string) (bool, grant, error) {
	key := a.cache.macHex(userKey, pass)

	a.inflightMu.Lock()
	if call, exists := a.inflight[key]; exists {
		a.inflightMu.Unlock()
		select {
		case <-call.done:
			return call.valid, call.grant, call.err
		case <-ctx.Done():
			return false, grantRefused, ctx.Err()
		}
	}
	call := &inflightAuth{done: make(chan struct{})}
	a.inflight[key] = call
	a.inflightMu.Unlock()

	defer func() {
		a.inflightMu.Lock()
		delete(a.inflight, key)
		a.inflightMu.Unlock()
		close(call.done)
	}()

	ctx = context.WithoutCancel(ctx)
	call.valid, call.err = a.validateUpstream(ctx, acct, ip, userKey, user, pass)
	if call.valid && call.err == nil {
		call.grant, call.err = a.classify(ctx, acct, ip+"|"+userKey, pass)
	}
	return call.valid, call.grant, call.err
}

// classify decides what a secret Dovecot has just accepted grants.
func (a *Authenticator) classify(ctx context.Context, acct store.Account, lockKey, pass string) (grant, error) {
	if a.classifier == nil {
		return grantFull, nil
	}
	who := authn.Subject{AccountID: acct.ID, Mailbox: acct.Email}
	c, known := a.classifier.Answered(who, pass)
	if !known {
		if ok, _ := a.classifyLimiter.take(lockKey); !ok {
			return grantRefused, errClassifyLimited
		}
		var err error
		if c, err = a.classifier.Classify(ctx, who, pass); err != nil {
			// Nothing was learned, so nothing is charged: the person will
			// retry with the same secret.
			a.classifyLimiter.refund(lockKey)
			return grantRefused, err
		}
	}
	a.countClassification(signinWhereBasic, c.Result())
	g := grantOf(c)
	if g == grantRefused {
		a.reportRefusedAppPassword(ctx, acct, lockKey, c)
	}
	return g, nil
}

func (a *Authenticator) countClassification(where, result string) {
	if a.recorder != nil {
		a.recorder.IncSigninClassification(where, result)
	}
}

// reportRefusedAppPassword tells the operator, in the log and in the audit.
func (a *Authenticator) reportRefusedAppPassword(ctx context.Context, acct store.Account, lockKey string, c authn.Classification) {
	a.log.Warn("jmaphttp: sign-in refused: this app password lacks IMAP, SMTP or Sieve, no longer exists, or is Muu's own",
		"account_id", acct.ID, "app_password_id", c.AppPasswordID, "remembered", c.Remembered, "own", c.Own)
	if a.auditor == nil {
		return
	}
	if ok, _ := a.auditLimiter.take(lockKey + "|" + accountKey(c.AppPasswordID)); ok {
		a.auditor.AppPasswordRefused(context.WithoutCancel(ctx), acct.Email, c.AppPasswordID)
	}
}

// accountKey renders an id as a limiter key.
func accountKey(id int64) string { return strconv.FormatInt(id, 10) }

// validateUpstream asks whether a password is right, within what the budget
// allows, and holds a refusal until the floor has passed. The budget is charged
// then, for a genuine rejection.
func (a *Authenticator) validateUpstream(ctx context.Context, acct store.Account, ip, userKey, user, pass string) (bool, error) {
	if !a.lockout.budgetAvailable() && !a.knownAddress(ctx, ip, userKey) {
		return false, errBudgetExhausted
	}
	served := acct.ID != 0
	started := a.now()
	if served {
		if valid, err := a.login(ctx, user, pass); err != nil || valid {
			return valid, err
		}
	} else if a.failing.Load() {
		return false, errNoVerdict
	}
	a.waitFloor(started, a.floor, signinWhereBasic)
	if served || a.chargeUnprovisioned {
		a.lockout.consumeBudget()
	}
	return false, nil
}

// errNoVerdict is the answer for a mailbox Muu does not serve while passwords
// cannot be checked: what one that it does serve gets.
var errNoVerdict = errors.New("jmaphttp: the last LOGIN got no verdict")

// login is the one way to the validator, and keeps note of how the last one
// went, whoever's it was.
//
// That note is what a mailbox Muu does not serve is answered from. It never
// gets a LOGIN, so it cannot find out by itself that Mailcow is not checking
// passwords just now; and if it were called wrong while the others are told to
// come back later, the difference would say which mailboxes exist. The note has
// no expiry: with one, every time it ran out would be a chance to ask again.
//
// What is left: the attempt that finds out. One mailbox can be told apart each
// time the check stops working and each time it comes back.
func (a *Authenticator) login(ctx context.Context, user, pass string) (bool, error) {
	ctx, cancel := context.WithTimeout(ctx, validateTimeout)
	defer cancel()
	valid, err := a.validator.Validate(ctx, user, pass)
	a.failing.Store(err != nil)
	return valid, err
}

// FloorRecorder counts refusals that took longer than the floor that should
// have hidden how long they take: an optional extension of SigninRecorder.
type FloorRecorder interface {
	IncSigninFloorExceeded(where string)
}

func (a *Authenticator) waitFloor(started time.Time, floor time.Duration, where string) {
	if left := floor - a.now().Sub(started); left > 0 {
		a.sleep(left)
	} else if rec, ok := a.recorder.(FloorRecorder); ok {
		rec.IncSigninFloorExceeded(where)
	}
}

// SigninHistory is where each mailbox signed in from. *store.Store satisfies
// it.
type SigninHistory interface {
	RememberSigninAddress(ctx context.Context, accountID int64, address []byte, now, forgetBefore time.Time) error
	// KnownSigninAddress answers by the mailbox's address, so that it takes the
	// same for one that does not exist.
	KnownSigninAddress(ctx context.Context, email string, address []byte, since time.Time) (bool, error)
}

// AddressKeyLabel is the crypto.Keyring.Derive label of AuthConfig.AddressKey.
const AddressKeyLabel = "signin-address-v1"

const (
	// addressMemory is how long an address counts as a usual one after the last
	// sign-in from it.
	addressMemory = 30 * 24 * time.Hour
	// addressTimeout bounds each read and write of the history.
	addressTimeout = 3 * time.Second
)

// knownAddress reports whether this mailbox signed in from this address
// lately. Such an attempt may go on without room in the global budget. It is
// still held by the lockout and by the address's own share, so what strangers
// spend elsewhere cannot lock a person out of their usual place, and somebody
// in that place gains five guesses.
func (a *Authenticator) knownAddress(ctx context.Context, ip, userKey string) bool {
	if a.history == nil || a.failureShare == nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, addressTimeout)
	defer cancel()
	known, err := a.history.KnownSigninAddress(ctx, userKey, a.addressMAC(ip), a.now().Add(-addressMemory))
	if err != nil {
		a.log.Warn("jmaphttp: the history of sign-ins could not be read", "error", err)
	}
	return known && err == nil
}

func (a *Authenticator) rememberAddress(ctx context.Context, accountID int64, ip string) {
	if a.history == nil || a.failureShare == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), addressTimeout)
	defer cancel()
	now := a.now()
	if err := a.history.RememberSigninAddress(ctx, accountID, a.addressMAC(ip), now, now.Add(-addressMemory)); err != nil {
		a.log.Warn("jmaphttp: a sign-in could not be remembered", "account_id", accountID, "error", err)
	}
}

// addressMAC is an address as it is kept: hashed under a key, because all of
// IPv4 can be tried against a plain hash. An IPv6 one counts by its /64, which
// is what a household or a phone has.
func (a *Authenticator) addressMAC(ip string) []byte {
	if addr, err := netip.ParseAddr(ip); err == nil && addr.Is6() {
		if p, err := addr.WithZone("").Prefix(64); err == nil {
			ip = p.String()
		}
	}
	m := hmac.New(sha256.New, a.addressKey)
	m.Write([]byte(ip))
	return m.Sum(nil)
}

// challenge writes the 401 with the Basic challenge (RFC 7617; charset per
// its §2.1 so clients send UTF-8 credentials).
func (a *Authenticator) challenge(w http.ResponseWriter, detail string) {
	w.Header().Set("WWW-Authenticate",
		fmt.Sprintf("Basic realm=%q, charset=\"UTF-8\"", a.realm))
	writeGenericProblem(w, http.StatusUnauthorized, detail)
}

// budgetSpent writes the refusal of an attempt the global failure budget has no
// room for.
func (a *Authenticator) budgetSpent(w http.ResponseWriter) {
	a.tooMany(w, budgetWait, "authentication is temporarily rate-limited; retry later")
}

// tooMany writes the 429 with a Retry-After.
func (a *Authenticator) tooMany(w http.ResponseWriter, wait time.Duration, detail string) {
	secs := int(math.Ceil(wait.Seconds()))
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", fmt.Sprintf("%d", secs))
	writeGenericProblem(w, http.StatusTooManyRequests, detail)
}
