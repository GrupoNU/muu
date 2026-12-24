package jmaphttp

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/store"
)

// Adding a phone from the webmail, by a QR code and a number
// (docs/specs/L2-device-sessions.md §5.17; the rules are oauth.Pairings').
//
// Only the webmail with the mailbox password proven can make a code and approve a
// phone. An app password, a portal and a phone are answered as if there were no such
// thing, and so is everybody where Mailcow cannot say what was typed: what comes of a
// pairing is a full session, and nothing less may give one.

const (
	// pairingsPerHour for each mailbox.
	pairingsPerHour = 6
	maxPairingBody  = 4096
	// approvedCodeTTL is how long the phone has to come for its session.
	approvedCodeTTL = 2 * time.Minute
)

// The labels of muu_pairing_total, pinned by a test in cmd/muud.
const (
	PairingResultCreated  = "created"
	PairingResultClaimed  = "claimed"
	PairingResultApproved = "approved"
	PairingResultDenied   = "denied"
)

// OAuthGrantPairing is the label of oauth.GrantPairing in muu_oauth_token_total.
const OAuthGrantPairing = "pairing"

// problemRecentPassword is why somebody with the right password cannot pair: it
// changed days ago, and Dovecot may still be accepting the one before (§5.19).
const problemRecentPassword = "recent_password" // #nosec G101 -- a code, not a credential

// PairingAuditor records who let a phone in. *store.Store satisfies it.
type PairingAuditor interface {
	AuditPairing(ctx context.Context, accountID int64, approved bool, device string) error
}

// pairs reports whether the caller may add phones here.
func (s *Server) pairs(id *Identity) bool {
	return s.oauth.pairings != nil && id.mailboxPassword && id.Session == nil
}

// handlePairingCreate serves POST /oauth/pairing.
func (s *Server) handlePairingCreate(w http.ResponseWriter, r *http.Request) {
	o, id := s.oauth, identityOf(r)
	_, secret, basic := r.BasicAuth()
	if !s.pairs(id) || !basic {
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return
	}
	if ok, wait := o.pairingRate.take(accountKey(id.Account.ID)); !ok {
		w.Header().Set("Retry-After", retryAfter(wait))
		writeProblem(w, http.StatusTooManyRequests, map[string]any{
			"type": "about:blank", "status": http.StatusTooManyRequests, "code": deviceRateLimited, "detail": "too many codes; retry later"})
		return
	}
	// Asked now, and not only when the phone is approved, so that nobody is shown a
	// code that cannot work. That later answer is the one that counts.
	ev, err := o.signin.examiner.Examine(r.Context(), authn.Subject{AccountID: id.Account.ID, Mailbox: id.Account.Email, Since: id.Account.CreatedAt}, secret)
	switch {
	case err != nil || ev.Kind == authn.Unverifiable:
		writeProblem(w, http.StatusServiceUnavailable, map[string]any{
			"type": "about:blank", "status": http.StatusServiceUnavailable, "code": cannotVerify, "detail": "the password could not be checked; retry later"})
		return
	case ev.Kind != authn.MailboxPassword:
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return
	case ev.RecentPassword:
		writeAccountProblem(w, problemRecentPassword, "the password changed a few days ago; sign in on the phone with it")
		return
	}
	issuer := o.issuer(r)
	p, code, err := o.pairings.Begin(id.Account.ID, resolveBrandingHost(r.Host), o.now())
	if err != nil {
		o.log.Error("oauth: a pairing could not be made", "error", err)
		writeGenericProblem(w, http.StatusServiceUnavailable, "retry later")
		return
	}
	o.countPairing(PairingResultCreated)
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, map[string]any{
		"id": p.ID, "qr": oauth.PairingURL(issuer, code), "expiresIn": int(oauth.PairingTTL / time.Second)})
}

// pairingJSON is where a pairing is. The names are what the app said about itself.
type pairingJSON struct {
	State      oauth.PairingState `json:"state"`
	ExpiresIn  int                `json:"expiresIn"`
	DeviceName string             `json:"deviceName,omitempty"`
	ClientName string             `json:"clientName,omitempty"`
	// AsMuu is what the sign-in page says too: that the app introduces itself as Muu.
	// Any other is one this mail service does not know, and the person is warned.
	AsMuu    bool   `json:"asMuu,omitempty"`
	Platform string `json:"platform,omitempty"`
	// Problem is why a right number did not let the phone in. The pairing goes on,
	// and the number can be sent again, while State says that it is claimed.
	Problem string `json:"problem,omitempty"`
}

func (s *Server) writePairing(w http.ResponseWriter, p oauth.Pairing, problem string) {
	left := max(0, int(p.Expires.Sub(s.oauth.now())/time.Second))
	if p.State != oauth.PairingWaiting && p.State != oauth.PairingClaimed {
		left = 0
	}
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusOK, pairingJSON{State: p.State, ExpiresIn: left, Problem: problem,
		AsMuu:      introducesItselfAsMuu(p.Claim.OwnScheme, p.Claim.ClientName),
		DeviceName: p.Claim.DeviceName, ClientName: p.Claim.ClientName, Platform: p.Claim.DevicePlatform})
}

// handlePairingGet serves GET /oauth/pairing/{id}.
func (s *Server) handlePairingGet(w http.ResponseWriter, r *http.Request) {
	id := identityOf(r)
	if s.pairs(id) {
		if p, err := s.oauth.pairings.Of(r.PathValue("id"), id.Account.ID, s.oauth.now()); err == nil {
			s.writePairing(w, p, "")
			return
		}
	}
	writeGenericProblem(w, http.StatusNotFound, "not found")
}

// handlePairingApprove serves POST /oauth/pairing/{id}/approve. A wrong number, or
// none, ends the pairing: whoever is asked to type one that is not on their own phone
// is being robbed.
func (s *Server) handlePairingApprove(w http.ResponseWriter, r *http.Request) {
	o, id := s.oauth, identityOf(r)
	var body struct {
		MatchCode string `json:"matchCode"`
	}
	_, secret, basic := r.BasicAuth()
	if !s.pairs(id) || !basic {
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return
	}
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, maxPairingBody)).Decode(&body); err != nil {
		writeGenericProblem(w, http.StatusBadRequest, `the body must be {"matchCode": "NN"}`)
		return
	}
	pairingID := r.PathValue("id")
	p, err := o.pairings.Match(pairingID, id.Account.ID, body.MatchCode, o.now())
	switch {
	case errors.Is(err, oauth.ErrNoPairing):
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return
	case errors.Is(err, oauth.ErrPairingDenied):
		s.pairingSettled(r.Context(), id, p, false)
		s.writePairing(w, p, "")
		return
	case err != nil, p.State == oauth.PairingApproved:
		s.writePairing(w, p, "")
		return
	}

	// The same as the sign-in page asks before it gives a full session: two LOGINs
	// with a fresh answer of Mailcow in between (§5.19).
	out := o.signin.try(r.Context(), signinAttempt{
		host: resolveBrandingHost(r.Host), ip: clientNetwork(r), address: id.Account.Email, password: secret,
		binding: s.branding.hostBinding(),
	})
	problem := out.code
	if problem == signinOK && (out.authn != store.AuthnMailboxPassword || out.account.ID != id.Account.ID) {
		o.pairings.Deny(pairingID)
		p.State, problem = oauth.PairingDenied, problemRecentPassword
	}
	if problem != signinOK {
		o.log.Info("oauth: a phone with the right number was not let in", "account_id", id.Account.ID, "why", problem)
		s.writePairing(w, p, problem)
		return
	}
	if !o.pairings.Approve(pairingID, o.now()) {
		// Somebody else claimed it meanwhile, or the time ran out.
		p, _ = o.pairings.Of(pairingID, id.Account.ID, o.now())
		s.writePairing(w, p, "")
		return
	}
	now := o.now()
	c := p.Claim
	if err := o.store.CreateOAuthCode(context.WithoutCancel(r.Context()), store.OAuthCode{
		Hash: p.CodeHash, AccountID: id.Account.ID, Host: p.Host,
		ClientHash: c.ClientHash, CodeChallenge: c.CodeChallenge, DPoPJKT: c.DPoPThumbprint,
		Scopes: grantedScopes(c.Scopes, store.AuthnPairing), Authn: store.AuthnPairing, PasswordMarker: out.marker,
		DeviceName: c.DeviceName, DevicePlatform: c.DevicePlatform, CreatedAt: now, ExpiresAt: now.Add(approvedCodeTTL),
	}); err != nil {
		o.log.Error("oauth: an approved phone could not be let in", "account_id", id.Account.ID, "error", err)
		o.pairings.Deny(pairingID)
		p.State = oauth.PairingDenied
		s.writePairing(w, p, signinBackend)
		return
	}
	p.State = oauth.PairingApproved
	s.pairingSettled(r.Context(), id, p, true)
	s.writePairing(w, p, "")
}

// pairingSettled leaves word of how one ended.
func (s *Server) pairingSettled(ctx context.Context, id *Identity, p oauth.Pairing, approved bool) {
	result := PairingResultDenied
	if approved {
		result = PairingResultApproved
	}
	s.oauth.countPairing(result)
	s.log.Info("oauth: a pairing ended", "account_id", id.Account.ID, "result", result)
	if s.oauth.pairingAudit == nil {
		return
	}
	if err := s.oauth.pairingAudit.AuditPairing(context.WithoutCancel(ctx), id.Account.ID, approved, p.Claim.DeviceName); err != nil {
		s.log.Warn("oauth: a pairing could not be audited", "account_id", id.Account.ID, "error", err)
	}
}

// handlePairingClaim serves POST /oauth/pairing/claim, which the phone calls. Its
// refusals are the token endpoint's.
func (s *Server) handlePairingClaim(w http.ResponseWriter, r *http.Request, issuer string) {
	o := s.oauth
	if o.pairings == nil {
		writeGenericProblem(w, http.StatusNotFound, "not found")
		return
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("DPoP-Nonce", o.tokenNonces.Current(o.now()))
	match, left, refused := s.claimPairing(w, r, issuer)
	if refused != nil {
		refused.write(w)
		return
	}
	o.countPairing(PairingResultClaimed)
	writeJSON(w, http.StatusOK, map[string]any{
		"matchCode": match, "interval": int(oauth.PairingInterval / time.Second), "expiresIn": int(left / time.Second)})
}

func (s *Server) claimPairing(w http.ResponseWriter, r *http.Request, issuer string) (match string, left time.Duration, refused *refusal) {
	o := s.oauth
	if ok, wait := o.tokenRequests.take(clientNetwork(r)); !ok {
		return "", 0, throttled(wait)
	}
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		return "", 0, refuse(oauth.ErrInvalidRequest, oauth.CodeMalformed, "the Content-Type must be application/json", "")
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxPairingBody))
	if err != nil {
		return "", 0, refuse(oauth.ErrInvalidRequest, oauth.CodeMalformed, "the body could not be read, or is too long", "")
	}
	claim, err := oauth.ParseClaim(body, o.clients)
	if wrong := (*oauth.TokenError)(nil); errors.As(err, &wrong) {
		return "", 0, refuse(wrong.Code, wrong.MuuCode, wrong.Description, "")
	}
	if err != nil {
		o.log.Error("oauth: a registration could not be hashed", "error", err)
		return "", 0, unavailable("backend_unavailable")
	}
	now := o.now()
	proof, err := oauth.CheckProof(r.Header.Values("DPoP"), http.MethodPost, issuer+oauth.PathPairingClaim, o.tokenNonces, now)
	if err != nil {
		return "", 0, o.refuseProof(err)
	}
	claim.DPoPThumbprint = proof.Thumbprint
	match, left, err = o.pairings.Claim(claim.Code, resolveBrandingHost(r.Host), claim.Claim, now)
	if err != nil {
		if errors.Is(err, oauth.ErrPairingDenied) {
			o.log.Warn("oauth: a pairing code was claimed twice, or after its end")
		}
		return "", 0, refusePairing(err)
	}
	if err := o.tokenProofs.Use(proof.Thumbprint, proof, now); err != nil {
		return "", 0, o.refuseProof(err)
	}
	o.countProof(DPoPAtToken, DPoPResultOK)
	return match, left, nil
}

// refusePairing is the answer about one that is over, or that is not theirs.
func refusePairing(err error) *refusal {
	switch {
	case errors.Is(err, oauth.ErrPairingDenied):
		return refuse(oauth.ErrAccessDenied, oauth.CodePairingDenied, "the pairing was not approved; make another code", OAuthResultInvalid)
	case errors.Is(err, oauth.ErrPairingLate):
		return refuse(oauth.ErrExpiredToken, oauth.CodePairingExpired, "the code expired; make another", OAuthResultInvalid)
	case errors.Is(err, oauth.ErrNoPairing):
		return refuseCode()
	}
	return unavailable("backend_unavailable")
}

// waitForPairing answers a phone that was not let in yet, or never will be. Nil is to
// go on: it was, or nothing is known here of it, as after a restart, and the store has
// the last word.
func (s *Server) waitForPairing(r *http.Request, req oauth.Exchange, proof oauth.Proof, now time.Time) *refusal {
	o := s.oauth
	p, hurried, err := o.pairings.Ask(req.Code, proof.Thumbprint, now)
	if errors.Is(err, oauth.ErrNoPairing) || (err == nil && p.State == oauth.PairingApproved) {
		return nil
	}
	// Its key is known, and only that key's memory can fill.
	if used := o.tokenProofs.Use(proof.Thumbprint, proof, now); used != nil {
		return o.refuseProof(used)
	}
	o.countProof(DPoPAtToken, DPoPResultOK)
	switch {
	case err != nil:
		return refusePairing(err)
	case hurried:
		return refuse(oauth.ErrSlowDown, "", "wait five seconds more each time", "")
	}
	// Waiting is what it was told to do, and costs its network nothing.
	o.tokenRequests.refund(clientNetwork(r))
	return refuse(oauth.ErrAuthorizationPending, "", "the person has not typed the number yet", "")
}

// parseExchange reads a request for a session, by either grant.
func (s *Server) parseExchange(issuer string, form url.Values) (oauth.Exchange, error) {
	if form.Get("grant_type") == oauth.GrantPairing && s.oauth.pairings != nil {
		return oauth.ParsePairingExchange(form, oauth.Resource(issuer), s.oauth.clients)
	}
	return oauth.ParseExchange(form, oauth.Resource(issuer), s.oauth.clients)
}

func (o *oauthAPI) countPairing(result string) {
	if o.recorder != nil {
		o.recorder.IncPairing(result)
	}
}
