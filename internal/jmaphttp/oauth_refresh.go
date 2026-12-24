package jmaphttp

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Refreshing a device session, and signing it out
// (docs/specs/L2-device-sessions.md §5.8; the rules are oauth.Rotation's).
//
// # One at a time
//
// A refresh is one decision about one row, held locked from reading it to
// writing what came out. The answer leaves after that is committed. If it is lost
// on the way, or muud dies in between, the app comes back with the token it still
// has, and rule R2 gives it what it missed.
//
// # What is looked at first
//
// Whether the token was replaced, before anything else in the request (profile
// §6.4): a copy of an old token is the evidence of a theft, however badly the
// rest was put together. Then the proof, and only then what became of the
// session, so that a token alone does not say.

const (
	// refreshesPerMinute for each session, counted once the key is proven.
	refreshesPerMinute = 30
	// refreshTimeout bounds the one transaction. It does not end when the app
	// hangs up: an app that does is about to come back.
	refreshTimeout = 10 * time.Second
	// previousTokenGrace is what is left to the access token before the newest
	// once the newest is in use: enough for the requests already on their way.
	previousTokenGrace = time.Minute
	// observation is how old a full session has to be for a refresh to end its
	// observation (§5.19-5).
	observation = 10 * time.Minute
)

// More labels of muu_oauth_token_total, and those of
// muu_oauth_refresh_reuse_total.
const (
	OAuthResultRetry   = "retry"
	OAuthResultRevoked = "revoked"

	RefreshReuseReplaced = "r4"
	RefreshReuseRetries  = "r6"
)

// ended is a session that a request put an end to, and the rule that did.
type ended struct {
	accountID, sessionID int64
	rule                 string
}

// evidence says what a rule saw, and no more than that. A replaced token that
// comes back was copied, or restored from a backup. Three answers in a row that
// had to be repeated may be that, or a phone on a very bad network.
func (e ended) evidence() string {
	if e.rule == RefreshReuseRetries {
		return "repeated lost answers, or a copied token"
	}
	return "a replaced refresh token came back"
}

func (e ended) change() store.DeviceChange {
	return store.DeviceChange{Revoke: session.ReasonRefreshReuse, Evidence: e.evidence()}
}

// refresh answers a refresh request (rules R0 to R6).
func (s *Server) refresh(r *http.Request, issuer string, form url.Values, now time.Time) (tokenResponse, string, *refusal) {
	o := s.oauth
	req, err := oauth.ParseRefresh(form, oauth.Resource(issuer))
	if wrong := (*oauth.TokenError)(nil); errors.As(err, &wrong) {
		return tokenResponse{}, "", refuse(wrong.Code, wrong.MuuCode, wrong.Description, OAuthResultInvalid)
	}
	access, accessHash, err := oauth.NewAccessToken()
	if err != nil {
		o.log.Error("oauth: no access token", "error", err)
		return tokenResponse{}, "", unavailable("backend_unavailable")
	}
	proof, proofErr := oauth.CheckProof(r.Header.Values("DPoP"), http.MethodPost, issuer+oauth.PathToken, o.tokenNonces, now)

	var (
		answer tokenResponse
		result = OAuthResultOK
		stop   *refusal
		over   ended
	)
	// asked is what Mailcow says of the credentials behind the session. It is
	// asked between two passes over the row, not while holding it, and only for a
	// request that has everything else right: the first pass stops there.
	var asked *credentialVerdict
	proven, wiped := false, int64(0)
	pass := func(d store.Device) (store.DeviceChange, error) {
		none := store.DeviceChange{}
		key, step, err := o.recognize(d, req.Token)
		if err != nil {
			return none, err
		}
		rotation := oauth.Rotation(d.Rotation)
		alive := d.RevokedAt == nil && d.Over(now) == ""
		if alive && step == oauth.StepReuse {
			// R4.
			stop, over = refuseReuse(), ended{d.AccountID, d.ID, RefreshReuseReplaced}
			return over.change(), nil
		}

		if !proven {
			if refused := o.provenRefresh(d, proof, proofErr, now); refused != nil {
				return none, refused
			}
			proven = true
		}
		if !alive {
			if d.RevokedAt == nil && o.doubtful() {
				return none, unavailable("backend_unavailable")
			}
			if d.RevokedAt != nil && d.Wipe {
				wiped = d.ID
			}
			return none, refuseOver(d, now)
		}
		if d.Host != resolveBrandingHost(r.Host) {
			return none, refuseRefreshToken()
		}
		if wrong := req.Problem(o.clients, d.ClientHash, d.Scopes); wrong != nil {
			return none, refuse(wrong.Code, wrong.MuuCode, wrong.Description, OAuthResultInvalid)
		}
		if err := s.admitDevice(d.Host, d.Account); err != nil {
			var account accountRefused
			errors.As(err, &account)
			return none, refuseAccount(account.reason)
		}

		if asked == nil {
			return none, askFirst{d}
		}
		if d.AppPasswordID != 0 && asked.appPassword == authn.AppPasswordUnknown && now.Sub(d.AppPasswordCheckedAt) >= o.grace {
			// Nobody can say, and it has been too long to go on assuming. The
			// session waits; it does not end.
			return none, unavailable(cannotVerify)
		}

		change := store.DeviceChange{
			KeepNewest: step == oauth.StepAdvance, AppPasswordHolds: asked.appPassword == authn.AppPasswordHolds,
		}
		if step == oauth.StepAdvance {
			next, ok := rotation.Advance()
			if !ok {
				// R6.
				stop, over = refuseReuse(), ended{d.AccountID, d.ID, RefreshReuseRetries}
				return over.change(), nil
			}
			rotation = next
		} else {
			// R2. The same refresh token as the answer that was lost, and never
			// another: two different ones would be two sessions, and a thief could
			// keep his. The access token of that answer stops working now, because
			// whoever has it is not who is asking.
			rotation = rotation.Repeat()
			result = OAuthResultRetry
		}
		refresh, err := oauth.RefreshToken(key, req.Token.Device, rotation.Generation)
		if err != nil {
			return none, err
		}
		ttl := o.ttlFor(d.Authn)
		change.Rotation = store.Rotation(rotation)
		change.TokenHash, change.ExpiresAt = accessHash, now.Add(ttl)
		change.IdleExpiresAt = now.Add(o.idle)
		change.Trusted = !limitedSession(d.Authn) && !now.Before(d.CreatedAt.Add(observation))
		answer = tokenResponse{
			TokenType: "DPoP", AccessToken: access, ExpiresIn: int64(ttl / time.Second), RefreshToken: refresh,
			Scope: strings.Join(d.Scopes, " "),
		}
		return change, nil
	}
	update := func() error {
		ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), refreshTimeout)
		defer cancel()
		return o.store.UpdateDevice(ctx, req.Token.Device, now, pass)
	}
	err = update()
	var ask askFirst
	if errors.As(err, &ask) {
		verdict, askErr := s.askCredentials(context.WithoutCancel(r.Context()), ask.device, now)
		if askErr != nil {
			o.log.Error("oauth: sessions could not be ended", "account_id", ask.device.AccountID, "error", askErr)
			return tokenResponse{}, "", unavailable("backend_unavailable")
		}
		asked = &verdict
		err = update()
	}

	var refused *refusal
	switch {
	case errors.As(err, &refused):
		s.signaled(r.Context(), wiped, wiped != 0, now)
		return tokenResponse{}, "", refused
	case errors.Is(err, store.ErrNotFound):
		return tokenResponse{}, "", refuseRefreshToken()
	case err != nil:
		// Also when the commit itself failed, and nobody knows whether it went
		// through: the app repeats, and gets what it missed either way.
		o.log.Error("oauth: a refresh failed", "error", err)
		return tokenResponse{}, "", unavailable("backend_unavailable")
	case stop != nil:
		o.log.Warn("oauth: a device session is ended", "why", over.evidence(), "rule", over.rule, "account_id", over.accountID, "session_id", over.sessionID)
		o.countReuse(over.rule)
		s.closeDevice(over.accountID, over.sessionID)
		s.announceEnded()
		return tokenResponse{}, "", stop
	}
	return answer, result, nil
}

// recognize says what a refresh token leads to, once it is certain that this
// server made it for this session (R0 otherwise, which ends nothing).
func (o *oauthAPI) recognize(d store.Device, token oauth.PresentedToken) (key []byte, step oauth.Step, err error) {
	key, err = o.sealer.Open(d.SealedKey, crypto.SessionAAD(d.PublicID))
	if err != nil {
		// A master key that is not loaded. Not the app's fault: it must not throw
		// its token away.
		return nil, oauth.StepUnknown, err
	}
	if step = oauth.Rotation(d.Rotation).Judge(token.Generation); step == oauth.StepUnknown || !token.VerifiedBy(key) {
		return nil, oauth.StepUnknown, refuseRefreshToken()
	}
	return key, step, nil
}

// provenRefresh checks that the request comes from the key of the session.
func (o *oauthAPI) provenRefresh(d store.Device, proof oauth.Proof, proofErr error, now time.Time) *refusal {
	if proofErr != nil {
		return o.refuseProof(proofErr)
	}
	if proof.Thumbprint != d.DPoPJKT {
		o.countProof(DPoPAtToken, DPoPResultKeyMismatch)
		return refuse(oauth.ErrInvalidDPoPProof, oauth.CodeDPoPKeyMismatch, "the proof is by another key than the session's", OAuthResultDPoP)
	}
	if err := o.tokenProofs.Use(proof.Thumbprint, proof, now); err != nil {
		return o.refuseProof(err)
	}
	o.countProof(DPoPAtToken, DPoPResultOK)
	if ok, wait := o.refreshes.take(strconv.FormatInt(d.ID, 10)); !ok {
		return throttled(wait)
	}
	return nil
}

// refuseOver tells a device what became of its session (R5, §5.14).
func refuseOver(d store.Device, now time.Time) *refusal {
	reason := d.RevokedReason
	if d.RevokedAt == nil {
		reason = d.Over(now)
	}
	r := refuse(oauth.ErrInvalidGrant, oauth.CodeSessionRevoked, "this session is over; sign in again", OAuthResultRevoked)
	if reason == session.ReasonIdleExpired || reason == session.ReasonMaxLifetime {
		r.MuuCode = oauth.CodeSessionExpired
	}
	if reason == "" {
		reason = session.ReasonUnknown
	}
	r.reason, r.wipe = reason, &d.Wipe
	return r
}

func refuseRefreshToken() *refusal {
	return refuse(oauth.ErrInvalidGrant, oauth.CodeTokenInvalid, "the refresh token is not valid; sign in again", OAuthResultInvalid)
}

func refuseReuse() *refusal {
	return refuse(oauth.ErrInvalidGrant, oauth.CodeRefreshReuse, "the session was ended for safety; sign in again", OAuthResultReuse)
}

// handleOAuthRevoke serves POST /oauth/revoke (RFC 7009): an app signing itself
// out. A genuine refresh token is enough: it ends the session it belongs to and
// gives nothing. What is not a token of this server is a 200 too, since there is
// nothing left to do about it.
func (s *Server) handleOAuthRevoke(w http.ResponseWriter, r *http.Request, _ string) {
	o := s.oauth
	w.Header().Set("Cache-Control", "no-store")
	if ok, wait := o.tokenRequests.take(clientNetwork(r)); !ok {
		throttled(wait).write(w)
		return
	}
	form, ok := readTokenForm(w, r)
	if !ok || len(form["token"]) != 1 || len(form["client_id"]) > 1 {
		refuse(oauth.ErrInvalidRequest, oauth.CodeMalformed, "a form with one token is required", "").write(w)
		return
	}
	if oauth.IsAccessToken(form.Get("token")) {
		// It would let whoever finds one in a log sign the phone out.
		refuse("unsupported_token_type", "", "send the refresh token", "").write(w)
		return
	}
	token, ok := oauth.ParseRefreshToken(form.Get("token"))
	if !ok {
		w.WriteHeader(http.StatusOK)
		return
	}
	now := o.now()
	var over ended
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), refreshTimeout)
	defer cancel()
	err := o.store.UpdateDevice(ctx, token.Device, now, func(d store.Device) (store.DeviceChange, error) {
		_, step, err := o.recognize(d, token)
		if err != nil {
			return store.DeviceChange{}, err
		}
		if d.RevokedAt != nil {
			return store.DeviceChange{}, errAlreadyOver
		}
		over = ended{accountID: d.AccountID, sessionID: d.ID}
		if step == oauth.StepReuse {
			over.rule = RefreshReuseReplaced
			return over.change(), nil
		}
		// RFC 7009 §2.1 has the server check whose the token is. A client_id that
		// no longer opens says nothing about that: the master key was rotated, and
		// the person still wants to leave.
		if client, err := o.clients.Open(form.Get("client_id")); err == nil {
			if hash, err := client.Hash(); err != nil || string(hash) != string(d.ClientHash) {
				return store.DeviceChange{}, refuse(oauth.ErrInvalidClient, oauth.CodeClientUnknown, "the token is another registration's", "")
			}
		}
		return store.DeviceChange{Revoke: session.ReasonUserSignedOut}, nil
	})
	var refused *refusal
	switch {
	case errors.As(err, &refused) && refused.MuuCode == oauth.CodeClientUnknown:
		refused.write(w)
		return
	case errors.As(err, &refused), errors.Is(err, store.ErrNotFound), errors.Is(err, errAlreadyOver):
	case err != nil:
		o.log.Error("oauth: a session could not be signed out", "error", err)
		unavailable("backend_unavailable").write(w)
		return
	default:
		o.countReuse(over.rule)
		s.closeDevice(over.accountID, over.sessionID)
		s.announceEnded()
	}
	w.WriteHeader(http.StatusOK)
}

var errAlreadyOver = errors.New("the session is over already")

func (o *oauthAPI) countReuse(rule string) {
	if o.recorder != nil && rule != "" {
		o.recorder.IncOAuthRefreshReuse(rule)
	}
}
