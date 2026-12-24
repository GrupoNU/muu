package jmaphttp

import (
	"context"
	"errors"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/oauth/oauthtest"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Refreshing (docs/specs/L2-device-sessions.md §5.8 and §11, S4). What needs a
// real database or a real connection is in app_e2e_test.go.

func wantServed(t *testing.T, what string, got answer) {
	t.Helper()
	if got.status != http.StatusOK {
		t.Errorf("%s: %d %s", what, got.status, got.body)
	}
}

// thief is somebody with a copy of everything the app has, its key included.
func (a *testApp) thief() *testApp {
	c := *a
	return &c
}

// R1 and R3.
func TestRefreshGivesNewTokens(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	old := a.thief()
	got := a.refresh()
	if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-store" || got.header.Get("DPoP-Nonce") == "" {
		t.Fatalf("%d %s", got.status, got.body)
	}
	m := got.json(t)
	if len(m) != 5 || m["token_type"] != "DPoP" || m["expires_in"] != 3600.0 || m["scope"] != strings.Join(oauth.Scopes, " ") ||
		a.tokens.Access == old.tokens.Access || a.tokens.Refresh == old.tokens.Refresh {
		t.Errorf("%s", got.body)
	}
	if fx.store.session(1).PublicID != a.tokens.DeviceID {
		t.Error("the device has another id")
	}
	// Both access tokens open while the app may still be using the first.
	wantServed(t, "the one before", old.get(PathWellKnown))
	wantServed(t, "the new one", a.get(PathWellKnown))
	// The new one is in use: a minute for what was on its way, no more.
	fx.clock.Advance(59 * time.Second)
	wantServed(t, "within the minute", old.get(PathWellKnown))
	fx.clock.Advance(time.Second)
	wantDenied(t, "after it", old.get(PathWellKnown), http.StatusUnauthorized, "tokenExpired")
	if want := []string{"code/ok", "refresh/ok"}; !slices.Equal(fx.counter.tokens, want) {
		t.Errorf("counted %v", fx.counter.tokens)
	}
	// And on, long past the life of any one token.
	for range 60 {
		fx.clock.Advance(2 * 24 * time.Hour)
		wantDenied(t, "days later", a.get(PathWellKnown), http.StatusUnauthorized, "tokenExpired")
		wantServed(t, "refreshing", a.refresh())
		wantServed(t, "and going on", a.get(PathWellKnown))
	}
}

// R2, mutation: a different refresh token for the same generation.
func TestLostResponseReturnsSameRefreshToken(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	first := a.refreshUnanswered().json(t)
	again := a.refreshUnanswered().json(t)
	if got := a.refresh(); got.status != http.StatusOK {
		t.Fatalf("%d %s", got.status, got.body)
	}
	if first["refresh_token"] != a.tokens.Refresh || again["refresh_token"] != a.tokens.Refresh {
		t.Error("an answer that is repeated gives another refresh token")
	}
	if first["access_token"] == a.tokens.Access || again["access_token"] == a.tokens.Access {
		t.Error("it gives the access token that somebody else may have")
	}
	wantServed(t, "the session", a.get(PathWellKnown))
	wantServed(t, "and its next refresh", a.refresh())
	if want := []string{"code/ok", "refresh/ok", "refresh/retry", "refresh/retry", "refresh/ok"}; !slices.Equal(fx.counter.tokens, want) {
		t.Errorf("counted %v", fx.counter.tokens)
	}
}

// R2, mutation: leaving the undelivered access token alive. R3 with it: the
// token before stays, because it is the only one the app has.
func TestRetryVoidsTheUndeliveredAccessToken(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	old := a.thief()
	lost := a.thief()
	mustJSON(t, a.refreshUnanswered().body, &lost.tokens)
	wantServed(t, "repeating", a.refresh())
	wantDenied(t, "the access token that was lost", lost.get(PathWellKnown), http.StatusUnauthorized, "tokenInvalid")
	wantServed(t, "the one before the refresh", old.get(PathWellKnown))
	wantServed(t, "the one that arrived", a.get(PathWellKnown))
}

// R3, mutation: confirming with a token of the generation before. The app goes on
// with what it has before it repeats the refresh, and that says nothing about the
// answer it is missing.
func TestOldAccessTokenDoesNotConfirm(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.refreshUnanswered()
	for range 3 {
		wantServed(t, "with the old access token", a.get(PathWellKnown))
	}
	if fx.store.rotation(1).Confirmed {
		t.Fatal("the old token confirmed the new ones")
	}
	wantServed(t, "repeating the refresh", a.refresh())
	wantServed(t, "and going on", a.get(PathWellKnown))
}

// R3, mutation: confirming on a request that was refused.
func TestFailedRequestDoesNotConfirm(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	lost := a.thief()
	mustJSON(t, a.refreshUnanswered().body, &lost.tokens)
	// Whoever has the token that was lost and not the key.
	stranger := lost.thief()
	stranger.key = oauthtest.NewKey(t)
	wantDenied(t, "another key", stranger.get(PathWellKnown), http.StatusUnauthorized, "tokenInvalid")
	r := lost.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
	r.Header.Set("Authorization", "DPoP "+lost.tokens.Access)
	wantDenied(t, "no proof", lost.send(r), http.StatusUnauthorized, "dpopInvalid")
	// The account closed for a moment.
	acct := anaAccount()
	acct.State = store.AccountDisabled
	fx.dir.put(acct)
	wantDenied(t, "disabled", lost.get(PathWellKnown), http.StatusForbidden, "disabled")
	fx.dir.put(anaAccount())
	if fx.store.rotation(1).Confirmed {
		t.Fatal("a refused request confirmed the tokens")
	}
	wantServed(t, "repeating the refresh", a.refresh())
}

// R4: a token that was replaced ends the session, for whoever has it.
func TestReplacedTokenEndsTheSession(t *testing.T) {
	t.Parallel()
	for name, use := range map[string]func(a *testApp){
		"the new access token was used":  func(a *testApp) { a.get(PathWellKnown) },
		"the new refresh token was used": func(a *testApp) { a.refresh() },
	} {
		fx := newOAuthFixture(t, nil)
		a := fx.signedIn(t)
		copied := a.thief()
		a.refresh()
		use(a)
		stream := fx.srv.streams.open(&Identity{Account: anaAccount(), session: sessionKey{device: 1}})
		wantRefusal(t, name, copied.refresh(), http.StatusBadRequest, "invalid_grant", "refresh_reuse")
		if s := fx.store.session(1); s.RevokedAt == nil || s.RevokedReason != session.ReasonRefreshReuse || s.Wipe {
			t.Errorf("%s: %+v", name, s)
		}
		if !stream.isClosed() {
			t.Errorf("%s: its stream stayed open", name)
		}
		if !slices.Equal(fx.counter.reuses, []string{"r4"}) || !slices.Contains(fx.counter.tokens, "refresh/reuse") {
			t.Errorf("%s: counted %v %v", name, fx.counter.reuses, fx.counter.tokens)
		}
		got := a.refresh()
		wantRefusal(t, name+", the app afterwards", got, http.StatusBadRequest, "invalid_grant", "session_revoked")
		if m := got.json(t); m["muu_reason"] != "refresh_reuse" || m["muu_wipe"] != false {
			t.Errorf("%s: %s", name, got.body)
		}
		wantDenied(t, name+", its access token", a.get(PathWellKnown), http.StatusUnauthorized, "sessionRevoked")
	}
}

// R4, mutation: looking at the proof first. However badly the request is made,
// the copy has betrayed itself (profile §6.4).
func TestSupersededRevokesBeforeProof(t *testing.T) {
	t.Parallel()
	for name, change := range map[string]func(copied *testApp) answer{
		"no proof": func(c *testApp) answer { return c.askToken(c.refreshForm(), "") },
		"another key": func(c *testApp) answer {
			c.key = oauthtest.NewKey(c.t)
			return c.askToken(c.refreshForm(), c.tokenProof())
		},
		"no nonce":       func(c *testApp) answer { c.tokenNonce = ""; return c.askToken(c.refreshForm(), c.tokenProof()) },
		"another client": func(c *testApp) answer { c.clientID = "mc1_AAAA"; return c.askToken(c.refreshForm(), c.tokenProof()) },
		"another resource": func(c *testApp) answer {
			f := c.refreshForm()
			f.Set("resource", "https://evil.test/")
			return c.askToken(f, c.tokenProof())
		},
	} {
		fx := newOAuthFixture(t, nil)
		a := fx.signedIn(t)
		copied := a.thief()
		a.refresh()
		a.get(PathWellKnown)
		wantRefusal(t, name, change(copied), http.StatusBadRequest, "invalid_grant", "refresh_reuse")
		if fx.store.session(1).RevokedAt == nil {
			t.Errorf("%s: the session goes on", name)
		}
	}
}

// R6, mutation: not counting. A thief who always refreshes just before the phone
// is never caught by R4; three answers in a row that needed repeating are.
func TestRepeatedRetriesRevoke(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	copied := a.thief()
	rotations := 0
	for ; rotations < 10; rotations++ {
		// He keeps quiet: his access token is never used.
		if got := copied.refresh(); got.status != http.StatusOK {
			break
		}
		if got := a.refresh(); got.status != http.StatusOK {
			t.Fatalf("rotation %d: the app gets %d %s", rotations, got.status, got.body)
		}
		// And it is worth nothing once the app has refreshed.
		wantDenied(t, "the thief's token", copied.get(PathWellKnown), http.StatusUnauthorized, "tokenInvalid")
		copied.tokens.Refresh = a.tokens.Refresh
		wantServed(t, "the app", a.get(PathWellKnown))
	}
	if rotations != maxStreak {
		t.Errorf("he lasted %d rotations, want %d", rotations, maxStreak)
	}
	if !slices.Equal(fx.counter.reuses, []string{"r6"}) || fx.store.session(1).RevokedReason != session.ReasonRefreshReuse {
		t.Errorf("counted %v, ended for %q", fx.counter.reuses, fx.store.session(1).RevokedReason)
	}

	// An answer that arrives in between starts the count again.
	fx = newOAuthFixture(t, nil)
	a = fx.signedIn(t)
	for i := range 12 {
		if i%3 != 2 {
			a.refreshUnanswered()
		}
		wantServed(t, "bad network, but not always", a.refresh())
	}
}

const maxStreak = 3

// R0, mutation: ending the session of a token that was not made with its key.
// The id of a session is in every token of it, and is no secret.
func TestForgedTokenCannotRevoke(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.refresh()
	a.get(PathWellKnown)
	forge := func(generation uint32) string {
		s, err := oauth.RefreshToken(make([]byte, 32), session.DeviceID(a.tokens.DeviceID), generation)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	unknown, _ := oauth.RefreshToken(make([]byte, 32), "dv_AAAAAAAAAAAAAAAAAAAAAA", 0)
	for name, token := range map[string]string{
		"an old generation": forge(0), "the present one": forge(1), "the next": forge(2),
		"another session": unknown, "an access token": a.tokens.Access, "nothing": "x",
	} {
		b := a.thief()
		b.tokens.Refresh = token
		wantRefusal(t, name, b.refresh(), http.StatusBadRequest, "invalid_grant", "token_invalid")
		if got := b.revoke(); token != a.tokens.Access && got.status != http.StatusOK {
			t.Errorf("%s, signing out: %d %s", name, got.status, got.body)
		}
	}
	wantServed(t, "the session", a.get(PathWellKnown))
	wantServed(t, "and its refresh", a.refresh())
}

// The rest of what can be wrong with a request leaves the token good.
func TestRefusedRefreshChangesNothing(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	before := fx.store.rotation(1)
	form := func(change url.Values) url.Values {
		f := a.refreshForm()
		for k, v := range change {
			f[k] = v
		}
		return f
	}
	other := fx.clientID(t, "com.example.other:/cb")
	for name, tc := range map[string]struct {
		form      url.Values
		proof     string
		code, muu string
	}{
		"no proof":                {form(nil), "", "invalid_dpop_proof", "dpop_invalid"},
		"another key":             {form(nil), oauthtest.NewKey(t).Proof(oauthtest.Claims("POST", oaIssuer+oauth.PathToken, a.tokenNonce, "", fx.clock.Now())), "invalid_dpop_proof", "dpop_key_mismatch"},
		"no client":               {form(url.Values{"client_id": nil}), a.tokenProof(), "invalid_request", "malformed"},
		"a client of another key": {form(url.Values{"client_id": {"mc1_AAAA"}}), a.tokenProof(), "invalid_client", "client_unknown"},
		"another registration":    {form(url.Values{"client_id": {other}}), a.tokenProof(), "invalid_grant", "token_invalid"},
		"another resource":        {form(url.Values{"resource": {oaIssuer}}), a.tokenProof(), "invalid_target", "resource_not_here"},
		"more scope":              {form(url.Values{"scope": {session.ScopeBrandAdmin}}), a.tokenProof(), "invalid_scope", "scope_not_granted"},
	} {
		wantRefusal(t, name, a.askToken(tc.form, tc.proof), http.StatusBadRequest, tc.code, tc.muu)
	}
	elsewhere := a.thief()
	elsewhere.issuer, elsewhere.tokenNonce = "https://webmail.example.test", ""
	wantRefusal(t, "another host", elsewhere.refresh(), http.StatusBadRequest, "invalid_grant", "token_invalid")
	acct := anaAccount()
	acct.Suspended = true
	fx.dir.put(acct)
	got := a.refresh()
	wantRefusal(t, "suspended", got, http.StatusBadRequest, "invalid_grant", "account_unavailable")
	if got.json(t)["muu_reason"] != "suspended" {
		t.Errorf("%s", got.body)
	}
	fx.dir.put(anaAccount())
	if fx.store.rotation(1) != before {
		t.Errorf("%+v became %+v", before, fx.store.rotation(1))
	}
	wantServed(t, "the app itself", a.refresh())
}

// AC 3: whatever breaks, the token the app has goes on being good.
func TestRefreshWhenSomethingBreaks(t *testing.T) {
	t.Parallel()
	down := errors.New("down")
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	unavailable := func(what string) {
		t.Helper()
		wantRefusal(t, what, a.refresh(), http.StatusServiceUnavailable, "temporarily_unavailable", "backend_unavailable")
	}
	fx.store.err = down
	unavailable("the store does not answer")
	fx.store.err = nil
	fx.srv.oauth.sealer = fakeSealer{down}
	unavailable("the master key is not there")
	fx.srv.oauth.sealer = fakeSealer{}
	fx.store.updateErr = down
	unavailable("it was written, and the commit's answer was lost")
	unavailable("again")
	fx.store.updateErr = nil
	wantServed(t, "the old access token", a.get(PathWellKnown))
	wantServed(t, "afterwards", a.refresh())
	wantServed(t, "and the new tokens", a.get(PathWellKnown))
	if fx.store.rotation(1).Generation != 1 {
		t.Errorf("%+v", fx.store.rotation(1))
	}
}

// §5.19-5, with S3's TestNewFullSessionIsUnderObservation.
func TestRefreshEndsTheObservation(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	fx.clock.Advance(10*time.Minute - time.Second)
	wantServed(t, "too soon", a.refresh())
	if fx.store.session(1).TrustedAt != nil {
		t.Error("a refresh before ten minutes ended the observation")
	}
	fx.clock.Advance(time.Second)
	wantServed(t, "at ten minutes", a.refresh())
	first := fx.store.session(1).TrustedAt
	if first == nil || !slices.Contains(effectiveScopes(fx.store.session(1)), session.ScopeDevices) {
		t.Fatal("the observation goes on")
	}
	fx.clock.Advance(time.Hour)
	a.refresh()
	if at := fx.store.session(1).TrustedAt; !at.Equal(*first) {
		t.Errorf("trusted since %s, and now since %s", first, at)
	}
	// A limited session has nothing to be trusted with.
	fx = newOAuthFixture(t, nil)
	fx.api.ev = authn.Evidence{Classification: authn.Classification{Kind: authn.AppPassword, AppPasswordID: 3, Sufficient: true}}
	a = fx.signedIn(t)
	fx.clock.Advance(time.Hour)
	if got := a.refresh(); got.json(t)["expires_in"] != 900.0 || fx.store.session(1).TrustedAt != nil {
		t.Errorf("%s", got.body)
	}
}

// S3's AC 9, now with the refresh it was about: a refresh every day does not take
// a limited session past its week.
func TestRefreshDoesNotExtendTheCeiling(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	fx.api.ev.RecentPassword = true
	a := fx.signedIn(t)
	for day := range 7 {
		if got := a.refresh(); got.status != http.StatusOK {
			t.Fatalf("day %d: %d %s", day, got.status, got.body)
		}
		fx.clock.Advance(24 * time.Hour)
	}
	got := a.refresh()
	wantRefusal(t, "after a week", got, http.StatusBadRequest, "invalid_grant", "session_expired")
	if got.json(t)["muu_reason"] != "max_lifetime" {
		t.Errorf("%s", got.body)
	}
}

// R5.
func TestRefreshOfASessionThatIsOver(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		change      func(*oauthFixture, *store.Session)
		muu, reason string
		wipe        bool
	}{
		"revoked": {func(fx *oauthFixture, s *store.Session) {
			at := fx.clock.Now()
			s.RevokedAt, s.RevokedReason, s.Wipe = &at, session.ReasonUserRevoked, true
		}, "session_revoked", "user_revoked", true},
		"of a deleted account": {func(fx *oauthFixture, s *store.Session) {
			at := fx.clock.Now()
			s.RevokedAt, s.RevokedReason, s.Wipe, s.AccountID = &at, session.ReasonAccountDeleted, true, 0
		}, "session_revoked", "account_deleted", true},
		"idle": {func(fx *oauthFixture, _ *store.Session) { fx.clock.Advance(90 * 24 * time.Hour) }, "session_expired", "idle_expired", false},
		"idle, and swept": {func(fx *oauthFixture, s *store.Session) {
			at := fx.clock.Now()
			s.RevokedAt, s.RevokedReason = &at, session.ReasonIdleExpired
		}, "session_expired", "idle_expired", false},
	} {
		fx := newOAuthFixture(t, nil)
		a := fx.signedIn(t)
		fx.store.change(1, func(s *store.Session) { tc.change(fx, s) })
		// The token alone does not say.
		wantRefusal(t, name+", without a proof", a.askToken(a.refreshForm(), ""), http.StatusBadRequest, "invalid_dpop_proof", "dpop_invalid")
		got := a.refresh()
		wantRefusal(t, name, got, http.StatusBadRequest, "invalid_grant", tc.muu)
		if m := got.json(t); m["muu_reason"] != tc.reason || m["muu_wipe"] != tc.wipe {
			t.Errorf("%s: %s", name, got.body)
		}
	}
}

// A registration outlives the master key it was sealed with: the app registers
// again, as the same app, and its session goes on (spec §5.3).
func TestSessionSurvivesANewClientID(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	rotated := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		c.OAuth.Store, c.OAuth.ClientKey = fx.store, []byte(strings.Repeat("k", 32))
	})
	a.http, a.tokenNonce, a.resourceNonce = onHandler(rotated.h), "", ""
	wantRefusal(t, "the old client id", a.refresh(), http.StatusBadRequest, "invalid_client", "client_unknown")
	a.register()
	wantServed(t, "registered again", a.refresh())
	wantServed(t, "and going on", a.get(PathWellKnown))
}

// Filling a session's allowance takes its key; the token alone does not.
func TestRefreshLimitIsOfTheKeyHolder(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	fx.srv.oauth.tokenRequests = newIPRateLimiter(1000, time.Minute, fx.clock.Now)
	a, other := fx.signedIn(t), fx.signedIn(t)
	stranger := a.thief()
	stranger.key = oauthtest.NewKey(t)
	for range refreshesPerMinute + 5 {
		wantRefusal(t, "a stranger", stranger.refresh(), http.StatusBadRequest, "invalid_dpop_proof", "dpop_key_mismatch")
	}
	for i := range refreshesPerMinute {
		if got := a.refresh(); got.status != http.StatusOK {
			t.Fatalf("refresh %d: %d %s", i, got.status, got.body)
		}
	}
	got := a.refresh()
	wantRefusal(t, "one too many", got, http.StatusTooManyRequests, "rate_limited", "rate_limited")
	if got.header.Get("Retry-After") == "" {
		t.Error("without a Retry-After")
	}
	wantServed(t, "another session", other.refresh())
	fx.clock.Advance(time.Minute)
	wantServed(t, "a minute later", a.refresh())
}

// revoke signs the app out.
func (a *testApp) revoke() answer {
	a.t.Helper()
	form := url.Values{"token": {a.tokens.Refresh}, "token_type_hint": {"refresh_token"}, "client_id": {a.clientID}} // secret-guard:allow
	return a.send(a.request(http.MethodPost, a.issuer+oauth.PathRevoke, "application/x-www-form-urlencoded", strings.NewReader(form.Encode())))
}

// AC 5, RFC 7009.
func TestSigningOut(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	if a.discover()["revocation_endpoint"] != oaIssuer+oauth.PathRevoke {
		t.Error("the metadata does not name the endpoint")
	}
	stream := fx.srv.streams.open(&Identity{Account: anaAccount(), session: sessionKey{device: 1}})
	copied := a.thief()
	for i := range 2 { // twice is as good as once
		if got := a.revoke(); got.status != http.StatusOK || len(got.body) != 0 || got.header.Get("Cache-Control") != "no-store" {
			t.Errorf("time %d: %d %s", i, got.status, got.body)
		}
	}
	if s := fx.store.session(1); s.RevokedReason != session.ReasonUserSignedOut || s.Wipe || !stream.isClosed() || len(fx.counter.reuses) != 0 {
		t.Errorf("%+v, stream closed: %t, %v", s, stream.isClosed(), fx.counter.reuses)
	}
	wantRefusal(t, "refreshing", copied.refresh(), http.StatusBadRequest, "invalid_grant", "session_revoked")

	// A replaced token ends the session too, for what it is.
	fx = newOAuthFixture(t, nil)
	a = fx.signedIn(t)
	copied = a.thief()
	a.refresh()
	a.get(PathWellKnown)
	if got := copied.revoke(); got.status != http.StatusOK || fx.store.session(1).RevokedReason != session.ReasonRefreshReuse ||
		!slices.Equal(fx.counter.reuses, []string{"r4"}) {
		t.Errorf("%d, ended for %q, %v", got.status, fx.store.session(1).RevokedReason, fx.counter.reuses)
	}
}

func TestSigningOutBadly(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	b := a.thief()
	b.tokens.Refresh = a.tokens.Access
	if got := b.revoke(); got.status != http.StatusBadRequest || got.json(t)["error"] != "unsupported_token_type" {
		t.Errorf("an access token: %d %s", got.status, got.body)
	}
	b = a.thief()
	b.clientID = fx.clientID(t, "com.example.other:/cb")
	if got := b.revoke(); got.status != http.StatusBadRequest || got.json(t)["error"] != "invalid_client" {
		t.Errorf("by another app: %d %s", got.status, got.body)
	}
	r := a.request(http.MethodPost, oaIssuer+oauth.PathRevoke, "application/x-www-form-urlencoded", strings.NewReader("a=b"))
	if got := a.send(r); got.status != http.StatusBadRequest {
		t.Errorf("without a token: %d", got.status)
	}
	fx.store.err = errors.New("down")
	if got := a.revoke(); got.status != http.StatusServiceUnavailable {
		t.Errorf("with the store down: %d", got.status) // RFC 7009 §2.2.1: it still exists, and the app may retry
	}
	fx.store.err = nil
	wantServed(t, "the session after all that", a.get(PathWellKnown))
	// The client id of before a rotation of the master key.
	a.clientID = "mc1_AAAA"
	if got := a.revoke(); got.status != http.StatusOK || fx.store.session(1).RevokedAt == nil {
		t.Errorf("with a client id that no longer opens: %d", got.status)
	}
}

// Audit of S3, s-2: what a phone's session leaves is good where the session is.
func TestShortTokensOfAPhoneStayOnItsHost(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		c.BrandingDir, c.OAuth.Hosts = "", []string{oaHost, "webmail.example.test"}
	})
	fx.srv.notifier, fx.srv.state = newFakeNotifier(), newFakeStates()
	a := fx.signedIn(t)
	var tokens mintResponse
	mustJSON(t, a.call(http.MethodPost, oaIssuer+PathToken, `{"scopes":["push"]}`).body, &tokens)
	for host, want := range map[string]int{oaHost: http.StatusOK, "webmail.example.test": http.StatusForbidden} {
		if got := fx.get(host, PathEventSource+tokenQuery(tokens.Tokens["push"].Token)+"&types=*&closeafter=state&ping=0").Code; got != want {
			t.Errorf("at %s: %d, want %d", host, got, want)
		}
	}
}

// A refresh can take a token back only while nobody has used it, so no request is
// ever served with one that was taken back: not even one that was looked up just
// before.
func TestTokenTakenBackWhileItIsBeingUsed(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	lost := a.thief()
	mustJSON(t, a.refreshUnanswered().body, &lost.tokens)
	lost.get("/nowhere") // a nonce
	racing := &racingStore{fakeOAuthStore: fx.store}
	racing.between = func() { racing.between = nil; wantServed(t, "repeating", a.refresh()) }
	fx.srv.oauth.store = racing
	lost.resourceNonce = fx.srv.oauth.resourceNonces.Current(fx.clock.Now())
	wantDenied(t, "the token taken back meanwhile", lost.get(PathWellKnown), http.StatusUnauthorized, "tokenInvalid")
	wantServed(t, "the app", a.get(PathWellKnown))
}

// racingStore lets something happen between looking a session up and confirming
// its token.
type racingStore struct {
	*fakeOAuthStore
	between func()
}

func (r *racingStore) ConfirmDevice(ctx context.Context, hash []byte, now, until, idle time.Time) (bool, error) {
	if r.between != nil {
		r.between()
	}
	return r.fakeOAuthStore.ConfirmDevice(ctx, hash, now, until, idle)
}
