package jmaphttp

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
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

// Adding a phone by QR, both halves (docs/specs/L2-device-sessions.md §11, S9).

type pairingAudit struct{ lines []string }

func (p *pairingAudit) AuditPairing(_ context.Context, accountID int64, approved bool, device string) error {
	p.lines = append(p.lines, map[bool]string{true: "approved ", false: "denied "}[approved]+device+" "+accountKey(accountID))
	return nil
}

func newPairingFixture(t *testing.T, kind authn.Classification) (*oauthFixture, *pairingAudit) {
	t.Helper()
	audit := &pairingAudit{}
	return newDevicesFixture(t, kind, func(c *Config) { c.OAuth.Pairing, c.OAuth.PairingAudit = true, audit }), audit
}

// shown is what the webmail shows.
type shownPairing struct {
	ID        string `json:"id"`
	QR        string `json:"qr"`
	ExpiresIn int    `json:"expiresIn"`
}

func (fx *oauthFixture) newPairing(t *testing.T) shownPairing {
	t.Helper()
	w := fx.web(http.MethodPost, oauth.PathPairing, "{}")
	var out shownPairing
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil || w.Code != http.StatusCreated {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	return out
}

func (fx *oauthFixture) pairing(t *testing.T, id string) pairingJSON {
	t.Helper()
	return pairingOf(t, fx.web(http.MethodGet, oauth.PathPairing+"/"+id, "").Body.Bytes())
}

func (fx *oauthFixture) approve(t *testing.T, id, number string) pairingJSON {
	t.Helper()
	return pairingOf(t, fx.web(http.MethodPost, oauth.PathPairing+"/"+id+"/approve", `{"matchCode":"`+number+`"}`).Body.Bytes())
}

func pairingOf(t *testing.T, raw []byte) pairingJSON {
	t.Helper()
	var out pairingJSON
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("%v: %s", err, raw)
	}
	return out
}

// scan is the app reading the code, and claiming it. It returns the number.
func (a *testApp) scan(qr string) (match string, got answer) {
	a.t.Helper()
	u, err := url.Parse(qr)
	if err != nil {
		a.t.Fatal(err)
	}
	fragment, err := url.ParseQuery(u.Fragment)
	if err != nil || fragment.Get("v") != "1" || u.Path != "/pair" || u.RawQuery != "" {
		a.t.Fatalf("%s: %v", qr, err)
	}
	a.code, a.verifier = fragment.Get("c"), rand.Text()+rand.Text()
	sum := sha256.Sum256([]byte(a.verifier))
	body, _ := json.Marshal(map[string]string{"code": a.code, "client_id": a.clientID, "code_challenge": base64.RawURLEncoding.EncodeToString(sum[:]),
		"device_name": "Pixel de Ana", "device_platform": "android"})
	for range 2 {
		r := a.request(http.MethodPost, a.issuer+oauth.PathPairingClaim, "application/json", strings.NewReader(string(body)))
		r.Header.Set("DPoP", a.key.Proof(oauthtest.Claims(http.MethodPost, a.issuer+oauth.PathPairingClaim, a.tokenNonce, "", a.now())))
		got = a.send(r)
		if n := got.header.Get("DPoP-Nonce"); n != "" {
			a.tokenNonce = n
		}
		if got.json(a.t)["error"] != oauth.ErrUseDPoPNonce {
			break
		}
	}
	match, _ = got.json(a.t)["matchCode"].(string)
	return match, got
}

// askToBeLetIn is the app asking for its session.
func (a *testApp) askToBeLetIn() answer {
	a.t.Helper()
	form := url.Values{"grant_type": {oauth.GrantPairing}, "code": {a.code}, "code_verifier": {a.verifier}, "client_id": {a.clientID}}
	got := a.askToken(form, a.tokenProof())
	if got.json(a.t)["error"] == oauth.ErrUseDPoPNonce {
		got = a.askToken(form, a.tokenProof())
	}
	return got
}

func TestPhoneIsPaired(t *testing.T) {
	t.Parallel()
	fx, audit := newPairingFixture(t, byPassword)
	a := fx.app(t)
	doc := a.discover()
	if grants, _ := doc["grant_types_supported"].([]any); doc["muu_pairing_endpoint"] != oaIssuer+oauth.PathPairingClaim || !slices.Contains(grants, any(oauth.GrantPairing)) {
		t.Errorf("%v", doc)
	}
	a.register()
	if !fx.devices(t).CanPair {
		t.Error("the webmail is not told that it can")
	}
	p := fx.newPairing(t)
	if p.ExpiresIn != 120 || !strings.HasPrefix(p.QR, oaIssuer+"/pair#v=1&c=") {
		t.Errorf("%+v", p)
	}
	if got := fx.pairing(t, p.ID); got.State != oauth.PairingWaiting || got.ExpiresIn != 120 {
		t.Errorf("%+v", got)
	}
	number, got := a.scan(p.QR)
	if got.status != http.StatusOK || len(number) != 2 {
		t.Fatalf("%d %s", got.status, got.body)
	}
	if got := fx.pairing(t, p.ID); got.State != oauth.PairingClaimed || got.DeviceName != "Pixel de Ana" || got.ClientName == "" || got.Platform != "android" {
		t.Errorf("%+v", got)
	}
	wantRefusal(t, "before the number", a.askToBeLetIn(), http.StatusBadRequest, "authorization_pending", "")
	wantRefusal(t, "at once again", a.askToBeLetIn(), http.StatusBadRequest, "slow_down", "")
	if len(fx.store.sessions) != 0 {
		t.Fatal("it is in already")
	}
	if got := fx.approve(t, p.ID, number); got.State != oauth.PairingApproved || got.Problem != "" {
		t.Fatalf("%+v", got)
	}
	fx.clock.Advance(7 * time.Second)
	got = a.askToBeLetIn()
	if got.status != http.StatusOK {
		t.Fatalf("%d %s", got.status, got.body)
	}
	a.keep(got)
	if m := got.json(t); m["muu_login"] != oaAna || m["muu_limited"] != false {
		t.Errorf("%v", m)
	}
	wantServed(t, "in use", a.get(PathWellKnown))
	s := fx.store.session(1)
	if s.Authn != store.AuthnPairing || s.Kind != session.KindDevice || fx.store.tokens[1].marker != "marker-1" || !slices.Contains(s.Scopes, session.ScopeDevices) {
		t.Errorf("%+v", s)
	}
	if !slices.Equal(audit.lines, []string{"approved Pixel de Ana 7"}) || !slices.Equal(fx.counter.pairings, []string{"created", "claimed", "approved"}) {
		t.Errorf("%v %v", audit.lines, fx.counter.pairings)
	}
	// The code is spent; asking again with everything it takes ends the session, as
	// with any code (RFC 6749 §4.1.2).
	wantRefusal(t, "again", a.askToBeLetIn(), http.StatusBadRequest, "invalid_grant", "code_invalid")
	if strings.Contains(fx.logs.String(), a.code) || strings.Contains(fx.logs.String(), oaRight) {
		t.Error("the log has the code, or the password")
	}
}

// The app has to be the one that claimed it, with its key and its verifier.
func TestPairedSessionIsTheClaimers(t *testing.T) {
	t.Parallel()
	fx, _ := newPairingFixture(t, byPassword)
	a, thief := fx.app(t), fx.app(t)
	a.register()
	thief.register()
	p := fx.newPairing(t)
	number, _ := a.scan(p.QR)
	fx.approve(t, p.ID, number)
	thief.code, thief.verifier = a.code, a.verifier // all but the key
	wantRefusal(t, "another key", thief.askToBeLetIn(), http.StatusBadRequest, "invalid_dpop_proof", "dpop_key_mismatch")
	honest := a.verifier
	a.verifier = strings.Repeat("x", 43)
	wantRefusal(t, "another verifier", a.askToBeLetIn(), http.StatusBadRequest, "invalid_grant", "code_invalid")
	a.verifier = honest
	fx.clock.Advance(3 * time.Second)
	if got := a.askToBeLetIn(); got.status != http.StatusOK {
		t.Errorf("%d %s", got.status, got.body)
	}
}

// Audit of S9, M-1: the person is told which app asks, as on the sign-in page.
func TestPairingSaysWhichApp(t *testing.T) {
	t.Parallel()
	for name, tc := range map[string]struct {
		register map[string]any
		asMuu    bool
	}{
		"Muu's":                                  {map[string]any{"client_name": "Muu", "redirect_uris": []string{"com.example.muu:/oauth"}}, true},
		"another's":                              {map[string]any{"client_name": "Correo", "redirect_uris": []string{"com.example.other:/oauth"}}, false},
		"one at Muu's address with another name": {map[string]any{"client_name": "Correo", "redirect_uris": []string{"com.example.muu:/oauth"}}, false},
	} {
		fx, _ := newPairingFixture(t, byPassword)
		a := fx.app(t)
		w := fx.register(tc.register)
		var client struct {
			ID string `json:"client_id"`
		}
		if err := json.Unmarshal(w.Body.Bytes(), &client); err != nil || client.ID == "" {
			t.Fatalf("%s: %s", name, w.Body)
		}
		a.clientID = client.ID
		p := fx.newPairing(t)
		a.scan(p.QR)
		if got := fx.pairing(t, p.ID); got.AsMuu != tc.asMuu || got.ClientName != tc.register["client_name"] {
			t.Errorf("%s: %+v", name, got)
		}
	}
}

func TestWrongNumberEndsThePairing(t *testing.T) {
	t.Parallel()
	fx, audit := newPairingFixture(t, byPassword)
	a := fx.app(t)
	a.register()
	p := fx.newPairing(t)
	number, _ := a.scan(p.QR)
	if got := fx.approve(t, p.ID, ""); got.State != oauth.PairingDenied {
		t.Errorf("%+v", got)
	}
	if got := fx.approve(t, p.ID, number); got.State != oauth.PairingDenied {
		t.Errorf("the right one afterwards: %+v", got)
	}
	wantRefusal(t, "the phone", a.askToBeLetIn(), http.StatusBadRequest, "access_denied", "pairing_denied")
	if len(audit.lines) == 0 || audit.lines[0] != "denied Pixel de Ana 7" {
		t.Errorf("%v", audit.lines)
	}
	p = fx.newPairing(t)
	a.scan(p.QR)
	fx.clock.Advance(2 * time.Minute)
	wantRefusal(t, "too late", a.askToBeLetIn(), http.StatusBadRequest, "expired_token", "pairing_expired")
	if got := fx.pairing(t, p.ID); got.State != oauth.PairingExpired || got.ExpiresIn != 0 {
		t.Errorf("%+v", got)
	}
}

// cannotPair checks that a caller is told there is no such thing.
func cannotPair(t *testing.T, name string, ask func(method, path string) (int, string)) {
	t.Helper()
	unknown := `"status":404`
	for path, method := range map[string]string{oauth.PathPairing: http.MethodPost, oauth.PathPairing + "/pr_x": http.MethodGet, oauth.PathPairing + "/pr_x/approve": http.MethodPost} {
		if status, body := ask(method, path); status != http.StatusNotFound || !strings.Contains(body, unknown) {
			t.Errorf("%s, %s: %d %s", name, path, status, body)
		}
	}
}

// S9, mutation: letting an app password make a code.
func TestAppPasswordCannotPair(t *testing.T) {
	t.Parallel()
	for name, kind := range map[string]authn.Classification{"an app password": byAppPassword, "a secret nobody could tell": byWhoKnows} {
		fx, _ := newPairingFixture(t, kind)
		cannotPair(t, name, func(method, path string) (int, string) {
			w := fx.web(method, path, "{}")
			return w.Code, w.Body.String()
		})
		a := fx.signedIn(t)
		fx.trust()
		cannotPair(t, name+", from a phone", func(method, path string) (int, string) {
			got := a.call(method, oaIssuer+path, "{}")
			return got.status, string(got.body)
		})
	}
	// The setting, and an installation that cannot tell.
	fx := newDevicesFixture(t, byPassword, nil)
	if fx.devices(t).CanPair {
		t.Error("the webmail is told that it can")
	}
	cannotPair(t, "turned off", func(method, path string) (int, string) {
		w := fx.web(method, path, "{}")
		return w.Code, w.Body.String()
	})
	if _, there := fx.app(t).discover()["muu_pairing_endpoint"]; there {
		t.Error("announced where it is off")
	}
}

// S9, mutation: letting a portal's session make a code.
func TestDelegatedCannotPair(t *testing.T) {
	t.Parallel()
	fx, _ := newPairingFixture(t, byPassword)
	portal := caller(session.ScopeMail)
	portal.Session = &session.Info{Kind: session.KindDelegated, SessionID: 5}
	portal.mailboxPassword = true // whatever else goes wrong
	portal.Account = anaAccount()
	one := fx.newPairing(t) // its own mailbox's
	for name, h := range map[string]http.HandlerFunc{"making one": fx.srv.handlePairingCreate, "looking": fx.srv.handlePairingGet, "approving": fx.srv.handlePairingApprove} {
		ask := func(w http.ResponseWriter, r *http.Request) {
			r.Host = oaHost
			r.SetBasicAuth(oaAna, oaRight)
			r.SetPathValue("id", one.ID)
			h(w, r)
		}
		if w := as(portal, ask, http.MethodPost, "{}"); w.Code != http.StatusNotFound {
			t.Errorf("%s: %d %s", name, w.Code, w.Body)
		}
	}
}

// §5.19: what the sign-in page asks before a full session, a pairing asks too.
func TestPairingAsksWhatTheSignInAsks(t *testing.T) {
	t.Parallel()
	fx, _ := newPairingFixture(t, byPassword)
	a := fx.app(t)
	a.register()
	fx.api.ev.RecentPassword = true
	if w := fx.web(http.MethodPost, oauth.PathPairing, "{}"); w.Code != http.StatusForbidden || !strings.Contains(w.Body.String(), "recent_password") {
		t.Errorf("a new password: %d %s", w.Code, w.Body)
	}
	fx.api.ev.RecentPassword = false
	p := fx.newPairing(t)
	number, _ := a.scan(p.QR)
	// It changed while the code was on the screen.
	fx.api.ev.RecentPassword = true
	if got := fx.approve(t, p.ID, number); got.State != oauth.PairingDenied || got.Problem != "recent_password" {
		t.Errorf("%+v", got)
	}
	fx.api.ev.RecentPassword = false
	p = fx.newPairing(t)
	number, _ = a.scan(p.QR)
	// Mailcow does not answer now, and does a moment later. The number was right.
	fx.api.ev.Kind = authn.Unverifiable
	if got := fx.approve(t, p.ID, number); got.State != oauth.PairingClaimed || got.Problem != "unverifiable" {
		t.Errorf("%+v", got)
	}
	fx.api.ev.Kind = authn.MailboxPassword
	if got := fx.approve(t, p.ID, number); got.State != oauth.PairingApproved {
		t.Errorf("%+v", got)
	}
}

func TestPairingsAreRateLimited(t *testing.T) {
	t.Parallel()
	fx, _ := newPairingFixture(t, byPassword)
	for range 6 {
		fx.newPairing(t)
	}
	w := fx.web(http.MethodPost, oauth.PathPairing, "{}")
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" {
		t.Errorf("%d %v", w.Code, w.Header())
	}
}
