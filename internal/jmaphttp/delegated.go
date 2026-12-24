package jmaphttp

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"mime"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Delegated sign-in (epic M2; contract docs/specs/L2-accounts-api-contract.md
// §3, OpenAPI docs/specs/openapi-accounts-and-delegated.yaml).
//
// # What this adds to the authentication story
//
// Arbitration J-A1 made HTTP Basic the primary scheme: the password is
// validated by a real IMAP LOGIN against Dovecot, the source of truth. That is
// right for a user who HAS a password. An external system that owns a mailbox
// — a portal that created it through the accounts API for an event, a CRM
// for a shared inbox — has a user who does not: the portal authenticated them
// its own way and wants to open Muu for them without a second login. So the
// portal signs a short-lived JWT, the browser carries it in the URL FRAGMENT
// (never sent to any server), the PWA posts it to /auth/delegated/exchange,
// and this file turns it into an opaque Muu session token the PWA then sends
// as `Authorization: Bearer` everywhere Basic is accepted.
//
// The Bearer path resolves to the same Identity the Basic path does, through
// the same per-request store consultation (requireProvisionedByID), so
// everything downstream — the JMAP session object, method dispatch, push and
// blob tokens, uploads — is unchanged and unaware. That is the design's whole
// economy: one new credential type, zero new code paths below the
// authenticator. What differs is what the Identity may do: a delegated session
// holds the mail scope and no other (scopes.go), so a portal, or whoever steals
// a session from one, cannot administer the brand or the owner's devices.
//
// # Why an opaque session token and not the JWT itself
//
// The JWT is a five-minute, single-use capability signed by someone else. The
// session is Muu's own: random, stored hashed with the account it grants,
// checked against the store on every request (revocation is immediate, as a
// disabled account's password is), renewable up to an absolute lifetime,
// revocable by the user (logout), by the issuer (§3.6) and by the accounts
// API (suspend, delete). None of that is expressible with a token whose life
// is fixed by its signer. The precedent is token.go: mint our own artifact,
// register it, verify against the registry — here the registry is a table
// (sessions), because a session must survive a restart where a
// ten-minute push token need not.
//
// # What a refusal says
//
// A refused TOKEN is one 401 with one message ("invalid delegated token"),
// whatever failed: an attacker probing the exchange learns "no" and nothing
// about which issuer, key, audience or clock rule stopped them. The internal
// reason goes to a debug log line without the token. A refused ACCOUNT is a
// 403 with a machine-readable `code` (notProvisioned / suspended / disabled),
// because the PWA renders different screens for those and the fact is not
// secret: the token's signature already proved the caller is the issuer.
//
// A host with NO issuer configured answers the generic 404 on every
// /auth/delegated/* route, byte-identical to an unknown path: the feature
// does not exist there, and nothing should confirm otherwise.
//
// # Bearer tokens never ride a query string
//
// The token-in-query set (routes.go tokenScope) stays exactly the two scoped
// push/blob tokens token.go minted for the header-less contexts. A session
// token in `access_token` is refused, by construction: requireAuthOrToken
// hands anything without an Authorization header to the scoped verifier,
// which does not know the mds1_ format. TestSessionTokenRefusedInQuery pins
// it.

// Paths. All four are POST; all four are in the route table as `public` in
// the table's sense — they authenticate THEMSELVES (a JWT, or the session
// they act on) rather than through the Basic gate, and a host without the
// feature must answer 404 before any credential is looked at.
const (
	// PathDelegatedExchange turns an issuer-signed JWT into a session (§3.4).
	PathDelegatedExchange = "/auth/delegated/exchange"
	// PathDelegatedRenew issues a fresh session to a bearer (§3.5).
	PathDelegatedRenew = "/auth/delegated/renew"
	// PathDelegatedLogout ends the bearer's session; 204 always (§3.5).
	PathDelegatedLogout = "/auth/delegated/logout"
	// PathDelegatedRevoke ends every session of one subject created through
	// the signing issuer (§3.6).
	PathDelegatedRevoke = "/auth/delegated/revoke"
)

const (
	// sessionTokenPrefix versions the wire format, like token.go's "mt1".
	sessionTokenPrefix = "mds1_"
	// sessionTokenBytes is the random payload: 256 bits.
	sessionTokenBytes = 32
	// sessionTokenLength is the prefix plus 43 base64url characters.
	sessionTokenLength = len(sessionTokenPrefix) + 43

	// DefaultDelegatedSessionTTL is the sliding session lifetime (§3.4).
	DefaultDelegatedSessionTTL = 12 * time.Hour
	// DefaultDelegatedSessionMax is the absolute lifetime (§3.4,
	// MUU_DELEGATED_SESSION_MAX).
	DefaultDelegatedSessionMax = 168 * time.Hour
	// delegatedRenewLead is how long before expiry the client is told to
	// renew: renewAfter = expiresAt − lead.
	delegatedRenewLead = time.Hour
	// delegatedRenewGrace is how long the OLD token stays valid after a
	// renewal, so requests in flight complete (§3.5).
	delegatedRenewGrace = 60 * time.Second

	// delegatedTouchInterval throttles last_seen writes per session.
	delegatedTouchInterval = time.Minute

	// delegatedExchangeRate is exchange/revoke calls per client IP per
	// minute (§3.4 "30 exchanges per minute per client IP").
	delegatedExchangeRate = 30
	// delegatedBearerFailureRate is refused bearer presentations per client
	// IP per minute. A stale token from a sleeping tab is routine and must
	// not lock anyone out; sixty a minute is far above that and far below
	// anything that could dent a 256-bit search space.
	delegatedBearerFailureRate = 60

	// maxDelegatedBody caps exchange/revoke bodies (OpenAPI TooLarge: 16 KiB).
	maxDelegatedBody = 16 * 1024

	// jwksUnavailableRetryAfter is the Retry-After on the 503.
	jwksUnavailableRetryAfter = 30
)

// The exchange outcomes DelegatedObserver counts. Constants, not free
// strings, and pinned against internal/metrics by test (cmd/muud) because the
// agreement is not something the compiler checks.
const (
	// DelegatedExchangeOK is a session issued.
	DelegatedExchangeOK = "ok"
	// DelegatedExchangeInvalid is a refused token (the single 401).
	DelegatedExchangeInvalid = "invalid"
	// DelegatedExchangeAccount is a valid token for an account that cannot be
	// signed in (the 403s).
	DelegatedExchangeAccount = "account"
)

// DelegatedSessionStore is the persistence the session layer needs: the
// sessions and delegated_jti rows. *store.Store
// satisfies it; tests use an in-memory fake.
type DelegatedSessionStore interface {
	CreateDelegatedSession(ctx context.Context, s store.Session) (store.Session, error)
	GetDelegatedSession(ctx context.Context, tokenHash []byte) (store.Session, error)
	TouchSession(ctx context.Context, id int64, now time.Time) error
	// RenewDelegatedSession creates next in place of oldID, whose token then
	// works until graceUntil at most. store.ErrNotFound, and nothing created,
	// when the old session was revoked meanwhile.
	RenewDelegatedSession(ctx context.Context, oldID int64, next store.Session, graceUntil time.Time) (store.Session, error)
	// RevokeSessions ends every live session the filter names, recording one
	// of the session.Reason codes, and returns how many were alive.
	RevokeSessions(ctx context.Context, f store.SessionFilter, reason string, wipe bool, now time.Time) (int64, error)
	// DelegatedSignInLive reports whether a sign-in still has a live session:
	// the one it began with or any renewal of it, which share the issuer and
	// the absolute expiry.
	DelegatedSignInLive(ctx context.Context, accountID int64, issuer string, absoluteExpiresAt, now time.Time) (bool, error)
	// ConsumeDelegatedJTI records (issuer, jti) until retainUntil and reports
	// whether it was fresh. retainUntil is the claims' AcceptedUntil: the
	// cache must outlive every instant the verifier still admits the token.
	ConsumeDelegatedJTI(ctx context.Context, issuer, jti string, retainUntil, now time.Time) (bool, error)
}

// AccountStatus is what the Session response says about the account beyond
// its existence: the display name, and the two facts the accounts API (M1)
// adds to the store — read-only retention and suspension.
type AccountStatus struct {
	// Name is the display name (`account.name`).
	Name string
	// ReadOnly mirrors the retention phase (`readOnly`).
	ReadOnly bool
	// Suspended makes every delegated request a 403 `suspended`.
	Suspended bool
}

// AccountStatusSource is the seam through which M1's account facts reach
// this layer. nil in DelegatedConfig means: name = the address, read-only
// false, suspended false — the truth before M1 lands, and the truth on an
// installation that never uses the accounts API. Wiring M1 is one line in
// cmd/muud/delegated.go.
type AccountStatusSource interface {
	AccountStatus(ctx context.Context, accountID int64) (AccountStatus, error)
}

// DelegatedObserver receives exchange outcomes (E8-lite). Declared here, like
// submit.Observer, so this package never imports the metrics implementation.
type DelegatedObserver interface {
	DelegatedExchange(result string)
}

// DelegatedConfig enables delegated sign-in on a Server. nil (the Config
// default) leaves every /auth/delegated/* route answering 404 and the Bearer
// scheme refused everywhere.
type DelegatedConfig struct {
	// Issuers is the MUU_DELEGATED_ISSUERS list. Required, non-empty.
	Issuers []DelegatedIssuer
	// Sessions persists sessions and accepted jtis. Required.
	Sessions DelegatedSessionStore
	// Accounts supplies name / read-only / suspended. Optional.
	Accounts AccountStatusSource
	// Observer counts exchange outcomes. Optional.
	Observer DelegatedObserver
	// SessionTTL and SessionMax override the defaults. Zero means default.
	SessionTTL time.Duration
	SessionMax time.Duration
	// HTTPClient fetches JWKS documents. nil means a client with the fetch
	// timeout and default transport.
	HTTPClient *http.Client

	// now overrides the clock in tests.
	now func() time.Time
}

// delegatedAPI is the running feature: verifier, policy and limiters.
type delegatedAPI struct {
	verifier *delegatedVerifier
	sessions DelegatedSessionStore
	accounts AccountStatusSource
	observer DelegatedObserver
	ttl      time.Duration
	maxLife  time.Duration
	now      func() time.Time
	log      *slog.Logger

	// exchangeLimiter bounds exchange+revoke per client IP; bearerLimiter
	// bounds REFUSED bearer presentations per client IP.
	exchangeLimiter *ipRateLimiter
	bearerLimiter   *ipRateLimiter
}

func newDelegatedAPI(cfg *DelegatedConfig, log *slog.Logger) (*delegatedAPI, error) {
	if cfg.Sessions == nil {
		return nil, errors.New("delegated: a session store is required")
	}
	now := cfg.now
	if now == nil {
		now = time.Now
	}
	client := cfg.HTTPClient
	if client == nil {
		client = &http.Client{Timeout: jwksFetchTimeout}
	}
	verifier, err := newDelegatedVerifier(cfg.Issuers, client, now)
	if err != nil {
		return nil, err
	}
	ttl := cfg.SessionTTL
	if ttl <= 0 {
		ttl = DefaultDelegatedSessionTTL
	}
	maxLife := cfg.SessionMax
	if maxLife <= 0 {
		maxLife = DefaultDelegatedSessionMax
	}
	if maxLife < ttl {
		return nil, fmt.Errorf("delegated: session max %s is shorter than the session TTL %s", maxLife, ttl)
	}
	accounts := cfg.Accounts
	if accounts == nil {
		accounts = defaultAccountStatus{}
	}
	return &delegatedAPI{
		verifier:        verifier,
		sessions:        cfg.Sessions,
		accounts:        accounts,
		observer:        cfg.Observer,
		ttl:             ttl,
		maxLife:         maxLife,
		now:             now,
		log:             log,
		exchangeLimiter: newIPRateLimiter(delegatedExchangeRate, time.Minute, now),
		bearerLimiter:   newIPRateLimiter(delegatedBearerFailureRate, time.Minute, now),
	}, nil
}

// defaultAccountStatus is the pre-M1 truth: the address is the name, and
// nothing is read-only or suspended.
type defaultAccountStatus struct{}

func (defaultAccountStatus) AccountStatus(context.Context, int64) (AccountStatus, error) {
	return AccountStatus{}, nil
}

func (d *delegatedAPI) observe(result string) {
	if d.observer != nil {
		d.observer.DelegatedExchange(result)
	}
}

// ---------------------------------------------------------------------------
// The session token
// ---------------------------------------------------------------------------

// mintSessionToken returns a fresh token and its hash.
func mintSessionToken() (token string, hash []byte, err error) {
	raw := make([]byte, sessionTokenBytes)
	if _, err := rand.Read(raw); err != nil {
		return "", nil, fmt.Errorf("delegated: generating a session token: %w", err)
	}
	token = sessionTokenPrefix + base64.RawURLEncoding.EncodeToString(raw)
	return token, hashSessionToken(token), nil
}

// hashSessionToken is what the store holds: SHA-256 of the presented bytes.
// A hash rather than an HMAC because the token already carries 256 bits of
// entropy — there is nothing a keyed hash would add except a key to manage.
func hashSessionToken(token string) []byte {
	sum := sha256.Sum256([]byte(token))
	return sum[:]
}

// looksLikeSessionToken is the cheap structural check before the store is
// consulted. It is not a security boundary (the hash lookup is); it keeps
// M1's msa1_ keys and arbitrary garbage from costing a query.
func looksLikeSessionToken(token string) bool {
	if len(token) != sessionTokenLength || !strings.HasPrefix(token, sessionTokenPrefix) {
		return false
	}
	_, err := base64.RawURLEncoding.DecodeString(token[len(sessionTokenPrefix):])
	return err == nil
}

// newSession prepares a session for the account, still to be stored, and the
// token that opens it.
//
// host is the front door of the EXCHANGE: a renewal passes the old session's
// on, empty when that one predates the column. It is a record, not a check —
// what binds a delegated session to a host is its mailbox's domain (admitHost).
func (d *delegatedAPI) newSession(acct store.Account, host, issuer string, absolute time.Time) (string, store.Session, error) {
	token, hash, err := mintSessionToken()
	if err != nil {
		return "", store.Session{}, err
	}
	now := d.now()
	expires := now.Add(d.ttl)
	if expires.After(absolute) {
		// Near the end of the absolute lifetime a renewal yields a shorter
		// session rather than one that outlives the ceiling.
		expires = absolute
	}
	return token, store.Session{
		TokenHash:         hash,
		AccountID:         acct.ID,
		Host:              host,
		Issuer:            issuer,
		Scopes:            grantableScopes(session.KindDelegated, store.AuthnDelegated),
		CreatedAt:         now,
		ExpiresAt:         expires,
		AbsoluteExpiresAt: absolute,
	}, nil
}

// sessionResponse is the OpenAPI `Session` schema, field for field.
type sessionResponse struct {
	TokenType         string          `json:"tokenType"`
	SessionToken      string          `json:"sessionToken"`
	ExpiresAt         string          `json:"expiresAt"`
	RenewAfter        string          `json:"renewAfter"`
	AbsoluteExpiresAt string          `json:"absoluteExpiresAt"`
	Account           sessionAccount  `json:"account"`
	ReadOnly          bool            `json:"readOnly"`
	JMAP              sessionJMAPLink `json:"jmap"`
}

type sessionAccount struct {
	Address string `json:"address"`
	Name    string `json:"name"`
}

type sessionJMAPLink struct {
	SessionURL string `json:"sessionUrl"`
}

// wireTime is the contract's timestamp form: UTC, millisecond precision, Z.
func wireTime(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z07:00")
}

func (d *delegatedAPI) writeSession(w http.ResponseWriter, token string, sess store.Session, acct store.Account, status AccountStatus) {
	name := status.Name
	if name == "" {
		name = acct.Email
	}
	renewAfter := sess.ExpiresAt.Add(-delegatedRenewLead)
	if renewAfter.Before(sess.CreatedAt) {
		renewAfter = sess.CreatedAt
	}
	// A response carrying a credential must never be cached by anything.
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, sessionResponse{
		TokenType:         "Bearer",
		SessionToken:      token,
		ExpiresAt:         wireTime(sess.ExpiresAt),
		RenewAfter:        wireTime(renewAfter),
		AbsoluteExpiresAt: wireTime(sess.AbsoluteExpiresAt),
		Account:           sessionAccount{Address: acct.Email, Name: name},
		ReadOnly:          status.ReadOnly,
		JMAP:              sessionJMAPLink{SessionURL: PathWellKnown},
	})
}

// ---------------------------------------------------------------------------
// Account resolution shared by the exchange and the bearer path
// ---------------------------------------------------------------------------

// writeAccountProblem is the OpenAPI `AccountProblem`: a problem document
// with the RFC 7807 extension member `code`.
func writeAccountProblem(w http.ResponseWriter, code, detail string) {
	body, err := json.Marshal(map[string]any{
		"type":   "about:blank",
		"status": http.StatusForbidden,
		"code":   code,
		"detail": detail,
	})
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", problemContentType)
	w.WriteHeader(http.StatusForbidden)
	_, _ = w.Write(body)
}

// admitAccount applies the account-state rules every delegated request
// shares: disabled in the store → `disabled`; suspended per the status source
// → `suspended`. Existence is the caller's question (the exchange answers
// `notProvisioned` by address, the bearer path answers by id). Returns the
// status for the response on success.
func (d *delegatedAPI) admitAccount(ctx context.Context, w http.ResponseWriter, acct store.Account) (AccountStatus, bool) {
	if acct.State == store.AccountDisabled {
		writeAccountProblem(w, "disabled", "this account is disabled")
		return AccountStatus{}, false
	}
	status, err := d.accounts.AccountStatus(ctx, acct.ID)
	if err != nil {
		d.log.Error("delegated: account status lookup failed", "account_id", acct.ID, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "account lookup failed")
		return AccountStatus{}, false
	}
	if status.Suspended {
		writeAccountProblem(w, "suspended", "this account is suspended")
		return AccountStatus{}, false
	}
	return status, true
}

// ---------------------------------------------------------------------------
// The bearer path (Authorization: Bearer mds1_…)
// ---------------------------------------------------------------------------

// bearerToken extracts a Bearer credential; ok is false when the header
// carries another scheme or nothing.
func bearerToken(r *http.Request) (string, bool) {
	h := r.Header.Get("Authorization")
	const prefix = "bearer "
	if len(h) <= len(prefix) || !strings.EqualFold(h[:len(prefix)], prefix) {
		return "", false
	}
	return strings.TrimSpace(h[len(prefix):]), true
}

// errSessionRefused is a presented session token that is not a live session:
// malformed, unknown, revoked, expired or past its absolute lifetime. The
// wrapped reason is for the debug log; the wire answer is one 401.
var errSessionRefused = errors.New("delegated session refused")

// resolveSession finds the live session behind a presented token. A refusal
// is errSessionRefused (or store.ErrNotFound); anything else is a store
// failure and must NOT be answered as a bad token.
func (d *delegatedAPI) resolveSession(ctx context.Context, token string) (store.Session, error) {
	if !looksLikeSessionToken(token) {
		return store.Session{}, fmt.Errorf("%w: not a session token", errSessionRefused)
	}
	sess, err := d.sessions.GetDelegatedSession(ctx, hashSessionToken(token))
	if err != nil {
		return store.Session{}, err
	}
	now := d.now()
	switch {
	case sess.RevokedAt != nil:
		return store.Session{}, fmt.Errorf("%w: revoked", errSessionRefused)
	case !sess.ExpiresAt.After(now):
		return store.Session{}, fmt.Errorf("%w: expired", errSessionRefused)
	case !sess.AbsoluteExpiresAt.After(now):
		return store.Session{}, fmt.Errorf("%w: past absolute lifetime", errSessionRefused)
	}
	return sess, nil
}

// authenticateBearer is the Bearer twin of Authenticator.Authenticate: it
// resolves a session token to an Identity, writing the error response on
// failure. Called by requireAuth for any request whose Authorization scheme is
// Bearer.
//
// Bad tokens never reach Dovecot — there is no LOGIN on this path at all —
// but they do count against a per-IP budget so the endpoint cannot be used
// to search the token space at line rate.
//
// The budget counts REFUSALS and gates only refusals: a token that resolves
// to a live session is served even when its IP's budget is empty. Checking
// the budget first (as this did until AUTH-2) let anyone sharing the
// address — a NAT, or the whole Internet when the server only sees its
// proxy — sign every delegated user out with sixty junk tokens a minute.
// The lookup is one indexed read by hash, so serving it before the budget
// costs nothing the budget was protecting.
func (s *Server) authenticateBearer(w http.ResponseWriter, r *http.Request) (*Identity, bool) {
	d := s.delegated
	if d == nil {
		writeBearerChallenge(w, s.auth.realm)
		return nil, false
	}
	ip := clientIP(r)
	token, _ := bearerToken(r)
	sess, err := d.resolveSession(r.Context(), token)
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) && !errors.Is(err, errSessionRefused) {
			d.log.Error("delegated: session lookup failed", "error", err)
			writeGenericProblem(w, http.StatusServiceUnavailable, "session lookup failed")
			return nil, false
		}
		if ok, wait := d.bearerLimiter.take(networkOf(ip)); !ok {
			writeTooMany(w, wait, "too many failed authentication attempts; retry later")
			return nil, false
		}
		d.log.Debug("delegated: bearer refused", "reason", err.Error(), "remote", ip)
		writeBearerChallenge(w, s.auth.realm)
		return nil, false
	}

	// The store is consulted on EVERY request, exactly as the Basic path
	// does: disabling, suspending or deleting the account takes effect on
	// the next request, not at the session's TTL.
	id, ok := s.auth.requireProvisionedByID(r.Context(), w, sess.AccountID)
	if !ok {
		return nil, false
	}
	if !d.verifier.issuerPermits(sess.Issuer, id.Account.Email) {
		// The session was minted under a configuration that let its issuer
		// reach this domain; the running one does not. Narrowing an issuer's
		// domains must end the sessions it could no longer mint — not leave
		// them to run for up to the absolute lifetime.
		d.log.Warn("delegated: session outside its issuer's domains refused",
			"session_id", sess.ID, "issuer", sess.Issuer, "account_id", id.Account.ID)
		writeBearerChallenge(w, s.auth.realm)
		return nil, false
	}
	if _, ok := d.admitAccount(r.Context(), w, id.Account); !ok {
		return nil, false
	}
	id.Delegated = &sess
	id.Session = infoOf(sess)
	id.scopes = effectiveScopes(sess)
	id.session = sessionKeyOf(sess)
	d.touch(r.Context(), sess)
	return id, true
}

// touch records use, at most once per delegatedTouchInterval per session.
// Best-effort: its failure is logged and never fails the request.
func (d *delegatedAPI) touch(ctx context.Context, sess store.Session) {
	now := d.now()
	if sess.LastSeenAt != nil && now.Sub(*sess.LastSeenAt) < delegatedTouchInterval {
		return
	}
	if err := d.sessions.TouchSession(ctx, sess.ID, now); err != nil {
		d.log.Warn("delegated: recording session use failed", "session_id", sess.ID, "error", err)
	}
}

// writeBearerChallenge is the 401 for a refused bearer (RFC 6750 §3). The
// scheme in the challenge is Bearer, not Basic: a browser shows its native
// credential dialog only for Basic, and a delegated user has no password to
// type into one.
func writeBearerChallenge(w http.ResponseWriter, realm string) {
	w.Header().Set("WWW-Authenticate", fmt.Sprintf("Bearer realm=%q", realm))
	writeGenericProblem(w, http.StatusUnauthorized, "invalid session")
}

// writeTooMany is the 429 with Retry-After and the OpenAPI `Reason` body.
func writeTooMany(w http.ResponseWriter, wait time.Duration, reason string) {
	secs := int(math.Ceil(wait.Seconds()))
	if secs < 1 {
		secs = 1
	}
	w.Header().Set("Retry-After", fmt.Sprintf("%d", secs))
	writeJSON(w, http.StatusTooManyRequests, map[string]string{
		"reason": fmt.Sprintf("%s; try again in %d s", reason, secs),
	})
}

// RevokeAccountSessions ends every session of an account, a portal's and a
// phone's alike, the push/blob tokens it minted, and every open event stream of
// the account — Basic ones included (streams.go). It is the seam M1's
// accounts.SessionRevoker wires for suspend and delete (contract §2.4), and the
// credential diagnosis for a credential that is gone.
//
// reason is one of the session.Reason codes, and is what the rows keep. When it
// is the account's deletion, devices are also told to erase their mail.
//
// The streams are closed last, so that one opened meanwhile meets the
// revocation in its own check, and always, whatever the store answered.
func (s *Server) RevokeAccountSessions(ctx context.Context, accountID int64, reason string) error {
	defer s.closeAccountStreams(ctx, accountID)
	s.tokens.RevokeAccount(accountID)
	return s.endSessions(ctx, store.SessionFilter{AccountID: accountID}, reason)
}

// RevokeWebSessions is RevokeAccountSessions sparing the phones: the portals'
// sessions end, and with them the tokens and the streams of every browser. It
// is for an account that became read-only (L2-device-sessions §5.13).
func (s *Server) RevokeWebSessions(ctx context.Context, accountID int64, reason string) error {
	defer s.streams.closeWeb(accountID)
	s.tokens.revokeWeb(accountID)
	return s.endSessions(ctx, store.SessionFilter{AccountID: accountID, Kind: session.KindDelegated}, reason)
}

func (s *Server) endSessions(ctx context.Context, f store.SessionFilter, reason string) error {
	if s.sessions == nil {
		return nil
	}
	now := time.Now()
	if s.delegated != nil {
		now = s.delegated.now()
	}
	defer s.announceEnded()
	_, err := s.sessions.RevokeSessions(ctx, f, reason, reason == session.ReasonAccountDeleted, now)
	return err
}

// ---------------------------------------------------------------------------
// The four routes
// ---------------------------------------------------------------------------

// delegatedHost resolves the host the browser reached, or "" when it cannot
// be a configured host (a port is stripped; anything unparseable is nothing).
func delegatedHost(r *http.Request) string {
	return branding.NormalizeHost(r.Host)
}

// enabledFor answers the 404 question for a request: the feature exists for
// this host, or the generic not-found is written and false returned.
func (s *Server) delegatedEnabledFor(w http.ResponseWriter, r *http.Request) (*delegatedAPI, string, bool) {
	host := delegatedHost(r)
	if s.delegated == nil || host == "" || !s.delegated.verifier.configuredFor(host) {
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return nil, "", false
	}
	return s.delegated, host, true
}

// exchangeRequest is the OpenAPI `ExchangeRequest`.
type exchangeRequest struct {
	Token *string `json:"token"`
}

// readTokenBody reads and validates an exchange/revoke body, writing the
// 415/413/400 answers the OpenAPI document specifies.
func readTokenBody(w http.ResponseWriter, r *http.Request) (string, bool) {
	mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mt != "application/json" {
		writeJSON(w, http.StatusUnsupportedMediaType, map[string]string{
			"reason": "Content-Type must be application/json",
		})
		return "", false
	}
	body, err := io.ReadAll(io.LimitReader(r.Body, maxDelegatedBody+1))
	if err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"field": "", "reason": "unreadable request body"})
		return "", false
	}
	if len(body) > maxDelegatedBody {
		writeJSON(w, http.StatusRequestEntityTooLarge, map[string]string{"reason": "the body is too large"})
		return "", false
	}
	var req exchangeRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeJSON(w, http.StatusBadRequest, map[string]string{"field": "", "reason": "the body is not a JSON object"})
		return "", false
	}
	if req.Token == nil || *req.Token == "" {
		writeJSON(w, http.StatusBadRequest, map[string]string{"field": "token", "reason": "required"})
		return "", false
	}
	return *req.Token, true
}

// verifyPresented runs the shared front half of exchange and revoke: the
// per-IP budget, the body, the token, and the jti. On success the claims are
// verified and the jti consumed.
func (s *Server) verifyPresented(w http.ResponseWriter, r *http.Request, purpose string) (*delegatedAPI, delegatedClaims, bool) {
	d, host, ok := s.delegatedEnabledFor(w, r)
	if !ok {
		return nil, delegatedClaims{}, false
	}
	ip := clientIP(r)
	if ok, wait := d.exchangeLimiter.take(networkOf(ip)); !ok {
		writeTooMany(w, wait, "too many requests")
		return nil, delegatedClaims{}, false
	}
	token, ok := readTokenBody(w, r)
	if !ok {
		return nil, delegatedClaims{}, false
	}
	claims, err := d.verifier.verify(r.Context(), token, host, purpose)
	if err != nil {
		if errors.Is(err, errDelegatedKeysUnavailable) {
			d.log.Warn("delegated: issuer keys unavailable", "host", host, "error", err.Error())
			w.Header().Set("Retry-After", fmt.Sprintf("%d", jwksUnavailableRetryAfter))
			writeJSON(w, http.StatusServiceUnavailable, map[string]string{
				"reason": "the issuer's signing keys are temporarily unavailable",
			})
			return nil, delegatedClaims{}, false
		}
		d.refuseTokenResponse(w, host, ip, err)
		return nil, delegatedClaims{}, false
	}
	fresh, err := d.sessions.ConsumeDelegatedJTI(r.Context(), claims.Issuer, claims.JTI, claims.AcceptedUntil, d.now())
	if err != nil {
		d.log.Error("delegated: jti cache failed", "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "replay cache unavailable")
		return nil, delegatedClaims{}, false
	}
	if !fresh {
		d.refuseTokenResponse(w, host, ip, refuseToken("jti replayed"))
		return nil, delegatedClaims{}, false
	}
	return d, claims, true
}

// refuseTokenResponse is THE 401 for a refused token: one message, and the
// reason only in a debug log that never sees the token.
func (d *delegatedAPI) refuseTokenResponse(w http.ResponseWriter, host, ip string, err error) {
	d.observe(DelegatedExchangeInvalid)
	d.log.Debug("delegated: token refused", "host", host, "remote", ip, "reason", err.Error())
	writeGenericProblem(w, http.StatusUnauthorized, "invalid delegated token")
}

// handleDelegatedExchange serves POST /auth/delegated/exchange (§3.4).
func (s *Server) handleDelegatedExchange(w http.ResponseWriter, r *http.Request) {
	d, claims, ok := s.verifyPresented(w, r, purposeLogin)
	if !ok {
		return
	}
	ctx := r.Context()
	acct, err := s.auth.directory.GetAccountByEmail(ctx, claims.Subject)
	if err == nil && !d.verifier.permits(delegatedHost(r), claims.Issuer, claims.Subject) {
		// AUTH-1: a mailbox outside the issuer's declared domains is, to
		// that issuer, a mailbox that does not exist. Same answer, same
		// counter, and the store was read either way, so neither the body
		// nor the timing tells an issuer which foreign addresses exist.
		d.log.Warn("delegated: subject outside the issuer's domains",
			"issuer", claims.Issuer, "host", delegatedHost(r), "account_id", acct.ID)
		err = store.ErrNotFound
	}
	switch {
	case errors.Is(err, store.ErrNotFound):
		d.observe(DelegatedExchangeAccount)
		writeAccountProblem(w, "notProvisioned", "this mailbox is not provisioned in Muu")
		return
	case err != nil:
		d.log.Error("delegated: account lookup failed", "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "account lookup failed")
		return
	}
	status, ok := d.admitAccount(ctx, w, acct)
	if !ok {
		d.observe(DelegatedExchangeAccount)
		return
	}
	// The token is verified and the account usable: a session is minted only
	// on the host that owns the mailbox's domain (hostbinding.go).
	if !s.admitHost(w, r, &Identity{Account: acct}) {
		d.observe(DelegatedExchangeAccount)
		return
	}
	token, sess, err := d.newSession(acct, delegatedHost(r), claims.Issuer, d.now().Add(d.maxLife))
	if err == nil {
		sess, err = d.sessions.CreateDelegatedSession(ctx, sess)
	}
	if err != nil {
		d.log.Error("delegated: issuing a session failed", "account_id", acct.ID, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "session could not be created")
		return
	}
	d.observe(DelegatedExchangeOK)
	d.log.Info("delegated: session issued", "account_id", acct.ID, "issuer", claims.Issuer, "session_id", sess.ID)
	d.writeSession(w, token, sess, acct, status)
}

// handleDelegatedRenew serves POST /auth/delegated/renew (§3.5). The route
// is self-authenticating: a bearer, and only a bearer — a Basic login has no
// session to renew and answers the same 401 an invalid bearer does.
func (s *Server) handleDelegatedRenew(w http.ResponseWriter, r *http.Request) {
	d, _, ok := s.delegatedEnabledFor(w, r)
	if !ok {
		return
	}
	if _, isBearer := bearerToken(r); !isBearer {
		writeBearerChallenge(w, s.auth.realm)
		return
	}
	id, ok := s.authenticateBearer(w, r)
	if !ok {
		return
	}
	// Renewal mints a session, so it obeys the host binding like the exchange.
	if !s.admitHost(w, r, id) {
		return
	}
	old := id.Delegated
	ctx := r.Context()
	status, err := d.accounts.AccountStatus(ctx, id.Account.ID)
	if err != nil {
		d.log.Error("delegated: account status lookup failed", "account_id", id.Account.ID, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "account lookup failed")
		return
	}
	token, sess, err := d.newSession(id.Account, old.Host, old.Issuer, old.AbsoluteExpiresAt)
	if err == nil {
		// The old token keeps working for the grace window; a shorter remaining
		// life is left alone.
		sess, err = d.sessions.RenewDelegatedSession(ctx, old.ID, sess, d.now().Add(delegatedRenewGrace))
	}
	if errors.Is(err, store.ErrNotFound) {
		// Revoked since this request authenticated: signed out, or suspended.
		d.log.Info("delegated: renewal refused, the session was revoked meanwhile", "session_id", old.ID)
		writeBearerChallenge(w, s.auth.realm)
		return
	}
	if err != nil {
		d.log.Error("delegated: renewing a session failed", "account_id", id.Account.ID, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "session could not be renewed")
		return
	}
	d.writeSession(w, token, sess, id.Account, status)
}

// handleDelegatedLogout serves POST /auth/delegated/logout (§3.5): 204
// always. A token that resolves is revoked along with the account's push/blob
// tokens; one that does not resolve gets the same 204, because a sign-out
// must never fail on the user and "was it alive" tells a caller nothing.
func (s *Server) handleDelegatedLogout(w http.ResponseWriter, r *http.Request) {
	d, _, ok := s.delegatedEnabledFor(w, r)
	if !ok {
		return
	}
	if token, isBearer := bearerToken(r); isBearer {
		if sess, err := d.resolveSession(r.Context(), token); err == nil {
			// The whole sign-in, not the one row: a renewal answered just
			// before this, or whose answer never arrived, is the same person
			// signing out.
			if _, err := d.sessions.RevokeSessions(r.Context(), store.SessionFilter{AccountID: sess.AccountID,
				Kind: session.KindDelegated, Issuer: sess.Issuer, AbsoluteExpiresAt: sess.AbsoluteExpiresAt},
				session.ReasonUserSignedOut, false, d.now()); err != nil {
				d.log.Warn("delegated: logout revoke failed", "session_id", sess.ID, "error", err)
			}
			s.tokens.RevokeAccount(sess.AccountID)
			s.streams.closeSession(sess.AccountID, sessionKeyOf(sess))
		}
	}
	w.WriteHeader(http.StatusNoContent)
}

// handleDelegatedRevoke serves POST /auth/delegated/revoke (§3.6).
func (s *Server) handleDelegatedRevoke(w http.ResponseWriter, r *http.Request) {
	d, claims, ok := s.verifyPresented(w, r, purposeRevoke)
	if !ok {
		return
	}
	ctx := r.Context()
	acct, err := s.auth.directory.GetAccountByEmail(ctx, claims.Subject)
	if err == nil && !d.verifier.permits(delegatedHost(r), claims.Issuer, claims.Subject) {
		// Same binding as the exchange: out of scope reads as unknown.
		err = store.ErrNotFound
	}
	switch {
	case errors.Is(err, store.ErrNotFound):
		// Nothing to revoke. Idempotent, and no oracle about provisioning:
		// the answer is the count, which is honestly zero.
		writeJSON(w, http.StatusOK, map[string]int64{"revoked": 0})
		return
	case err != nil:
		d.log.Error("delegated: account lookup failed", "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "account lookup failed")
		return
	}
	// The person signed out of the portal (§3.6), which is the portal's way of
	// saying they signed out here.
	n, err := d.sessions.RevokeSessions(ctx,
		store.SessionFilter{AccountID: acct.ID, Kind: session.KindDelegated, Issuer: claims.Issuer},
		session.ReasonUserSignedOut, false, d.now())
	if err != nil {
		d.log.Error("delegated: issuer revoke failed", "account_id", acct.ID, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "sessions could not be revoked")
		return
	}
	if n > 0 {
		s.tokens.RevokeAccount(acct.ID)
	}
	// Unconditional: a stream can outlive the last live row of its session.
	s.streams.closeIssuer(acct.ID, claims.Issuer)
	d.log.Info("delegated: sessions revoked by issuer", "account_id", acct.ID, "issuer", claims.Issuer, "count", n)
	writeJSON(w, http.StatusOK, map[string]int64{"revoked": n})
}

// ---------------------------------------------------------------------------
// Per-IP token buckets
// ---------------------------------------------------------------------------

// ipRateLimiter is a token bucket per key (a client IP), `rate` tokens per
// `window`, refilling continuously. It is the shape lockoutTable's global
// budget has, applied per client. The key is clientIP, which is the real
// client only when MUU_TRUSTED_PROXIES names the proxy in front; without it
// every client behind that proxy shares one bucket (clientip.go).
type ipRateLimiter struct {
	mu       sync.Mutex
	now      func() time.Time
	capacity float64
	perSec   float64
	entries  map[string]*bucketEntry
}

type bucketEntry struct {
	tokens float64
	last   time.Time
	// held are tokens taken by hold and not settled yet.
	held int
}

func newIPRateLimiter(rate int, window time.Duration, now func() time.Time) *ipRateLimiter {
	return &ipRateLimiter{
		now:      now,
		capacity: float64(rate),
		perSec:   float64(rate) / window.Seconds(),
		entries:  make(map[string]*bucketEntry),
	}
}

// take spends one token for key. When none is left it reports how long until
// the next one.
func (l *ipRateLimiter) take(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.refill(key)
	if e.tokens >= 1 {
		e.tokens--
		return true, 0
	}
	return false, l.wait(e)
}

// refund returns a token taken for work that did not happen.
func (l *ipRateLimiter) refund(key string) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.refill(key)
	e.tokens = math.Min(l.capacity, e.tokens+1)
}

// hold takes a token whose fate is not decided yet; release settles it. Without
// one it reports how long until the next, and whether one may come back sooner
// because it is only held.
func (l *ipRateLimiter) hold(key string) (wait time.Duration, ok, held bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.refill(key)
	if e.tokens >= 1 {
		e.tokens--
		e.held++
		return 0, true, true
	}
	return l.wait(e), false, e.held > 0
}

func (l *ipRateLimiter) release(key string, back bool) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.refill(key)
	e.held = max(0, e.held-1)
	if back {
		e.tokens = math.Min(l.capacity, e.tokens+1)
	}
}

// peek reports whether a token is available WITHOUT spending it: the
// check before an attempt that may turn out not to deserve the charge.
func (l *ipRateLimiter) peek(key string) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	e := l.refill(key)
	if e.tokens >= 1 {
		return true, 0
	}
	return false, l.wait(e)
}

func (l *ipRateLimiter) wait(e *bucketEntry) time.Duration {
	missing := 1 - e.tokens
	return time.Duration(math.Ceil(missing/l.perSec)) * time.Second
}

// refill tops up key's bucket for the time elapsed. Callers hold mu.
func (l *ipRateLimiter) refill(key string) *bucketEntry {
	now := l.now()
	if len(l.entries) >= pruneThreshold {
		for k, e := range l.entries {
			if now.Sub(e.last) > pruneIdle {
				delete(l.entries, k)
			}
		}
	}
	e, ok := l.entries[key]
	if !ok {
		e = &bucketEntry{tokens: l.capacity, last: now}
		l.entries[key] = e
		return e
	}
	if elapsed := now.Sub(e.last).Seconds(); elapsed > 0 {
		e.tokens = math.Min(l.capacity, e.tokens+elapsed*l.perSec)
		e.last = now
	}
	return e
}
