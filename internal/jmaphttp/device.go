package jmaphttp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// A phone on the resources: `Authorization: DPoP mat1_…` with a proof for each
// request (RFC 9449 §7; docs/specs/L2-device-sessions.md §5.9).
//
// It ends in the same Identity as the other two ways to authenticate, so nothing
// behind requireAuth knows of it. Three things are its own:
//
//   - the token alone opens nothing: the request is signed with the key the
//     session was born with, for this method and this address, once;
//   - the session belongs to the host it was created on;
//   - a phone whose session ended is told so, and why, on its next request,
//     because it has to act on it (§5.14).

// The machine-readable `code` of a refusal (spec §6.3).
const (
	deviceTokenExpired   = "tokenExpired" // #nosec G101 -- a code, not a credential
	deviceTokenInvalid   = "tokenInvalid" // #nosec G101 -- a code, not a credential
	deviceSessionRevoked = "sessionRevoked"
	deviceProofNonce     = "dpopNonce"
	deviceProofInvalid   = "dpopInvalid"
	deviceClockSkew      = "clockSkew"
	deviceRateLimited    = "rateLimited"
)

// unknownTokensPerMinute per client network. Only tokens that mean nothing here
// count, so that nobody's junk can hold up an app, whatever address they share.
const unknownTokensPerMinute = 60

// dpopToken extracts the credential of the DPoP scheme; ok is false when the
// header carries another scheme or nothing.
func dpopToken(r *http.Request) (string, bool) {
	scheme, token, ok := strings.Cut(r.Header.Get("Authorization"), " ")
	return strings.TrimLeft(token, " "), ok && strings.EqualFold(scheme, "DPoP")
}

// deviceRefusal is a 401 to an app.
type deviceRefusal struct {
	code   string
	err    string // the error parameter of the challenge (RFC 9449 §7.1)
	detail string
	// reason and wipe go with deviceSessionRevoked.
	reason string
	wipe   bool
}

func (d deviceRefusal) write(w http.ResponseWriter) {
	w.Header().Set("WWW-Authenticate", `DPoP error="`+d.err+`", algs="ES256"`)
	body := map[string]any{"type": "about:blank", "status": http.StatusUnauthorized, "code": d.code, "detail": d.detail}
	if d.code == deviceSessionRevoked {
		body["reason"], body["wipe"] = d.reason, d.wipe
	}
	writeProblem(w, http.StatusUnauthorized, body)
}

func writeProblem(w http.ResponseWriter, status int, body map[string]any) {
	raw, err := json.Marshal(body)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	w.Header().Set("Content-Type", problemContentType)
	w.WriteHeader(status)
	_, _ = w.Write(raw)
}

func invalidToken(detail string) deviceRefusal {
	return deviceRefusal{code: deviceTokenInvalid, err: "invalid_token", detail: detail}
}

func sessionOver(reason string, wipe bool) deviceRefusal {
	return deviceRefusal{code: deviceSessionRevoked, err: "invalid_token", detail: "this session is over; sign in again",
		reason: reason, wipe: wipe}
}

// writeDeviceThrottled is the 429 of an app.
func writeDeviceThrottled(w http.ResponseWriter, wait time.Duration) {
	w.Header().Set("Retry-After", retryAfter(wait))
	writeProblem(w, http.StatusTooManyRequests, map[string]any{
		"type": "about:blank", "status": http.StatusTooManyRequests, "code": deviceRateLimited, "detail": "too many requests; retry later",
	})
}

// authenticateDevice resolves a DPoP-bound token to an Identity, or writes the
// refusal. issuer is what the request was addressed to, by this server's own
// account of its hosts: the proof has to name it, and no header of a proxy has a
// say in it.
func (s *Server) authenticateDevice(w http.ResponseWriter, r *http.Request, issuer, token string) (*Identity, bool) {
	o := s.oauth
	now := o.now()
	// Every answer brings the nonce for the next request, and so none may be
	// answered from a cache (RFC 9449 §8.2). Handlers that say more override it.
	w.Header().Set("DPoP-Nonce", o.resourceNonces.Current(now))
	w.Header().Set("Cache-Control", "no-store")

	if len(r.Header.Values("Authorization")) != 1 {
		// RFC 9449 §7.2, figure 19.
		writeProblem(w, http.StatusBadRequest, map[string]any{"type": "about:blank", "status": http.StatusBadRequest,
			"detail": "one Authorization header, please"})
		return nil, false
	}
	sess, ok := s.deviceOfToken(w, r, token)
	if !ok {
		return nil, false
	}
	if sess.Host != resolveBrandingHost(r.Host) {
		o.log.Warn("oauth: a device session was presented on another host", "session_id", sess.ID, "host", sess.Host)
		invalidToken("the access token is not for this host").write(w)
		return nil, false
	}
	// Before anything is said about the session: a token somebody found somewhere
	// says nothing, not even that it is over.
	if !s.proven(w, r, issuer, sess, now) {
		return nil, false
	}
	switch over := sess.Over(now); {
	case sess.RevokedAt != nil:
		reason := sess.RevokedReason
		if reason == "" {
			reason = session.ReasonUnknown
		}
		s.signaled(r.Context(), sess.ID, sess.Wipe, now)
		sessionOver(reason, sess.Wipe).write(w)
		return nil, false
	case over != "" && o.doubtful():
		// It may be the clock that is over. An app that is told so throws its
		// tokens away, and that nobody could undo.
		writeGenericProblem(w, http.StatusServiceUnavailable, "the clock of this server may be wrong; retry later")
		return nil, false
	case over != "":
		sessionOver(over, false).write(w)
		return nil, false
	case !sess.ExpiresAt.After(now):
		deviceRefusal{code: deviceTokenExpired, err: "invalid_token", detail: "the access token expired"}.write(w)
		return nil, false
	}

	id, ok := s.deviceAccount(w, r, sess.AccountID)
	if !ok {
		return nil, false
	}
	if sess.Unconfirmed && !sess.Previous && !s.confirmed(w, r, sess, now) {
		return nil, false
	}
	id.Session, id.scopes, id.session = infoOf(sess), effectiveScopes(sess), sessionKeyOf(sess)
	// Not by a clock in doubt: the date would vouch for it after a restart.
	if (sess.LastSeenAt == nil || now.Sub(*sess.LastSeenAt) >= delegatedTouchInterval) && !o.doubtful() {
		ip := ""
		if o.recordIP {
			ip = clientIP(r)
		}
		if err := o.store.TouchDevice(r.Context(), sess.ID, now, ip); err != nil {
			o.log.Warn("oauth: recording session use failed", "session_id", sess.ID, "error", err)
		}
	}
	return id, true
}

// confirmed records that the newest access token of a session is in use (rule
// R3), which is what makes the refresh token before it worthless. Only a request
// that proved its key gets here, and only the first of each token writes.
//
// It fails when the token stopped working since it was looked up. That way no
// request, and no stream, is ever served with a token that a refresh has taken
// back.
func (s *Server) confirmed(w http.ResponseWriter, r *http.Request, sess store.Session, now time.Time) bool {
	ok, err := s.oauth.store.ConfirmDevice(r.Context(), sess.TokenHash, now, now.Add(previousTokenGrace), now.Add(s.oauth.idle))
	switch {
	case err != nil:
		s.oauth.log.Error("oauth: the use of a token could not be recorded", "session_id", sess.ID, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "session lookup failed")
		return false
	case !ok:
		invalidToken("the access token was replaced").write(w)
		return false
	}
	return true
}

// deviceOfToken finds the session of an access token.
func (s *Server) deviceOfToken(w http.ResponseWriter, r *http.Request, token string) (store.Session, bool) {
	o := s.oauth
	if oauth.IsAccessToken(token) {
		sess, err := o.store.GetDeviceSession(r.Context(), oauth.AccessTokenHash(token))
		switch {
		case err == nil && sess.Kind == session.KindDevice:
			return sess, true
		case err != nil && !errors.Is(err, store.ErrNotFound):
			o.log.Error("oauth: session lookup failed", "error", err)
			writeGenericProblem(w, http.StatusServiceUnavailable, "session lookup failed")
			return store.Session{}, false
		}
	}
	if ok, wait := o.unknownTokens.take(clientNetwork(r)); !ok {
		writeDeviceThrottled(w, wait)
		return store.Session{}, false
	}
	invalidToken("the access token is not valid").write(w)
	return store.Session{}, false
}

// proven checks the proof of a request against the session it claims.
func (s *Server) proven(w http.ResponseWriter, r *http.Request, issuer string, sess store.Session, now time.Time) bool {
	o := s.oauth
	proof, err := oauth.CheckProof(r.Header.Values("DPoP"), r.Method, issuer+r.URL.EscapedPath(), o.resourceNonces, now)
	if err == nil {
		if proof.Thumbprint != sess.DPoPJKT {
			// RFC 9449 §7.1, figure 16: it is the token that is wrong for this key.
			o.countProof(DPoPAtResource, DPoPResultKeyMismatch)
			invalidToken("the access token is bound to another key").write(w)
			return false
		}
		if !proof.ForToken(sess.TokenHash) {
			err = oauth.ErrProof
		} else {
			err = o.resourceProofs.Use(strconv.FormatInt(sess.ID, 10), proof, now)
		}
	}
	if err == nil {
		o.countProof(DPoPAtResource, DPoPResultOK)
		return true
	}
	o.countProof(DPoPAtResource, proofResult(err))
	var full *oauth.TooManyProofsError
	switch {
	case errors.As(err, &full):
		writeDeviceThrottled(w, full.Wait)
	case errors.Is(err, oauth.ErrProofNonce):
		deviceRefusal{code: deviceProofNonce, err: oauth.ErrUseDPoPNonce, detail: "retry with the nonce of the DPoP-Nonce header"}.write(w)
	case errors.Is(err, oauth.ErrProofClock):
		deviceRefusal{code: deviceClockSkew, err: oauth.ErrInvalidDPoPProof, detail: "iat is too far from the time here"}.write(w)
	default:
		o.log.Debug("oauth: a DPoP proof was refused", "session_id", sess.ID, "reason", err)
		deviceRefusal{code: deviceProofInvalid, err: oauth.ErrInvalidDPoPProof, detail: "the DPoP proof is missing or not valid"}.write(w)
	}
	return false
}

// deviceAccount is requireProvisionedByID with a `code` in every refusal, which
// an app shows a screen for.
func (s *Server) deviceAccount(w http.ResponseWriter, r *http.Request, accountID int64) (*Identity, bool) {
	acct, err := s.auth.directory.GetAccount(r.Context(), accountID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		writeAccountProblem(w, "notProvisioned", "this mailbox is not served here any more")
		return nil, false
	case err != nil:
		s.log.Error("oauth: account lookup failed", "account_id", accountID, "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "account lookup failed")
		return nil, false
	case refuseAccountLifecycle(w, acct):
		return nil, false
	case acct.State == store.AccountDisabled:
		writeAccountProblem(w, "disabled", "this account is disabled")
		return nil, false
	}
	return &Identity{Account: acct, AccountID: jmap.EncodeAccountID(acct.ID)}, true
}

// endDeviceSession ends one device session with what it left open: its
// short-lived tokens, then its streams (streams.go, on the order).
func (s *Server) endDeviceSession(ctx context.Context, accountID, sessionID int64, reason string) error {
	defer s.closeDevice(accountID, sessionID)
	defer s.announceEnded()
	_, err := s.oauth.store.RevokeSessions(ctx, store.SessionFilter{ID: sessionID}, reason, false, s.oauth.now())
	return err
}

// closeDevice ends what a session that is over left open.
func (s *Server) closeDevice(accountID, sessionID int64) {
	key := sessionKey{device: sessionID}
	s.tokens.revokeSession(accountID, key)
	s.streams.closeSession(accountID, key)
}

// deviceOver reports whether the device session behind something it left open has
// ended, and as what label of muu_eventsource_closed_total. A store that does
// not answer is an error and says nothing.
//
// host is where that something is being used, "" if it has not moved since it
// was opened: a session is good on one host, and so is what it leaves (§5.9).
func (s *Server) deviceOver(ctx context.Context, key sessionKey, host string) (reason string, err error) {
	if !key.isDevice() || s.oauth == nil {
		return "", nil
	}
	sess, err := s.oauth.store.GetDeviceSessionByID(ctx, key.device)
	switch {
	case errors.Is(err, store.ErrNotFound), err == nil && sess.RevokedAt != nil:
		return StreamClosedRevoked, nil
	case err != nil:
		return "", err
	case host != "" && host != sess.Host:
		return StreamClosedRevoked, nil
	case sess.Over(s.oauth.now()) != "":
		return StreamClosedExpired, nil
	}
	return "", nil
}
