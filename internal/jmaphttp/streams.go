package jmaphttp

import (
	"context"
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Ending an open EventSource stream (docs/specs/L2-device-sessions.md, E1).
//
// Every other route re-checks the caller on each request, so revoking a
// session or suspending an account takes effect on the next one. A stream is
// ONE request that lasts for hours: nothing re-checked it, so a revoked
// session kept being told about new mail for as long as its tab stayed open.
//
// The registry below is what a revocation reaches into. Three things close a
// stream, and each names exactly which ones:
//
//   - the account is suspended, deleted, or loses its credential: all of its
//     streams, however they were authenticated;
//   - a delegated session ends (logout, or its issuer's revoke): that
//     session's streams and no others;
//   - the push token a stream was opened with is revoked (the webmail's own
//     sign-out): that stream.
//
// # Why there is no window
//
// A stream registers first and is checked against the store second
// (Server.streamStillAllowed), while a revocation writes the store first and
// closes second. Whichever order the two interleave in, one of them sees the
// other: either the closer finds the stream, or the check finds the
// revocation.
//
// A revocation written by another process (`muuctl account disable`), and a
// session that simply expires, reach no registry; the periodic check in
// streamEvents ends those streams within streamRecheckInterval.

// The reasons a stream was ended by the server, the closed label set of
// muu_eventsource_closed_total.
const (
	// StreamClosedRevoked is a session or credential that was revoked.
	StreamClosedRevoked = "revoked"
	// StreamClosedSuspended is an account Muu no longer serves: suspended,
	// disabled, being deleted, or gone.
	StreamClosedSuspended = "suspended"
	// StreamClosedTokenVoided is the stream's own push token being revoked.
	StreamClosedTokenVoided = "token_voided"
	// StreamClosedExpired is a session that ran out by itself.
	StreamClosedExpired = "expired"
)

// SSECloseRecorder counts streams ended by the server. An optional extension
// of RequestRecorder found by type assertion, like SSERecorder.
type SSECloseRecorder interface {
	IncEventSourceClosed(reason string)
}

// sessionKey names the session a credential belongs to. The zero value is
// Basic: no session, so nothing that ends one session matches it.
//
// A device session is its row, for life. A delegated one is NOT the row id,
// because a renewal creates a new row and the stream
// opened before it belongs to the same sign-in. The issuer and the absolute
// expiry are what every renewal copies unchanged (handleDelegatedRenew), so
// together with the account they name the chain. Two sign-ins of one account
// through one issuer in the same microsecond would share a key; ending one
// would then also end the other's stream, which reconnects.
type sessionKey struct {
	issuer   string
	absolute int64 // AbsoluteExpiresAt, Unix microseconds: PostgreSQL's precision
	device   int64 // the row of a device session; 0 for any other
}

func (k sessionKey) isDevice() bool { return k.device != 0 }

func sessionKeyOf(sess store.Session) sessionKey {
	if sess.Kind == session.KindDevice {
		return sessionKey{device: sess.ID}
	}
	return sessionKey{issuer: sess.Issuer, absolute: sess.AbsoluteExpiresAt.UnixMicro()}
}

// openStream is one live EventSource response.
type openStream struct {
	accountID int64
	session   sessionKey
	tokenID   string // the push token's nonce; empty when a header authenticated

	closed chan struct{}
	reason string // written once, before closed is closed
}

// end marks the stream closed. Callers hold the registry's lock.
func (st *openStream) end(reason string) {
	st.reason = reason
	close(st.closed)
}

// isClosed reports whether the server ended the stream.
func (st *openStream) isClosed() bool {
	select {
	case <-st.closed:
		return true
	default:
		return false
	}
}

// streamRegistry indexes the open streams by account. Safe for concurrent use.
type streamRegistry struct {
	mu        sync.Mutex
	byAccount map[int64]map[*openStream]struct{}
}

func newStreamRegistry() *streamRegistry {
	return &streamRegistry{byAccount: make(map[int64]map[*openStream]struct{})}
}

// open registers a stream for an authenticated caller.
func (r *streamRegistry) open(id *Identity) *openStream {
	st := &openStream{
		accountID: id.Account.ID,
		session:   id.session,
		tokenID:   id.tokenID,
		closed:    make(chan struct{}),
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.byAccount[st.accountID] == nil {
		r.byAccount[st.accountID] = make(map[*openStream]struct{})
	}
	r.byAccount[st.accountID][st] = struct{}{}
	return st
}

// forget removes a stream whose handler is returning.
func (r *streamRegistry) forget(st *openStream) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.dropLocked(st)
}

func (r *streamRegistry) dropLocked(st *openStream) {
	per := r.byAccount[st.accountID]
	delete(per, st)
	if len(per) == 0 {
		delete(r.byAccount, st.accountID)
	}
}

// closeMatching ends the account's streams that match.
func (r *streamRegistry) closeMatching(accountID int64, reason string, match func(*openStream) bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for st := range r.byAccount[accountID] {
		if match(st) {
			// Dropped here, not only by the handler, so a second revocation
			// cannot close the channel twice.
			r.dropLocked(st)
			st.end(reason)
		}
	}
}

// closeAccount ends every stream of the account.
func (r *streamRegistry) closeAccount(accountID int64, reason string) {
	r.closeMatching(accountID, reason, func(*openStream) bool { return true })
}

// closeWeb ends every stream of the account that is not a device's.
func (r *streamRegistry) closeWeb(accountID int64) {
	r.closeMatching(accountID, StreamClosedRevoked, func(st *openStream) bool { return !st.session.isDevice() })
}

// closeSession ends the streams of one session and of no other
// caller of the same account.
func (r *streamRegistry) closeSession(accountID int64, key sessionKey) {
	if key == (sessionKey{}) {
		return // Basic is not a session; this must never mean "all of them"
	}
	r.closeMatching(accountID, StreamClosedRevoked, func(st *openStream) bool { return st.session == key })
}

// closeIssuer ends the streams of every session one issuer created.
func (r *streamRegistry) closeIssuer(accountID int64, issuer string) {
	if issuer == "" {
		return
	}
	r.closeMatching(accountID, StreamClosedRevoked, func(st *openStream) bool { return st.session.issuer == issuer })
}

// closeToken ends the streams opened with one push token.
func (r *streamRegistry) closeToken(accountID int64, tokenID string) {
	if tokenID == "" {
		return
	}
	r.closeMatching(accountID, StreamClosedTokenVoided, func(st *openStream) bool { return st.tokenID == tokenID })
}

// closeAccountStreams ends every stream of the account, naming the cause from
// the account's own row. A read that fails only costs the label.
func (s *Server) closeAccountStreams(ctx context.Context, accountID int64) {
	reason := StreamClosedRevoked
	if acct, err := s.auth.directory.GetAccount(ctx, accountID); errors.Is(err, store.ErrNotFound) ||
		(err == nil && !accountServed(acct)) {
		reason = StreamClosedSuspended
	}
	s.streams.closeAccount(accountID, reason)
}

// accountServed reports whether Muu serves this account at all: the condition
// requireProvisioned answers with its 403s.
func accountServed(acct store.Account) bool {
	return acct.State != store.AccountDisabled && !acct.Suspended && !acct.IsDeleting()
}

// streamStillAllowed is the check a stream makes right after registering: has
// the credential that authenticated it been revoked in the meantime? It writes
// the refusal and returns false when it has. See the file comment for why this
// order leaves no window.
func (s *Server) streamStillAllowed(w http.ResponseWriter, r *http.Request, id *Identity) bool {
	if _, ok := s.auth.requireProvisionedByID(r.Context(), w, id.Account.ID); !ok {
		return false
	}
	if id.tokenID != "" && !s.tokens.outstanding(id.tokenID) {
		writeGenericProblem(w, http.StatusForbidden, "invalid, expired or revoked token")
		return false
	}
	if id.Delegated != nil {
		sess, err := s.delegated.sessions.GetDelegatedSession(r.Context(), id.Delegated.TokenHash)
		if errors.Is(err, store.ErrNotFound) || (err == nil && sess.RevokedAt != nil) {
			writeBearerChallenge(w, s.auth.realm)
			return false
		}
		if err != nil {
			s.log.Error("jmaphttp: session lookup failed", "error", err)
			writeGenericProblem(w, http.StatusServiceUnavailable, "session lookup failed")
			return false
		}
	}
	over, err := s.deviceOver(r.Context(), id.session, "")
	switch {
	case err != nil:
		s.log.Error("jmaphttp: session lookup failed", "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "session lookup failed")
		return false
	case over != "" && id.tokenID != "":
		writeGenericProblem(w, http.StatusForbidden, "invalid, expired or revoked token")
		return false
	case over != "":
		// The next request is told the reason.
		invalidToken("this session is over").write(w)
		return false
	}
	return true
}

// streamOver is the periodic check of an open stream: the reason to end it, or
// "". A store that does not answer changes nothing: only a definite answer
// ends a stream.
func (s *Server) streamOver(ctx context.Context, st *openStream) string {
	acct, err := s.auth.directory.GetAccount(ctx, st.accountID)
	if errors.Is(err, store.ErrNotFound) || (err == nil && !accountServed(acct)) {
		return StreamClosedSuspended
	}
	if st.session.issuer != "" && s.delegated != nil {
		live, err := s.delegated.sessions.DelegatedSignInLive(ctx, st.accountID, st.session.issuer,
			time.UnixMicro(st.session.absolute), s.delegated.now())
		if err == nil && !live {
			return StreamClosedExpired
		}
	}
	// A device's own access token running out does not count: the stream lasts
	// as long as the session (§5.9).
	if over, err := s.deviceOver(ctx, st.session, ""); err == nil {
		return over
	}
	return ""
}

// streamRecheckInterval is how often an open stream asks the store whether its
// account is still served and its session still live. One or two indexed reads
// a minute per open tab. A variable so a test can drive the real path without
// waiting for it.
var streamRecheckInterval = time.Minute
