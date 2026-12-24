package jmaphttp

import (
	"bytes"
	"cmp"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/oauth/oauthtest"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// The exchange, DPoP, and a device session on the resources
// (docs/specs/L2-device-sessions.md §11, S3).

// app is an app at the fixture's first host, not signed in yet.
func (fx *oauthFixture) app(t *testing.T) *testApp {
	t.Helper()
	return newTestApp(t, onHandler(fx.h), oaIssuer, fx.clock.Now)
}

func (fx *oauthFixture) signedIn(t *testing.T) *testApp {
	t.Helper()
	a := fx.app(t)
	a.signIn(oaAna, oaRight)
	return a
}

// withCode is an app about to exchange its code.
func (fx *oauthFixture) withCode(t *testing.T) *testApp {
	t.Helper()
	a := fx.app(t)
	a.register()
	a.comesBack(a.signInOnThePage(oaAna, oaRight))
	return a
}

func wantRefusal(t *testing.T, what string, got answer, status int, code, muu string) {
	t.Helper()
	m := got.json(t)
	have, _ := m["muu_code"].(string)
	if got.status != status || m["error"] != code || have != muu {
		t.Errorf("%s: %d %s, want %d %s %s", what, got.status, got.body, status, code, muu)
	}
	if got.header.Get("DPoP-Nonce") == "" || got.header.Get("Cache-Control") != "no-store" {
		t.Errorf("%s: headers %v", what, got.header)
	}
}

func wantDenied(t *testing.T, what string, got answer, status int, code string) {
	t.Helper()
	if m := got.json(t); got.status != status || m["code"] != code {
		t.Errorf("%s: %d %s, want %d %s", what, got.status, got.body, status, code)
	}
	if got.header.Get("DPoP-Nonce") == "" {
		t.Errorf("%s: no nonce for the next request", what)
	}
	if challenge := got.header.Values("WWW-Authenticate"); status == http.StatusUnauthorized &&
		(len(challenge) != 1 || !strings.HasPrefix(challenge[0], "DPoP error=") || !strings.Contains(challenge[0], `algs="ES256"`)) {
		t.Errorf("%s: challenged with %q", what, challenge)
	}
}

// What an app gets for its code.
func TestExchangeGivesASession(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.withCode(t)
	first := a.askToken(a.exchangeForm(), a.tokenProof())
	wantRefusal(t, "without a nonce", first, http.StatusBadRequest, "use_dpop_nonce", "")
	got := a.exchange()
	if got.status != http.StatusOK || got.header.Get("Cache-Control") != "no-store" || got.header.Get("Pragma") != "no-cache" ||
		got.header.Get("DPoP-Nonce") == "" || !strings.HasPrefix(got.header.Get("Content-Type"), "application/json") {
		t.Fatalf("%d %v %s", got.status, got.header, got.body)
	}
	tok := a.tokens
	if tok.Type != "DPoP" || !strings.HasPrefix(tok.Access, "mat1_") || tok.ExpiresIn != 3600 || !strings.HasPrefix(tok.Refresh, "mrt1_") ||
		tok.Scope != strings.Join(oauth.Scopes, " ") || !strings.HasPrefix(tok.DeviceID, "dv_") || tok.Login != oaAna || tok.Limited ||
		tok.JMAP != oaIssuer+PathWellKnown {
		t.Errorf("%+v", tok)
	}
	sess := fx.store.session(1)
	if sess.Host != oaHost || sess.DPoPJKT != a.key.Thumbprint() || !bytes.Equal(sess.TokenHash, oauth.AccessTokenHash(tok.Access)) ||
		!sess.AbsoluteExpiresAt.IsZero() || !sess.IdleExpiresAt.Equal(fx.clock.Now().Add(24*time.Hour)) || sess.TrustedAt != nil {
		t.Errorf("%+v", sess)
	}
	if want := []string{"code/ok"}; !slices.Equal(fx.counter.tokens, want) {
		t.Errorf("counted %v, want %v", fx.counter.tokens, want)
	}
	if want := []string{"token/nonce", "token/ok"}; !slices.Equal(fx.counter.proofs, want) {
		t.Errorf("counted %v, want %v", fx.counter.proofs, want)
	}

	// And it opens the mailbox, with no account named before the session object.
	obj := a.get(PathWellKnown)
	if obj.status != http.StatusOK || obj.json(t)["username"] != oaAna {
		t.Errorf("%d %s", obj.status, obj.body)
	}
	if w := a.call(http.MethodPost, oaIssuer+PathAPI,
		`{"using":["urn:ietf:params:jmap:core"],"methodCalls":[["Core/echo",{"hi":1},"c"]]}`); w.status != http.StatusOK || !strings.Contains(string(w.body), "Core/echo") {
		t.Errorf("%d %s", w.status, w.body)
	}
	if s := fx.store.session(1); s.LastSeenAt == nil || !s.IdleExpiresAt.Equal(fx.clock.Now().Add(90*24*time.Hour)) {
		t.Error("its use is not recorded")
	}
}

// AC 1 and 3: every wrong token request is a 400, and leaves the code good.
func TestTokenRequestsAreRefused(t *testing.T) {
	t.Parallel()
	const (
		bad  = http.StatusBadRequest
		form = "application/x-www-form-urlencoded"
	)
	fx := newOAuthFixture(t, nil)
	a := fx.withCode(t)
	a.exchangeNonce()
	thief := oauthtest.NewKey(t)
	claims := func(change map[string]any) map[string]any {
		return oauthtest.With(oauthtest.Claims(http.MethodPost, oaIssuer+oauth.PathToken, a.tokenNonce, "", fx.clock.Now()), change)
	}
	for name, tc := range map[string]struct {
		change url.Values
		proof  func() string
		code   string
		muu    string
	}{
		"a password":           {url.Values{"grant_type": {"implicit"}}, a.tokenProof, "unsupported_grant_type", ""}, // secret-guard:allow
		"a refresh of nothing": {url.Values{"grant_type": {"refresh_token"}}, a.tokenProof, "invalid_request", "malformed"},
		"no verifier":          {url.Values{"code_verifier": {""}}, a.tokenProof, "invalid_request", "malformed"},
		"code twice":           {url.Values{"code": {a.code, a.code}}, a.tokenProof, "invalid_request", "malformed"},
		"an unknown client":    {url.Values{"client_id": {"mc1_AAAA"}}, a.tokenProof, "invalid_client", "client_unknown"},
		"another resource":     {url.Values{"resource": {oaIssuer}}, a.tokenProof, "invalid_target", "resource_not_here"},
		"another code":         {url.Values{"code": {rand.Text()}}, a.tokenProof, "invalid_grant", "code_invalid"},
		"another verifier":     {url.Values{"code_verifier": {rand.Text() + rand.Text()}}, a.tokenProof, "invalid_grant", "code_invalid"},
		"another redirect":     {url.Values{"redirect_uri": {oaRedirect + "/"}}, a.tokenProof, "invalid_grant", "code_invalid"},
		"another registration": {url.Values{"client_id": {fx.clientID(t, "com.example.other:/cb")}}, a.tokenProof, "invalid_grant", "code_invalid"},
		"no proof":             {nil, func() string { return "" }, "invalid_dpop_proof", "dpop_invalid"},
		"a proof for a resource": {nil, func() string { return a.key.Proof(claims(map[string]any{"htu": oaIssuer + PathAPI})) },
			"invalid_dpop_proof", "dpop_invalid"},
		"a resource's nonce": {nil, func() string {
			return a.key.Proof(claims(map[string]any{"nonce": fx.srv.oauth.resourceNonces.Current(fx.clock.Now())}))
		}, "use_dpop_nonce", ""},
		"another key": {nil, func() string { return thief.Proof(claims(nil)) }, "invalid_dpop_proof", "dpop_key_mismatch"},
		"a wrong clock": {nil, func() string {
			return a.key.Proof(claims(map[string]any{"iat": fx.clock.Now().Add(-time.Hour).Unix()}))
		},
			"invalid_dpop_proof", "clock_skew"},
	} {
		f := a.exchangeForm()
		maps.Copy(f, tc.change)
		wantRefusal(t, name, a.askToken(f, tc.proof()), bad, tc.code, tc.muu)
	}
	// Two headers, and bodies that are not a form.
	r := a.request(http.MethodPost, oaIssuer+oauth.PathToken, form, strings.NewReader(a.exchangeForm().Encode()))
	r.Header["Dpop"] = []string{a.tokenProof(), a.tokenProof()}
	wantRefusal(t, "two proofs", a.send(r), bad, "invalid_dpop_proof", "dpop_invalid")
	r = a.request(http.MethodPost, oaIssuer+oauth.PathToken, "application/json", strings.NewReader(`{}`))
	wantRefusal(t, "JSON", a.send(r), bad, "invalid_request", "malformed")
	r = a.request(http.MethodPost, oaIssuer+oauth.PathToken+"?"+a.exchangeForm().Encode(), form, nil)
	r.Header.Set("DPoP", a.tokenProof())
	wantRefusal(t, "parameters in the URL", a.send(r), bad, "invalid_request", "malformed")
	r = a.request(http.MethodPost, oaIssuer+oauth.PathToken, form, strings.NewReader("a="+strings.Repeat("a", maxTokenBody)))
	wantRefusal(t, "a long body", a.send(r), bad, "invalid_request", "malformed")

	// At another door, even one that would admit the mailbox.
	other := *a
	other.issuer = "https://webmail.example.test"
	other.tokenNonce = ""
	wantRefusal(t, "another host", other.exchange(), bad, "invalid_grant", "code_invalid")

	if len(fx.store.sessions) != 0 {
		t.Fatalf("%d sessions were made", len(fx.store.sessions))
	}
	if got := a.exchange(); got.status != http.StatusOK {
		t.Errorf("after all that the app itself gets %d %s", got.status, got.body)
	}
}

// exchangeNonce gets the first nonce, as a request without one does.
func (a *testApp) exchangeNonce() {
	a.t.Helper()
	a.askToken(url.Values{}, "")
	if a.tokenNonce == "" {
		a.t.Fatal("no nonce")
	}
}

// AC 4. RFC 6749 §4.1.2: the same code twice, by whoever has everything, ends
// what the first gave.
func TestCodeReplayWithProofEndsTheSession(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	if got := a.get(PathWellKnown); got.status != http.StatusOK {
		t.Fatal(got.status)
	}
	minted := a.call(http.MethodPost, oaIssuer+PathToken, `{"scopes":["blob"]}`)
	var tokens mintResponse
	mustJSON(t, minted.body, &tokens)
	blob := tokens.Tokens["blob"].Token
	stream := fx.srv.streams.open(&Identity{Account: anaAccount(), session: sessionKey{device: 1}})

	wantRefusal(t, "again", a.exchange(), http.StatusBadRequest, "invalid_grant", "code_invalid")
	if s := fx.store.session(1); s.RevokedAt == nil || s.RevokedReason != session.ReasonCodeReuse || s.Wipe {
		t.Errorf("%+v", s)
	}
	got := a.get(PathWellKnown)
	wantDenied(t, "the session", got, http.StatusUnauthorized, "sessionRevoked")
	if m := got.json(t); m["reason"] != "code_reuse" || m["wipe"] != false {
		t.Errorf("%s", got.body)
	}
	if !stream.isClosed() {
		t.Error("its stream stayed open")
	}
	if _, err := fx.srv.tokens.Verify(blob, ScopeBlob); err == nil {
		t.Error("the token it minted still works")
	}
	if !slices.Contains(fx.counter.tokens, "code/reuse") {
		t.Errorf("counted %v", fx.counter.tokens)
	}
}

// AC 4, spec A-S23: whoever only got hold of the code can neither use it nor
// harm the one who did.
func TestCodeReplayWithoutProofIsInert(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	thief := *a
	thief.key = oauthtest.NewKey(t)
	wantRefusal(t, "another key", thief.exchange(), http.StatusBadRequest, "invalid_grant", "code_invalid")
	thief.key, thief.verifier = a.key, rand.Text()+rand.Text()
	wantRefusal(t, "another verifier", thief.exchange(), http.StatusBadRequest, "invalid_grant", "code_invalid")
	if got := a.get(PathWellKnown); got.status != http.StatusOK {
		t.Errorf("the session: %d %s", got.status, got.body)
	}
}

// Somebody repeating the app's own request, byte for byte, ends nothing either.
func TestReplayedExchangeIsInert(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.withCode(t)
	a.exchangeNonce()
	proof := a.tokenProof()
	first := a.askToken(a.exchangeForm(), proof)
	mustJSON(t, first.body, &a.tokens)
	wantRefusal(t, "repeated", a.askToken(a.exchangeForm(), proof), http.StatusBadRequest, "invalid_dpop_proof", "dpop_invalid")
	if got := a.get(PathWellKnown); got.status != http.StatusOK {
		t.Errorf("the session: %d %s", got.status, got.body)
	}
}

func TestCodeExpires(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.withCode(t)
	fx.clock.Advance(oauth.CodeTTL)
	wantRefusal(t, "ten minutes later", a.exchange(), http.StatusBadRequest, "invalid_grant", "code_invalid")
}

// The account is looked at again: ten minutes are enough for it to change.
func TestExchangeChecksTheAccountAgain(t *testing.T) {
	t.Parallel()
	now := time.Now()
	for reason, change := range map[string]func(*oauthFixture, *store.Account){
		"suspended":          func(_ *oauthFixture, a *store.Account) { a.Suspended = true },
		"disabled":           func(_ *oauthFixture, a *store.Account) { a.State = store.AccountDisabled },
		"deleting":           func(_ *oauthFixture, a *store.Account) { a.DeletingSince = &now },
		"credential_revoked": func(_ *oauthFixture, a *store.Account) { a.CredentialState = store.CredentialRevoked },
		"not_provisioned":    func(fx *oauthFixture, _ *store.Account) { fx.dir.accounts = nil },
		"too_many_devices":   func(fx *oauthFixture, _ *store.Account) { fx.store.devices = DefaultDevicesPerAccount },
		"wrong_host": func(fx *oauthFixture, _ *store.Account) {
			writeBrandFile(t, fx.brand, oaHost, branding.File{Name: "Aurora", Domains: []string{"example.org"}})
			writeBrandFile(t, fx.brand, "other.example.test", branding.File{Name: "Other", Domains: []string{"example.test"}})
			fx.srv.branding.invalidate(oaHost)
		},
	} {
		t.Run(reason, func(t *testing.T) {
			fx := newOAuthFixture(t, nil)
			a := fx.withCode(t)
			acct := anaAccount()
			change(fx, &acct)
			if reason != "not_provisioned" {
				fx.dir.put(acct)
			}
			got := a.exchange()
			wantRefusal(t, reason, got, http.StatusBadRequest, "invalid_grant", "account_unavailable")
			if m := got.json(t); m["muu_reason"] != reason {
				t.Errorf("%s", got.body)
			}
			if len(fx.store.sessions) != 0 {
				t.Error("a session was made")
			}
		})
	}
}

// AC 7: a session tied to an app password.
func TestTiedSession(t *testing.T) {
	t.Parallel()
	tied := authn.Evidence{Classification: authn.Classification{Kind: authn.AppPassword, AppPasswordID: 3, Sufficient: true}}
	fx := newOAuthFixture(t, nil)
	fx.api.ev = tied
	a := fx.signedIn(t)
	if !a.tokens.Limited || a.tokens.ExpiresIn != 900 || strings.Contains(a.tokens.Scope, session.ScopeDevices) ||
		!strings.Contains(a.tokens.Scope, session.ScopeMail) || !fx.store.session(1).AbsoluteExpiresAt.IsZero() {
		t.Errorf("%+v", a.tokens)
	}
	if !slices.Equal(fx.api.asked, []int64{3}) {
		t.Errorf("asked again about %v", fx.api.asked)
	}
	for name, tc := range map[string]struct {
		holds     bool
		err       error
		status    int
		code, muu string
	}{
		"deleted meanwhile": {false, nil, http.StatusBadRequest, "invalid_grant", "code_invalid"},
		"Mailcow is down":   {false, errors.New("down"), http.StatusServiceUnavailable, "temporarily_unavailable", "verification_unavailable"},
	} {
		fx := newOAuthFixture(t, nil)
		fx.api.ev = tied
		a := fx.withCode(t)
		fx.api.gone, fx.api.holdsErr = !tc.holds, tc.err
		wantRefusal(t, name, a.exchange(), tc.status, tc.code, tc.muu)
		if len(fx.store.sessions) != 0 {
			t.Errorf("%s: a session was made", name)
		}
		fx.api.gone, fx.api.holdsErr = false, nil
		if got := a.exchange(); got.status != http.StatusOK {
			t.Errorf("%s: the same code afterwards: %d %s", name, got.status, got.body)
		}
	}
}

// AC 9. What could not be told apart gets seven days, and nothing a refresh
// writes gives it more.
func TestLimitedSessionHasHardCeiling(t *testing.T) {
	t.Parallel()
	for name, limited := range map[string]bool{"allowed by the operator": true, "a password changed lately, refused otherwise": false} {
		fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.LimitUnverified = limited })
		fx.api.ev = authn.Evidence{}
		if !limited {
			fx.api.ev = authn.Evidence{Classification: authn.Classification{Kind: authn.MailboxPassword}, RecentPassword: true}
		}
		start := fx.clock.Now()
		a := fx.signedIn(t)
		if !a.tokens.Limited || a.tokens.ExpiresIn != 900 || strings.Contains(a.tokens.Scope, session.ScopeDevices) {
			t.Errorf("%s: %+v", name, a.tokens)
		}
		// As a refresh on the last day would leave it.
		fx.store.change(1, func(s *store.Session) {
			s.ExpiresAt, s.IdleExpiresAt = start.Add(8*24*time.Hour), start.Add(90*24*time.Hour)
		})
		fx.clock.Advance(7*24*time.Hour - time.Second)
		if got := a.get(PathWellKnown); got.status != http.StatusOK {
			t.Errorf("%s, within the week: %d %s", name, got.status, got.body)
		}
		fx.clock.Advance(time.Second)
		got := a.get(PathWellKnown)
		wantDenied(t, name+", after a week", got, http.StatusUnauthorized, "sessionRevoked")
		if m := got.json(t); m["reason"] != "max_lifetime" {
			t.Errorf("%s: %s", name, got.body)
		}
	}
}

func TestAccessTTLIsTheOperators(t *testing.T) {
	t.Parallel()
	for ttl, want := range map[time.Duration][2]int{10 * time.Minute: {600, 600}, 2 * time.Hour: {7200, 900}} {
		for i, kind := range []authn.Kind{authn.MailboxPassword, authn.AppPassword} {
			fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.AccessTTL = ttl })
			fx.api.ev = authn.Evidence{Classification: authn.Classification{Kind: kind, AppPasswordID: 3, Sufficient: true}}
			if a := fx.signedIn(t); a.tokens.ExpiresIn != want[i] {
				t.Errorf("with %s: %d, want %d", ttl, a.tokens.ExpiresIn, want[i])
			}
		}
	}
}

// AC 8. The first refresh ends the observation (slice S4); until then the scope
// that was granted cannot be used.
func TestNewFullSessionIsUnderObservation(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	served := func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusNoContent) }
	mux := http.NewServeMux()
	mux.Handle("GET /devices", fx.srv.mailboxRoute(route{pattern: "/devices", handler: served, scope: session.ScopeDevices}))
	mux.Handle("/", fx.h)
	fx.h = mux
	a := fx.signedIn(t)
	if !strings.Contains(a.tokens.Scope, session.ScopeDevices) {
		t.Fatalf("not granted at all: %s", a.tokens.Scope)
	}
	got := a.get("/devices")
	if m := got.json(t); got.status != http.StatusForbidden || m["code"] != "insufficientScope" ||
		got.header.Get("WWW-Authenticate") != `DPoP error="insufficient_scope"` {
		t.Errorf("%d %v %s", got.status, got.header, got.body)
	}
	fx.clock.Advance(30 * time.Minute) // time alone does not end it
	if got := a.get("/devices"); got.status != http.StatusForbidden {
		t.Errorf("half an hour later: %d", got.status)
	}
	fx.store.change(1, func(s *store.Session) { at := fx.clock.Now(); s.TrustedAt = &at })
	if got := a.get("/devices"); got.status != http.StatusNoContent {
		t.Errorf("trusted: %d %s", got.status, got.body)
	}
}

// AC 1, on a resource.
func TestResourceRequestsAreRefused(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.get(PathWellKnown) // a nonce
	unauthorized := http.StatusUnauthorized
	target := oaIssuer + PathAPI
	claims := func(change map[string]any) map[string]any {
		return oauthtest.With(oauthtest.Claims(http.MethodPost, target, a.resourceNonce, a.tokens.Access, fx.clock.Now()), change)
	}
	proof := func(change map[string]any) []string { return []string{a.key.Proof(claims(change))} }
	thief := oauthtest.NewKey(t)
	unknown, _, _ := oauth.NewAccessToken()
	for name, tc := range map[string]struct {
		token string
		proof []string
		code  string
		err   string
	}{
		"no proof":               {"", nil, "dpopInvalid", "invalid_dpop_proof"},
		"two proofs":             {"", append(proof(nil), proof(nil)...), "dpopInvalid", "invalid_dpop_proof"},
		"no nonce":               {"", proof(map[string]any{"nonce": nil}), "dpopNonce", "use_dpop_nonce"},
		"the token's nonce":      {"", proof(map[string]any{"nonce": a.tokenNonce}), "dpopNonce", "use_dpop_nonce"},
		"another method":         {"", proof(map[string]any{"htm": "GET"}), "dpopInvalid", "invalid_dpop_proof"},
		"another path":           {"", proof(map[string]any{"htu": oaIssuer + PathWellKnown}), "dpopInvalid", "invalid_dpop_proof"},
		"a wrong clock":          {"", proof(map[string]any{"iat": 1}), "clockSkew", "invalid_dpop_proof"},
		"no ath":                 {"", proof(map[string]any{"ath": nil}), "dpopInvalid", "invalid_dpop_proof"},
		"another key":            {"", []string{thief.Proof(claims(nil))}, "tokenInvalid", "invalid_token"},
		"a token nobody gave":    {unknown, proof(nil), "tokenInvalid", "invalid_token"},
		"something else":         {"hello", proof(nil), "tokenInvalid", "invalid_token"},
		"the refresh token":      {a.tokens.Refresh, proof(nil), "tokenInvalid", "invalid_token"}, // secret-guard:allow
		"a portal's kind of one": {"mds1_" + strings.TrimPrefix(a.tokens.Access, "mat1_"), proof(nil), "tokenInvalid", "invalid_token"},
	} {
		r := a.request(http.MethodPost, target, "application/json", strings.NewReader(`{}`))
		r.Header.Set("Authorization", "DPoP "+cmp.Or(tc.token, a.tokens.Access))
		r.Header["Dpop"] = tc.proof
		got := a.send(r)
		wantDenied(t, name, got, unauthorized, tc.code)
		if !strings.Contains(got.header.Get("WWW-Authenticate"), `error="`+tc.err+`"`) {
			t.Errorf("%s: %s", name, got.header.Get("WWW-Authenticate"))
		}
	}
	// Two credentials at once (RFC 9449 §7.2).
	r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
	a.prove(r)
	r.Header.Add("Authorization", "Bearer "+a.tokens.Access)
	if got := a.send(r); got.status != http.StatusBadRequest {
		t.Errorf("two credentials: %d", got.status)
	}
	if got := a.get(PathWellKnown); got.status != http.StatusOK {
		t.Errorf("and the app itself: %d %s", got.status, got.body)
	}
}

// Mutation: skipping the jti.
func TestProofReplayRefused(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.get(PathWellKnown)
	r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
	a.prove(r)
	if got := a.send(r.Clone(context.Background())); got.status != http.StatusOK {
		t.Fatalf("%d %s", got.status, got.body)
	}
	wantDenied(t, "again", a.send(r.Clone(context.Background())), http.StatusUnauthorized, "dpopInvalid")
	fx.clock.Advance(4 * time.Minute)
	wantDenied(t, "four minutes later", a.send(r.Clone(context.Background())), http.StatusUnauthorized, "dpopInvalid")
	if fx.counter.proofs[len(fx.counter.proofs)-1] != "resource/replay" {
		t.Errorf("counted %v", fx.counter.proofs)
	}
}

// AC 10: a restarted muud accepts no proof made for the one before, and the app
// goes on by itself.
func TestRestartInvalidatesProofs(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.get(PathWellKnown)
	r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
	a.prove(r)

	again := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.Store = fx.store })
	a.http = onHandler(again.h)
	wantDenied(t, "a proof from before", a.send(r), http.StatusUnauthorized, "dpopNonce")
	if got := a.get(PathWellKnown); got.status != http.StatusOK {
		t.Errorf("the session after a restart: %d %s", got.status, got.body)
	}
}

// Mutation: taking the scheme from X-Forwarded-Proto. Whoever can set that
// header must not be able to make a proof for http good.
func TestHTUSchemeNeverFromHeader(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.get(PathWellKnown)
	for _, proto := range []string{"", "http", "https"} {
		for scheme, want := range map[string]int{"https": http.StatusOK, "http": http.StatusUnauthorized} {
			r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
			r.Header.Set("Authorization", "DPoP "+a.tokens.Access)
			r.Header.Set("DPoP", a.key.Proof(oauthtest.Claims(http.MethodGet, scheme+"://"+oaHost+PathWellKnown,
				a.resourceNonce, a.tokens.Access, fx.clock.Now())))
			if proto != "" {
				r.Header.Set("X-Forwarded-Proto", proto)
			}
			if got := a.send(r); got.status != want {
				t.Errorf("a proof for %s with X-Forwarded-Proto %q: %d, want %d", scheme, proto, got.status, want)
			}
		}
	}
	b := fx.withCode(t)
	b.exchangeNonce()
	proof := b.key.Proof(oauthtest.Claims(http.MethodPost, "http://"+oaHost+oauth.PathToken, b.tokenNonce, "", fx.clock.Now()))
	r := b.request(http.MethodPost, oaIssuer+oauth.PathToken, "application/x-www-form-urlencoded", strings.NewReader(b.exchangeForm().Encode()))
	r.Header.Set("DPoP", proof)
	r.Header.Set("X-Forwarded-Proto", "http")
	wantRefusal(t, "the token endpoint", b.send(r), http.StatusBadRequest, "invalid_dpop_proof", "dpop_invalid")
}

// AC 6. Another host of the same server is another server.
func TestSessionBoundToHost(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		c.BrandingDir = ""
		c.OAuth.Hosts = []string{oaHost, "webmail.example.test"}
	})
	a := fx.signedIn(t)
	if got := a.get(PathWellKnown); got.status != http.StatusOK {
		t.Fatalf("%d %s", got.status, got.body)
	}
	other := *a
	other.issuer = "https://webmail.example.test"
	wantDenied(t, "another issuer", other.get(PathWellKnown), http.StatusUnauthorized, "tokenInvalid")

	// Where there is no issuer there is no DPoP scheme either.
	other.issuer = "https://nowhere.example.test"
	got := other.get(PathWellKnown)
	if ch := got.header.Get("WWW-Authenticate"); got.status != http.StatusUnauthorized || !strings.HasPrefix(ch, "Basic ") || got.header.Get("DPoP-Nonce") != "" {
		t.Errorf("a host that is no issuer: %d %q", got.status, ch)
	}
}

// Mutation: building apiUrl from the configured URL. The door the app came
// through is the only one its session opens.
func TestSessionURLsUseSessionHost(t *testing.T) {
	t.Parallel()
	const configured = "https://configured.example.test"
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		c.BaseURL, c.BrandingDir, c.OAuth.Hosts = configured, "", []string{oaHost}
	})
	a := fx.signedIn(t)
	r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
	a.get(PathWellKnown)
	a.prove(r)
	r.Header.Set("X-Forwarded-Proto", "http")
	got := a.send(r)
	if got.status != http.StatusOK {
		t.Fatalf("%d %s", got.status, got.body)
	}
	obj := got.json(t)
	for _, name := range []string{"apiUrl", "downloadUrl", "uploadUrl", "eventSourceUrl"} {
		if u, _ := obj[name].(string); !strings.HasPrefix(u, oaIssuer+"/jmap/") {
			t.Errorf("%s = %q", name, u)
		}
	}
	// The state the API answers with is of the same object.
	api := a.call(http.MethodPost, oaIssuer+PathAPI, `{"using":["urn:ietf:params:jmap:core"],"methodCalls":[["Core/echo",{},"c"]]}`)
	if s := api.json(t)["sessionState"]; s != obj["state"] {
		t.Errorf("sessionState %v, and the session is %v", s, obj["state"])
	}
	// The webmail goes on as it was.
	w := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
	w.Host = oaHost
	w.SetBasicAuth(oaAna, oaRight)
	if rec := fx.do(w); !strings.Contains(rec.Body.String(), configured+PathAPI) {
		t.Errorf("%d %s", rec.Code, rec.Body)
	}
}

// Mutation: dropping ath. A proof goes with one token.
func TestProofBoundToAccessToken(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.get(PathWellKnown)
	other, _, _ := oauth.NewAccessToken()
	r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
	r.Header.Set("Authorization", "DPoP "+a.tokens.Access)
	r.Header.Set("DPoP", a.key.Proof(oauthtest.Claims(http.MethodGet, oaIssuer+PathWellKnown, a.resourceNonce, other, fx.clock.Now())))
	wantDenied(t, "a proof made for another token", a.send(r), http.StatusUnauthorized, "dpopInvalid")
}

// AC 5: each scheme resolves its own kind, even if a lookup gave it another.
func TestSchemeSelectsKind(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	// RFC 9449 §7.2: a bound token is not a bearer token.
	r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
	r.Header.Set("Authorization", "Bearer "+a.tokens.Access)
	got := a.send(r)
	if m := got.json(t); got.status != http.StatusUnauthorized || m["code"] != "tokenInvalid" {
		t.Errorf("as a bearer token: %d %s", got.status, got.body)
	}
	fx.store.change(1, func(s *store.Session) { s.Kind = session.KindDelegated })
	wantDenied(t, "a row of another kind", a.get(PathWellKnown), http.StatusUnauthorized, "tokenInvalid")
}

// AC 5 of S1 and §5.13: what a revocation says, and to whom.
func TestDeviceIsToldWhyItsSessionEnded(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		change       func(*oauthFixture, *store.Session)
		code, reason string
		wipe         bool
	}{
		"revoked": {func(fx *oauthFixture, s *store.Session) {
			at := fx.clock.Now()
			s.RevokedAt, s.RevokedReason, s.Wipe = &at, session.ReasonUserRevoked, true
		}, "sessionRevoked", "user_revoked", true},
		"of a deleted account": {func(fx *oauthFixture, s *store.Session) {
			at := fx.clock.Now()
			s.RevokedAt, s.RevokedReason, s.Wipe, s.AccountID = &at, session.ReasonAccountDeleted, true, 0
		}, "sessionRevoked", "account_deleted", true},
		"without a reason": {func(fx *oauthFixture, s *store.Session) { at := fx.clock.Now(); s.RevokedAt = &at }, "sessionRevoked", "unknown", false},
		"idle":             {func(fx *oauthFixture, s *store.Session) { s.IdleExpiresAt = fx.clock.Now() }, "sessionRevoked", "idle_expired", false},
		"an old token":     {func(fx *oauthFixture, s *store.Session) { s.ExpiresAt = fx.clock.Now() }, "tokenExpired", "", false},
	} {
		fx := newOAuthFixture(t, nil)
		a := fx.signedIn(t)
		fx.store.change(1, func(s *store.Session) { tc.change(fx, s) })
		// Only the phone is told. Whoever has nothing but the token learns nothing.
		r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
		r.Header.Set("Authorization", "DPoP "+a.tokens.Access)
		wantDenied(t, name+", without a proof", a.send(r), http.StatusUnauthorized, "dpopInvalid")
		thief := *a
		thief.key = oauthtest.NewKey(t)
		wantDenied(t, name+", by another key", thief.get(PathWellKnown), http.StatusUnauthorized, "tokenInvalid")
		got := a.get(PathWellKnown)
		wantDenied(t, name, got, http.StatusUnauthorized, tc.code)
		m := got.json(t)
		if reason, _ := m["reason"].(string); reason != tc.reason {
			t.Errorf("%s: %s", name, got.body)
		}
		if wipe, ok := m["wipe"]; ok != (tc.code == "sessionRevoked") || ok && wipe != tc.wipe {
			t.Errorf("%s: %s", name, got.body)
		}
		// The challenge of the session resource says the rest in the same breath.
		if ch := got.header.Get("WWW-Authenticate"); !strings.Contains(ch, "resource_metadata=") {
			t.Errorf("%s: %s", name, ch)
		}
	}
}

// An access token runs out in an hour; the session, after 90 days without a
// refresh.
func TestAnExpiredTokenIsNotTheEndOfTheSession(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	fx.clock.Advance(time.Hour)
	wantDenied(t, "after an hour", a.get(PathWellKnown), http.StatusUnauthorized, "tokenExpired")
	fx.clock.Advance(90*24*time.Hour - time.Hour)
	got := a.get(PathWellKnown)
	wantDenied(t, "after 90 days", got, http.StatusUnauthorized, "sessionRevoked")
	if got.json(t)["reason"] != "idle_expired" {
		t.Errorf("%s", got.body)
	}
}

// The account's own state reaches a phone with a code for its screen.
func TestDeviceOfAnAccountNotServed(t *testing.T) {
	t.Parallel()
	for code, change := range map[string]func(*store.Account){
		"suspended": func(a *store.Account) { a.Suspended = true },
		"disabled":  func(a *store.Account) { a.State = store.AccountDisabled },
	} {
		fx := newOAuthFixture(t, nil)
		a := fx.signedIn(t)
		acct := anaAccount()
		change(&acct)
		fx.dir.put(acct)
		wantDenied(t, code, a.get(PathWellKnown), http.StatusForbidden, code)
	}
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	fx.dir.accounts = nil
	wantDenied(t, "gone", a.get(PathWellKnown), http.StatusForbidden, "notProvisioned")
}

// What fills up stops only whoever filled it.
func TestLimitsReachNobodyElse(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	junk := *a
	for range unknownTokensPerMinute {
		junk.tokens.Access, _, _ = oauth.NewAccessToken()
		junk.get(PathWellKnown)
	}
	junk.tokens.Access, _, _ = oauth.NewAccessToken()
	got := junk.get(PathWellKnown)
	wantDenied(t, "too much junk", got, http.StatusTooManyRequests, "rateLimited")
	if got.header.Get("Retry-After") == "" {
		t.Error("without a Retry-After")
	}
	// The app behind the same address, and even its own old token.
	if got := a.get(PathWellKnown); got.status != http.StatusOK {
		t.Errorf("an app at the same address: %d %s", got.status, got.body)
	}

	// Requests to the token endpoint, for each address.
	b := fx.withCode(t)
	limited := 0
	for range tokenRequestsPerMinute + 1 {
		if got := b.askToken(url.Values{}, ""); got.status == http.StatusTooManyRequests {
			limited++
			wantRefusal(t, "too many", got, http.StatusTooManyRequests, "rate_limited", "rate_limited")
		}
	}
	if limited == 0 {
		t.Error("no limit")
	}
	r := b.request(http.MethodPost, oaIssuer+oauth.PathToken, "application/x-www-form-urlencoded", strings.NewReader(b.exchangeForm().Encode()))
	r.Header.Set("DPoP", b.tokenProof())
	r.Header.Set("X-Forwarded-For", "198.51.100.77")
	if got := b.send(r); got.status != http.StatusOK {
		t.Errorf("from another address: %d %s", got.status, got.body)
	}
}

// Over IPv6 a client is its /64: one address after another is one client.
func TestAppLimitsCountIPv6ByNetwork(t *testing.T) {
	t.Parallel()
	junk, _, _ := oauth.NewAccessToken()
	for name, tc := range map[string]struct {
		path string
		auth string
		most int
	}{
		"token requests": {oauth.PathToken, "", tokenRequestsPerMinute},
		"unknown tokens": {PathAPI, "DPoP " + junk, unknownTokensPerMinute}, // secret-guard:allow
	} {
		fx := newOAuthFixture(t, nil)
		ask := func(ip string) int {
			r := httptest.NewRequest(http.MethodPost, tc.path, nil)
			r.Host = oaHost
			if tc.auth != "" {
				r.Header.Set("Authorization", tc.auth)
			}
			return fx.do(fromIP(r, ip)).Code
		}
		for i := range tc.most {
			if got := ask(fmt.Sprintf("2001:db8:1:1::%x", i+1)); got == http.StatusTooManyRequests {
				t.Fatalf("%s: limited after %d", name, i)
			}
		}
		if got := ask("2001:db8:1:1:ffff::1"); got != http.StatusTooManyRequests {
			t.Errorf("%s: a new address of the same network: %d", name, got)
		}
		if got := ask("2001:db8:1:2::1"); got == http.StatusTooManyRequests {
			t.Errorf("%s: another network is limited too", name)
		}
	}
}

// A store or a keyring that fails is a 503, and the code is still good.
func TestExchangeWhenSomethingIsDown(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.withCode(t)
	fx.store.err = errors.New("down")
	wantRefusal(t, "the store", a.exchange(), http.StatusServiceUnavailable, "temporarily_unavailable", "backend_unavailable")
	fx.store.err = nil
	fx.srv.oauth.sealer = fakeSealer{errors.New("no key")}
	wantRefusal(t, "the keyring", a.exchange(), http.StatusServiceUnavailable, "temporarily_unavailable", "backend_unavailable")
	fx.srv.oauth.sealer = fakeSealer{}
	if got := a.exchange(); got.status != http.StatusOK {
		t.Fatalf("afterwards: %d %s", got.status, got.body)
	}
	fx.store.err = errors.New("down")
	if got := a.get(PathWellKnown); got.status != http.StatusServiceUnavailable {
		t.Errorf("a request with the store down: %d", got.status)
	}
}

// Nothing that opens anything is written, whatever happens.
func TestNoCredentialOfAnAppIsLogged(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	a := fx.signedIn(t)
	a.get(PathWellKnown)
	r := a.request(http.MethodGet, oaIssuer+PathWellKnown, "", nil)
	a.prove(r)
	proof := r.Header.Get("DPoP")
	a.send(r.Clone(context.Background()))
	a.send(r)
	code := a.code
	a.exchange()
	a.get(PathWellKnown)
	logs := fx.logs.String()
	if !strings.Contains(logs, "a DPoP proof was refused") || !strings.Contains(logs, "a device session began") {
		t.Fatal("the log has nothing in it")
	}
	for what, secret := range map[string]string{
		"access token": a.tokens.Access, "refresh token": a.tokens.Refresh, "code": code, "verifier": a.verifier,
		"proof": proof, "part of a proof": strings.Split(proof, ".")[1], "nonce": a.resourceNonce, "password": oaRight,
	} {
		if secret == "" || strings.Contains(logs, secret) {
			t.Errorf("the log has the %s", what)
		}
	}
}

// AC 5.9: a phone's stream lasts as long as its session, and no longer.
func TestDeviceStream(t *testing.T) { //nolint:paralleltest // it changes streamRecheckInterval
	old := streamRecheckInterval
	streamRecheckInterval = 20 * time.Millisecond
	defer func() { streamRecheckInterval = old }()

	fx := newOAuthFixture(t, nil)
	notifier, closed := newFakeNotifier(), &closeRecorder{}
	fx.srv.notifier, fx.srv.state, fx.srv.metrics = notifier, newFakeStates(), closed
	ts := httptest.NewTLSServer(fx.h)
	defer ts.Close()
	open := func(a *testApp, id int64) *liveStream {
		t.Helper()
		a.get(PathWellKnown)
		r := a.request(http.MethodGet, oaIssuer+PathEventSource+"?types=*&closeafter=no&ping=0", "", nil)
		a.prove(r)
		return openLive(t, clientOf(t, ts), r, fmt.Sprint(id))
	}
	first, second := fx.signedIn(t), fx.signedIn(t)
	one, two := open(first, 1), open(second, 2)

	// Its access token running out is not its end.
	fx.store.change(1, func(s *store.Session) { s.ExpiresAt = fx.clock.Now() })
	time.Sleep(5 * streamRecheckInterval)
	notifier.notify(anaAccount().ID)
	one.wantEvent(t)
	two.wantEvent(t)

	// Revoked in another process, which closes nothing here.
	fx.store.change(1, func(s *store.Session) { at := fx.clock.Now(); s.RevokedAt = &at })
	one.wantClosed(t)
	notifier.notify(anaAccount().ID)
	two.wantEvent(t)
	fx.store.change(2, func(s *store.Session) { s.IdleExpiresAt = fx.clock.Now() })
	two.wantClosed(t)
	if want := []string{StreamClosedRevoked, StreamClosedExpired}; !slices.Equal(closed.seen(), want) {
		t.Errorf("closed for %v, want %v", closed.seen(), want)
	}
}

// The tokens a phone mints for an image or a download end with its session,
// also when another process ended it.
func TestShortTokensOfAPhoneEndWithIt(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	fx.srv.notifier, fx.srv.state = newFakeNotifier(), newFakeStates()
	a := fx.signedIn(t)
	var tokens mintResponse
	mustJSON(t, a.call(http.MethodPost, oaIssuer+PathToken, `{"scopes":["push"]}`).body, &tokens)
	use := func() int {
		return fx.get(oaHost, PathEventSource+tokenQuery(tokens.Tokens["push"].Token)+"&types=*&closeafter=state&ping=0").Code
	}
	if got := use(); got != http.StatusOK {
		t.Fatalf("%d", got)
	}
	// Reading only is not the end of a phone's session (§5.13).
	if err := fx.srv.RevokeWebSessions(context.Background(), 7, session.ReasonAdminRevoked); err != nil {
		t.Fatal(err)
	}
	if got := use(); got != http.StatusOK {
		t.Errorf("after the mailbox became read-only: %d", got)
	}
	fx.store.change(1, func(s *store.Session) { at := fx.clock.Now(); s.RevokedAt = &at })
	if got := use(); got != http.StatusForbidden {
		t.Errorf("after the session ended: %d", got)
	}
}

// clientOf reaches a test server by any name.
func clientOf(t *testing.T, ts *httptest.Server) *http.Client {
	t.Helper()
	c := ts.Client()
	tr, ok := c.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("%T", c.Transport)
	}
	tr = tr.Clone()
	tr.TLSClientConfig.ServerName = "example.com" // the test certificate's
	tr.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, ts.Listener.Addr().String())
	}
	return &http.Client{Transport: tr, CheckRedirect: noRedirects}
}

type fakeSealer struct{ err error }

func (f fakeSealer) Seal(plaintext, aad []byte) ([]byte, error) {
	return append(slices.Clone(aad), plaintext...), f.err
}

func (f fakeSealer) Open(sealed, aad []byte) ([]byte, error) {
	if !bytes.HasPrefix(sealed, aad) {
		return nil, errors.New("sealed for something else")
	}
	return sealed[len(aad):], f.err
}

// fakeTokens is what a row has besides its store.Session.
type fakeTokens struct {
	clientHash, sealed []byte
	rotation           store.Rotation
	previous           []byte
	previousExpires    time.Time
	marker, ip         string
	appPasswordID      int64
	checkedAt          time.Time
	signaled           []time.Time
}

// The sessions of fakeOAuthStore, numbered from 1.

func (f *fakeOAuthStore) session(id int64) store.Session {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.sessions[id-1]
}

func (f *fakeOAuthStore) change(id int64, change func(*store.Session)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	change(&f.sessions[id-1])
}

func (f *fakeOAuthStore) GetOAuthCode(_ context.Context, hash []byte) (store.OAuthCode, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return store.OAuthCode{}, f.err
	}
	for _, c := range f.codes {
		if bytes.Equal(c.Hash, hash) {
			return c, nil
		}
	}
	return store.OAuthCode{}, store.ErrNotFound
}

func (f *fakeOAuthStore) ExchangeOAuthCode(ctx context.Context, g store.DeviceGrant) (store.Session, error) {
	c, err := f.GetOAuthCode(ctx, g.CodeHash)
	if err != nil {
		return store.Session{}, err
	}
	acct, err := f.accounts.GetAccount(ctx, c.AccountID)
	if err != nil {
		return store.Session{}, err
	}
	if err := g.Admit(acct); err != nil {
		return store.Session{}, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	switch {
	case c.UsedAt != nil:
		return store.Session{}, store.ErrCodeUsed
	case f.devices >= g.MaxDevices:
		return store.Session{}, store.ErrTooManyDevices
	}
	s := store.Session{
		ID: int64(len(f.sessions) + 1), PublicID: string(g.ID), Kind: session.KindDevice, TokenHash: g.TokenHash, AccountID: c.AccountID,
		Host: c.Host, Scopes: c.Scopes, Authn: c.Authn, CreatedAt: g.CreatedAt, ExpiresAt: g.ExpiresAt,
		IdleExpiresAt: g.IdleExpiresAt, AbsoluteExpiresAt: g.AbsoluteExpiresAt, DPoPJKT: c.DPoPJKT, Platform: c.DevicePlatform,
	}
	f.sessions = append(f.sessions, s)
	if f.tokens == nil {
		f.tokens = map[int64]*fakeTokens{}
	}
	f.tokens[s.ID] = &fakeTokens{
		clientHash: c.ClientHash, sealed: g.SealedKey, marker: c.PasswordMarker, ip: g.IP,
		appPasswordID: c.AppPasswordID, checkedAt: g.CreatedAt,
	}
	for i := range f.codes {
		if bytes.Equal(f.codes[i].Hash, g.CodeHash) {
			f.codes[i].UsedAt, f.codes[i].SessionID = &g.CreatedAt, s.ID
		}
	}
	return s, nil
}

// GetDeviceSession answers by the hash alone: that the row is a device's is for
// the caller to see too.
func (f *fakeOAuthStore) GetDeviceSession(_ context.Context, hash []byte) (store.Session, error) {
	s, err := f.find(func(s store.Session) bool {
		return bytes.Equal(s.TokenHash, hash) || bytes.Equal(f.tokens[s.ID].previous, hash)
	})
	if err != nil {
		return s, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	tok := f.tokens[s.ID]
	s.Unconfirmed = !tok.rotation.Confirmed
	if !bytes.Equal(s.TokenHash, hash) {
		s.Previous, s.TokenHash, s.ExpiresAt = true, hash, tok.previousExpires
	}
	return s, nil
}

func (f *fakeOAuthStore) UpdateDevice(ctx context.Context, id session.DeviceID, now time.Time, decide func(store.Device) (store.DeviceChange, error)) error {
	found, err := f.find(func(s store.Session) bool { return s.PublicID == string(id) })
	if err != nil {
		return err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	s, tok := &f.sessions[found.ID-1], f.tokens[found.ID]
	d := store.Device{Session: *s, ClientHash: tok.clientHash, SealedKey: tok.sealed, Rotation: tok.rotation,
		PasswordMarker: tok.marker, AppPasswordID: tok.appPasswordID, CredentialsCheckedAt: tok.checkedAt}
	if s.AccountID != 0 {
		if d.Account, err = f.accounts.GetAccount(ctx, s.AccountID); err != nil {
			return err
		}
	}
	c, err := decide(d)
	switch {
	case err != nil:
		return err
	case c.Revoke != "":
		s.RevokedAt, s.RevokedReason = &now, c.Revoke
		return f.updateErr
	case c.KeepNewest:
		tok.previous, tok.previousExpires = s.TokenHash, s.ExpiresAt
	}
	tok.rotation = c.Rotation
	if c.CredentialsChecked {
		tok.checkedAt = now
	}
	s.TokenHash, s.ExpiresAt, s.IdleExpiresAt = c.TokenHash, c.ExpiresAt, c.IdleExpiresAt
	if c.Trusted && s.TrustedAt == nil {
		s.TrustedAt = &now
	}
	return f.updateErr
}

func (f *fakeOAuthStore) ConfirmDevice(_ context.Context, hash []byte, _, until, idleUntil time.Time) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return false, f.err
	}
	for i, s := range f.sessions {
		if tok := f.tokens[s.ID]; bytes.Equal(s.TokenHash, hash) {
			if tok.rotation == (store.Rotation{}) {
				f.sessions[i].IdleExpiresAt = idleUntil
			}
			tok.rotation.Confirmed = true
			if tok.previousExpires.After(until) {
				tok.previousExpires = until
			}
			return true, nil
		} else if bytes.Equal(tok.previous, hash) {
			// The real one leaves it as it is; that the caller does not ask is
			// for the tests of the caller to see.
			tok.rotation.Confirmed = true
			return true, nil
		}
	}
	return false, nil
}

func (f *fakeOAuthStore) rotation(id int64) store.Rotation {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.tokens[id].rotation
}

func (f *fakeOAuthStore) GetDeviceSessionByID(_ context.Context, id int64) (store.Session, error) {
	return f.find(func(s store.Session) bool { return s.ID == id })
}

func (f *fakeOAuthStore) find(match func(store.Session) bool) (store.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return store.Session{}, f.err
	}
	if i := slices.IndexFunc(f.sessions, match); i >= 0 {
		return f.sessions[i], nil
	}
	return store.Session{}, store.ErrNotFound
}

func (f *fakeOAuthStore) TouchDevice(_ context.Context, id int64, now time.Time, ip string) error {
	f.change(id, func(s *store.Session) { s.LastSeenAt = &now })
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens[id].ip = ip
	return nil
}

func (f *fakeOAuthStore) MarkWipeSignaled(_ context.Context, id int64, now time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.tokens[id].signaled = append(f.tokens[id].signaled, now)
	return nil
}

func (f *fakeOAuthStore) ListDevices(_ context.Context, accountID int64, now time.Time) ([]store.SessionLine, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []store.SessionLine
	for _, s := range f.sessions {
		if s.AccountID != accountID {
			continue
		}
		l := store.SessionLine{PublicID: s.PublicID, Kind: s.Kind, Authn: s.Authn, ClientName: "Cliente", DeviceName: "Pixel", Platform: s.Platform,
			CreatedAt: s.CreatedAt, LastSeenAt: s.LastSeenAt, RevokedAt: s.RevokedAt, Reason: s.RevokedReason, Wipe: s.Wipe}
		if l.RevokedAt == nil {
			l.Over = s.Over(now)
		}
		out = append(out, l)
	}
	return out, f.err
}

func (f *fakeOAuthStore) OrderWipe(_ context.Context, accountID int64, id session.DeviceID, _ string, _ time.Time) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := range f.sessions {
		if s := &f.sessions[i]; s.AccountID == accountID && s.PublicID == string(id) && s.RevokedAt != nil {
			s.Wipe = true
			return true, f.err
		}
	}
	return false, f.err
}

func (f *fakeOAuthStore) DevicePasswordMarkers(_ context.Context, accountID int64) ([]string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for _, s := range f.sessions {
		if m := f.tokens[s.ID].marker; s.AccountID == accountID && s.RevokedAt == nil && m != "" && !slices.Contains(out, m) {
			out = append(out, m)
		}
	}
	return out, f.err
}

func (f *fakeOAuthStore) EndDevices(_ context.Context, filter store.DeviceFilter, reason string, wipe bool, _ string, now time.Time) ([]int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	var ids []int64
	for i := range f.sessions {
		s, tok := &f.sessions[i], f.tokens[f.sessions[i].ID]
		if s.RevokedAt == nil && s.AccountID == filter.AccountID &&
			(filter.ID == "" || s.PublicID == string(filter.ID)) && s.PublicID != string(filter.ExceptID) &&
			(filter.PasswordMarker == "" || tok.marker == filter.PasswordMarker) &&
			(filter.AppPasswordID == 0 || tok.appPasswordID == filter.AppPasswordID) {
			s.RevokedAt, s.RevokedReason, s.Wipe = &now, reason, wipe
			ids = append(ids, s.ID)
		}
	}
	return ids, nil
}

func (f *fakeOAuthStore) RevokeSessions(_ context.Context, filter store.SessionFilter, reason string, wipe bool, now time.Time) (int64, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	var n int64
	for i := range f.sessions {
		s := &f.sessions[i]
		if s.RevokedAt == nil && (filter.ID == s.ID || filter.ID == 0 && filter.AccountID == s.AccountID) &&
			(filter.Kind == "" || filter.Kind == s.Kind) {
			s.RevokedAt, s.RevokedReason, s.Wipe = &now, reason, wipe
			n++
		}
	}
	return n, nil
}

func (f *fakeExaminer) Holds(_ context.Context, _ authn.Subject, id int64) (bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.asked = append(f.asked, id)
	return !f.gone, f.holdsErr
}

func (c *oauthCounter) IncOAuthToken(grant, result string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.tokens = append(c.tokens, grant+"/"+result)
}

func (c *oauthCounter) IncOAuthRefreshReuse(rule string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.reuses = append(c.reuses, rule)
}

func (c *oauthCounter) IncPairing(result string) { c.pairings = append(c.pairings, result) }

func (c *oauthCounter) IncSessionCredentialCheck(what, result string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.checks = append(c.checks, what+"/"+result)
}

func (c *oauthCounter) IncDPoPProof(where, result string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.proofs = append(c.proofs, where+"/"+result)
}
