package jmaphttp

import (
	"context"
	"errors"
	"log/slog"
	"mime"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// The token endpoint (docs/specs/L2-device-sessions.md §5.7): the code that came
// back from the sign-in page, for a session.
//
// # Two proofs, always
//
// A code reaches the app through a redirect that another app may be listening
// to. So it is worth nothing alone: whoever exchanges it shows the verifier of
// the challenge the sign-in began with (PKCE) and signs with the key that was
// announced in it (dpop_jkt). There is no way to register, or to ask, without
// either.
//
// # What a request without them can do
//
// Nothing, not even spoil the code: a refused exchange leaves everything as it
// was. Only a second exchange WITH both proofs has an effect, and it is to end
// the session of the first: one of the two was not the app.
//
// # Nothing here is logged
//
// No code, token, proof or key is written anywhere, and the errors have fixed
// texts.

const (
	maxTokenBody = 16 * 1024

	// tokenRequestsPerMinute per client network. Each may cost a signature check, a
	// few reads and a question to Mailcow.
	tokenRequestsPerMinute = 60

	// limitedAccessTTL is the life of the access token of a session tied to an
	// app password, or of one that could not be told apart from that.
	limitedAccessTTL = 15 * time.Minute

	// limitedSessionMax is the ceiling of a session nobody could tell apart from
	// one with an app password. Nothing extends it (§5.19).
	limitedSessionMax = 7 * 24 * time.Hour

	// unusedSession is how long a session is kept that nobody has used once.
	unusedSession = 24 * time.Hour

	// DefaultAccessTTL is OAuthConfig.AccessTTL's default.
	DefaultAccessTTL = time.Hour

	maxUserAgent = 200
)

// The labels of muu_oauth_token_total and muu_dpop_proof_total that the page
// does not have, pinned against internal/metrics by a test in cmd/muud.
const (
	OAuthGrantCode    = "code"
	OAuthGrantRefresh = "refresh"
	OAuthGrantOther   = "other"

	OAuthResultInvalid = "invalid"
	OAuthResultReuse   = "reuse"
	OAuthResultDPoP    = "dpop"

	DPoPAtToken    = "token"
	DPoPAtResource = "resource"

	DPoPResultOK          = "ok"
	DPoPResultNonce       = "nonce"
	DPoPResultReplay      = "replay"
	DPoPResultInvalid     = "invalid"
	DPoPResultKeyMismatch = "key_mismatch"
	DPoPResultSkew        = "skew"
	DPoPResultFull        = "full"
)

// Sealer seals and opens the key a session's refresh tokens are derived from.
// *crypto.Keyring satisfies it.
type Sealer interface {
	Seal(plaintext, aad []byte) ([]byte, error)
	Open(envelope, aad []byte) ([]byte, error)
}

// refusal is an answer of the token endpoint that is not a session.
type refusal struct {
	status int
	oauth.TokenError
	// reason is muu_reason, for account_unavailable and for a session that is
	// over; for that one, wipe is muu_wipe.
	reason string
	wipe   *bool
	wait   time.Duration
	// result is its label in muu_oauth_token_total, "" for one that is part of
	// every sign-in.
	result string
}

func refuse(code, muuCode, description, result string) *refusal {
	return &refusal{status: http.StatusBadRequest, result: result,
		TokenError: oauth.TokenError{Code: code, MuuCode: muuCode, Description: description}} // secret-guard:allow
}

// The refusal of a code, one for every reason: which one it was is nobody's
// business who does not have the code, and the app does the same for all.
func refuseCode() *refusal {
	return refuse(oauth.ErrInvalidGrant, oauth.CodeInvalidCode, "the code is not valid, or not any more; sign in again", OAuthResultInvalid)
}

func refuseAccount(reason string) *refusal {
	r := refuse(oauth.ErrInvalidGrant, oauth.CodeAccountUnavailable, "this mailbox cannot sign in now", OAuthResultAccount)
	r.reason = reason
	return r
}

func unavailable(muuCode string) *refusal {
	return &refusal{status: http.StatusServiceUnavailable, result: OAuthResultBackend,
		TokenError: oauth.TokenError{Code: "temporarily_unavailable", MuuCode: muuCode, Description: "nothing was changed; retry later with the same request and a new proof"}} // secret-guard:allow
}

func throttled(wait time.Duration) *refusal {
	return &refusal{status: http.StatusTooManyRequests, wait: wait, result: OAuthResultRateLimited,
		TokenError: oauth.TokenError{Code: "rate_limited", MuuCode: "rate_limited", Description: "too many requests; retry later"}} // secret-guard:allow
}

func (r *refusal) write(w http.ResponseWriter) {
	if r.wait > 0 {
		w.Header().Set("Retry-After", retryAfter(r.wait))
	}
	body := map[string]any{"error": r.Code, "error_description": r.Description}
	if r.MuuCode != "" {
		body["muu_code"] = r.MuuCode
	}
	if r.reason != "" {
		body["muu_reason"] = r.reason
	}
	if r.wipe != nil {
		body["muu_wipe"] = *r.wipe
	}
	writeJSON(w, r.status, body)
}

// tokenResponse is RFC 6749 §5.1, which is all a refresh answers.
type tokenResponse struct {
	TokenType    string `json:"token_type"`
	AccessToken  string `json:"access_token"`
	ExpiresIn    int64  `json:"expires_in"`
	RefreshToken string `json:"refresh_token"`
	Scope        string `json:"scope"`
	*sessionBirth
}

// sessionBirth is what Muu adds when the session begins. It names no account:
// those are in the JMAP session object.
type sessionBirth struct {
	DeviceID    string `json:"muu_device_id"`
	Login       string `json:"muu_login"`
	Limited     bool   `json:"muu_limited"`
	JMAPSession string `json:"muu_jmap_session"`
}

// handleOAuthToken serves POST /oauth/token. Every refusal is a 400, whatever
// RFC 6749 allows (profile §6.2), except 429 and 503.
func (s *Server) handleOAuthToken(w http.ResponseWriter, r *http.Request, issuer string) {
	o := s.oauth
	h := w.Header()
	// RFC 6749 §5.1 asks for both, RFC 9449 §8.2 for the nonce in any answer.
	h.Set("Cache-Control", "no-store")
	h.Set("Pragma", "no-cache")
	h.Set("DPoP-Nonce", o.tokenNonces.Current(o.now()))

	grant, answer, result, refused := s.answerToken(w, r, issuer)
	if refused != nil {
		o.countToken(grant, refused.result)
		refused.write(w)
		return
	}
	o.countToken(grant, result)
	writeJSON(w, http.StatusOK, answer)
}

func (s *Server) answerToken(w http.ResponseWriter, r *http.Request, issuer string) (grant string, answer tokenResponse, result string, refused *refusal) {
	if ok, wait := s.oauth.tokenRequests.take(clientNetwork(r)); !ok {
		return OAuthGrantOther, answer, "", throttled(wait)
	}
	form, ok := readTokenForm(w, r)
	if !ok {
		return OAuthGrantOther, answer, "", refuse(oauth.ErrInvalidRequest, oauth.CodeMalformed, "the body must be a form, and short", OAuthResultInvalid)
	}
	if form.Get("grant_type") == oauth.GrantRefreshToken {
		answer, result, refused = s.refresh(r, issuer, form, s.oauth.now())
		return OAuthGrantRefresh, answer, result, refused
	}
	grant = OAuthGrantOther
	switch form.Get("grant_type") {
	case oauth.GrantAuthorizationCode:
		grant = OAuthGrantCode
	case oauth.GrantPairing:
		grant = OAuthGrantPairing
	}
	answer, refused = s.exchange(r, issuer, form)
	return grant, answer, OAuthResultOK, refused
}

// exchange answers a request with a code. The steps are in the order in which
// each needs the one before.
func (s *Server) exchange(r *http.Request, issuer string, form url.Values) (tokenResponse, *refusal) {
	o := s.oauth
	none := tokenResponse{}
	req, err := s.parseExchange(issuer, form)
	if wrong := (*oauth.TokenError)(nil); errors.As(err, &wrong) {
		return none, refuse(wrong.Code, wrong.MuuCode, wrong.Description, OAuthResultInvalid)
	}
	if err != nil {
		o.log.Error("oauth: a registration could not be hashed", "error", err)
		return none, unavailable("backend_unavailable")
	}

	now := o.now()
	proof, err := oauth.CheckProof(r.Header.Values("DPoP"), http.MethodPost, issuer+oauth.PathToken, o.tokenNonces, now)
	if err != nil {
		return none, o.refuseProof(err)
	}

	if form.Get("grant_type") == oauth.GrantPairing {
		if refused := s.waitForPairing(r, req, proof, now); refused != nil {
			return none, refused
		}
	}

	// Not cancelable from here on: an app that hangs up must not leave a session
	// half made, or a stolen one half ended.
	ctx := context.WithoutCancel(r.Context())
	hash := oauth.CodeHash(req.Code)
	code, err := o.store.GetOAuthCode(ctx, hash)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return none, refuseCode()
	case err != nil:
		o.log.Error("oauth: a code could not be looked up", "error", err)
		return none, unavailable("backend_unavailable")
	}
	if code.Host != resolveBrandingHost(r.Host) || !req.Redeems(code.ClientHash, code.RedirectURI, code.CodeChallenge) {
		return none, refuseCode()
	}
	if proof.Thumbprint != code.DPoPJKT {
		o.countProof(DPoPAtToken, DPoPResultKeyMismatch)
		if code.UsedAt != nil {
			return none, refuseCode()
		}
		return none, refuse(oauth.ErrInvalidDPoPProof, oauth.CodeDPoPKeyMismatch, "the proof is by another key than the sign-in's", OAuthResultDPoP)
	}
	// Only the key of a code gets this far, so only that key's memory can fill.
	if err := o.tokenProofs.Use(proof.Thumbprint, proof, now); err != nil {
		return none, o.refuseProof(err)
	}
	o.countProof(DPoPAtToken, DPoPResultOK)

	if code.UsedAt != nil {
		return none, s.codeReused(ctx, code)
	}
	if !code.ExpiresAt.After(now) {
		return none, refuseCode()
	}
	if refused := s.appPasswordStillHolds(ctx, code); refused != nil {
		return none, refused
	}
	return s.beginSession(ctx, r, issuer, req, code, now)
}

// readTokenForm reads the body, and nothing but the body: parameters in the URL
// would be in every log on the way.
func readTokenForm(w http.ResponseWriter, r *http.Request) (url.Values, bool) {
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/x-www-form-urlencoded" {
		return nil, false
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxTokenBody)
	if err := r.ParseForm(); err != nil {
		return nil, false
	}
	return r.PostForm, true
}

// refuseProof is the answer to a proof that CheckProof or Replays refused.
func (o *oauthAPI) refuseProof(err error) *refusal {
	o.countProof(DPoPAtToken, proofResult(err))
	var full *oauth.TooManyProofsError
	switch {
	case errors.As(err, &full):
		return throttled(full.Wait)
	case errors.Is(err, oauth.ErrProofNonce):
		return refuse(oauth.ErrUseDPoPNonce, "", "retry with the nonce of the DPoP-Nonce header", "")
	case errors.Is(err, oauth.ErrProofClock):
		return refuse(oauth.ErrInvalidDPoPProof, oauth.CodeClockSkew, "iat is too far from the time here", OAuthResultDPoP)
	}
	o.log.Debug("oauth: a DPoP proof was refused", "reason", err)
	return refuse(oauth.ErrInvalidDPoPProof, oauth.CodeDPoPInvalid, "the DPoP proof is missing or not valid", OAuthResultDPoP)
}

// proofResult is the metric label of a refused proof.
func proofResult(err error) string {
	var full *oauth.TooManyProofsError
	switch {
	case errors.As(err, &full):
		return DPoPResultFull
	case errors.Is(err, oauth.ErrProofNonce):
		return DPoPResultNonce
	case errors.Is(err, oauth.ErrProofClock):
		return DPoPResultSkew
	case errors.Is(err, oauth.ErrProofReplayed):
		return DPoPResultReplay
	}
	return DPoPResultInvalid
}

// codeReused ends the session of a code presented again with everything it takes
// (RFC 6749 §4.1.2, spec A-S23). The app that lost the first answer signs in
// again; a thief has nothing.
func (s *Server) codeReused(ctx context.Context, code store.OAuthCode) *refusal {
	s.log.Warn("oauth: a code was exchanged twice; its session is ended", "account_id", code.AccountID, "session_id", code.SessionID)
	if code.SessionID != 0 {
		if err := s.endDeviceSession(ctx, code.AccountID, code.SessionID, session.ReasonCodeReuse); err != nil {
			s.log.Error("oauth: a session could not be ended", "session_id", code.SessionID, "error", err)
			return unavailable("backend_unavailable")
		}
	}
	r := refuseCode()
	r.result = OAuthResultReuse
	return r
}

// appPasswordStillHolds asks Mailcow again about the app password behind a tied
// session: the person may have had ten minutes to delete it.
func (s *Server) appPasswordStillHolds(ctx context.Context, code store.OAuthCode) *refusal {
	if code.Authn != store.AuthnAppPassword {
		return nil
	}
	acct, err := s.auth.directory.GetAccount(ctx, code.AccountID)
	switch {
	case errors.Is(err, store.ErrNotFound):
		return refuseCode()
	case err != nil:
		s.log.Error("oauth: account lookup failed", "account_id", code.AccountID, "error", err)
		return unavailable("backend_unavailable")
	case s.oauth.signin.examiner == nil:
		return unavailable(cannotVerify)
	}
	holds, err := s.oauth.signin.examiner.Holds(ctx, authn.Subject{AccountID: acct.ID, Mailbox: acct.Email}, code.AppPasswordID)
	switch {
	case err != nil:
		s.log.Warn("oauth: an app password could not be checked again", "account_id", acct.ID, "error", err)
		return unavailable(cannotVerify)
	case !holds:
		s.log.Info("oauth: the app password of a sign-in no longer holds", "account_id", acct.ID, "app_password_id", code.AppPasswordID)
		return refuseCode()
	}
	return nil
}

// accountRefused is what beginSession's Admit answers.
type accountRefused struct{ reason string }

func (e accountRefused) Error() string { return "the account cannot sign in: " + e.reason }

// Reasons of account_unavailable that are not outcomes of the sign-in page.
const reasonNotProvisioned = "not_provisioned"

// admitDevice decides whether an account may have a device session on a host. Its
// error is an accountRefused.
func (s *Server) admitDevice(host string, acct store.Account) error {
	if problem := accountProblem(acct); problem != signinOK {
		return accountRefused{problem}
	}
	if v := s.branding.hostBinding().Admits(host, acct.Email); !v.OK {
		return accountRefused{signinWrongHost}
	}
	return nil
}

// limitedSession reports whether a way of signing in gives a session that is
// tied to an app password, or that could not be told apart from one.
func limitedSession(authnKind string) bool {
	return authnKind != store.AuthnMailboxPassword && authnKind != store.AuthnPairing
}

// ttlFor is how long an access token lasts.
func (o *oauthAPI) ttlFor(authnKind string) time.Duration {
	if limitedSession(authnKind) {
		return min(o.accessTTL, limitedAccessTTL)
	}
	return o.accessTTL
}

// beginSession creates the session of a code and everything its app needs.
func (s *Server) beginSession(ctx context.Context, r *http.Request, issuer string, req oauth.Exchange, code store.OAuthCode, now time.Time) (tokenResponse, *refusal) {
	o := s.oauth
	broken := func(what string, err error) (tokenResponse, *refusal) {
		o.log.Error("oauth: "+what, "account_id", code.AccountID, "error", err)
		return tokenResponse{}, unavailable("backend_unavailable")
	}
	id, err := store.NewDeviceID()
	if err != nil {
		return broken("no session id", err)
	}
	access, accessHash, err := oauth.NewAccessToken()
	if err != nil {
		return broken("no access token", err)
	}
	key, err := oauth.NewRefreshKey()
	if err != nil {
		return broken("no refresh key", err)
	}
	refresh, err := oauth.RefreshToken(key, id, 0)
	if err != nil {
		return broken("no refresh token", err)
	}
	sealed, err := o.sealer.Seal(key, crypto.SessionAAD(string(id)))
	if err != nil {
		return broken("the refresh key could not be sealed", err)
	}

	limited, ttl := limitedSession(code.Authn), o.ttlFor(code.Authn)
	grant := store.DeviceGrant{
		CodeHash: code.Hash, ID: id, TokenHash: accessHash, SealedKey: sealed,
		ClientName: req.Client.Name, SoftwareID: req.Client.SoftwareID, UserAgent: oauth.CleanText(r.UserAgent(), maxUserAgent),
		CreatedAt: now, ExpiresAt: now.Add(ttl),
		// An app uses its session at once. One that never does was given up half
		// way, and must not take a place for as long as a phone may be away.
		IdleExpiresAt: now.Add(min(o.idle, unusedSession)),
		MaxDevices:    o.signin.maxDevices,
		Admit:         func(acct store.Account) error { return s.admitDevice(code.Host, acct) },
	}
	if o.recordIP {
		grant.IP = clientIP(r)
	}
	if o.maxLife > 0 {
		grant.AbsoluteExpiresAt = now.Add(o.maxLife)
	}
	if ceiling := now.Add(limitedSessionMax); code.Authn == store.AuthnUnverified &&
		(grant.AbsoluteExpiresAt.IsZero() || grant.AbsoluteExpiresAt.After(ceiling)) {
		grant.AbsoluteExpiresAt = ceiling
	}

	acct, err := s.auth.directory.GetAccount(ctx, code.AccountID)
	if errors.Is(err, store.ErrNotFound) {
		return tokenResponse{}, refuseAccount(reasonNotProvisioned)
	} else if err != nil {
		return broken("account lookup failed", err)
	}
	sess, err := o.store.ExchangeOAuthCode(ctx, grant)
	var account accountRefused
	switch {
	case errors.As(err, &account):
		return tokenResponse{}, refuseAccount(account.reason)
	case errors.Is(err, store.ErrTooManyDevices):
		return tokenResponse{}, refuseAccount(signinTooManyDevices)
	case errors.Is(err, store.ErrCodeUsed):
		// Another exchange got there while this one was being checked.
		if again, err := o.store.GetOAuthCode(ctx, code.Hash); err == nil {
			return tokenResponse{}, s.codeReused(ctx, again)
		} else if !errors.Is(err, store.ErrNotFound) {
			return broken("a code could not be looked up", err)
		}
		return tokenResponse{}, refuseCode()
	case errors.Is(err, store.ErrNotFound):
		return tokenResponse{}, refuseCode()
	case err != nil:
		return broken("a session could not be created", err)
	}
	o.log.Info("oauth: a device session began", "account_id", sess.AccountID, "session_id", sess.ID, "device", sess.PublicID,
		"host", sess.Host, "authn", sess.Authn, slog.Bool("limited", limited))
	s.deviceAdded(ctx, sess)
	return tokenResponse{
		TokenType: "DPoP", AccessToken: access, ExpiresIn: int64(ttl / time.Second), RefreshToken: refresh,
		Scope:        strings.Join(sess.Scopes, " "),
		sessionBirth: &sessionBirth{DeviceID: sess.PublicID, Login: acct.Email, Limited: limited, JMAPSession: oauth.Resource(issuer)},
	}, nil
}

func (o *oauthAPI) countToken(grant, result string) {
	if o.recorder != nil && result != "" {
		o.recorder.IncOAuthToken(grant, result)
	}
}

func (o *oauthAPI) countProof(where, result string) {
	if o.recorder != nil {
		o.recorder.IncDPoPProof(where, result)
	}
}
