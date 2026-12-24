package jmaphttp

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/html"

	"github.com/GrupoNU/muu/internal/authn"
	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// The sign-in for native apps (docs/specs/L2-device-sessions.md §11, S2).

const (
	oaHost     = "mail.example.test"
	oaIssuer   = "https://" + oaHost
	oaRedirect = "com.example.muu:/oauth/callback"
	oaAna      = "ana@example.test"
	oaNobody   = "eva@example.test"

	oaChallenge  = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	oaThumbprint = "NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs"
)

// oaRight is Ana's password, drawn for each run.
var oaRight = rand.Text()

// scriptedDovecot accepts Ana's password and follows a script: verdicts, one
// per LOGIN; the last one repeats.
type scriptedDovecot struct {
	mu     sync.Mutex
	events *[]string
	script []func(ok bool) (bool, error)
	users  []string
	down   bool
	// unreachable is a Dovecot that does not greet, whatever a LOGIN gets.
	unreachable bool
	// takes is how long a LOGIN lasts on the test's clock.
	takes func()
}

func (d *scriptedDovecot) Validate(ctx context.Context, user, password string) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	// The verdict runs unlocked: it may wait for another attempt.
	return d.next(user)(password == oaRight)
}

func (d *scriptedDovecot) next(user string) func(ok bool) (bool, error) {
	d.mu.Lock()
	defer d.mu.Unlock()
	*d.events = append(*d.events, "login")
	d.users = append(d.users, user)
	if d.takes != nil {
		d.takes()
	}
	switch {
	case d.down:
		return func(bool) (bool, error) { return false, errors.New("dial: connection refused") }
	case len(d.script) == 0:
		return func(ok bool) (bool, error) { return ok, nil }
	}
	verdict := d.script[0]
	if len(d.script) > 1 {
		d.script = d.script[1:]
	}
	return verdict
}

func (d *scriptedDovecot) Reachable(context.Context) error {
	d.mu.Lock()
	defer d.mu.Unlock()
	if d.down || d.unreachable {
		return errors.New("dovecot is down")
	}
	return nil
}

func (d *scriptedDovecot) logins() int {
	d.mu.Lock()
	defer d.mu.Unlock()
	return len(d.users)
}

type fakeExaminer struct {
	mu     sync.Mutex
	events *[]string
	ev     authn.Evidence
	err    error
	// after runs once the answer has been given.
	after func(*fakeExaminer)
	// gone and holdsErr are what Holds answers, asked what it was asked about.
	gone     bool
	holdsErr error
	asked    []int64
}

func (f *fakeExaminer) Examine(context.Context, authn.Subject, string) (authn.Evidence, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	*f.events = append(*f.events, "api")
	ev, err := f.ev, f.err
	if f.after != nil {
		f.after(f)
	}
	return ev, err
}

type fakeOAuthStore struct {
	mu      sync.Mutex
	codes   []store.OAuthCode
	devices int
	err     error
	// accounts and sessions are for the exchange (device_test.go).
	accounts *fakeDirectory
	sessions []store.Session
	// tokens is the refresh side of each session, and updateErr what writing it
	// answers after it was written, as a commit whose answer is lost does.
	tokens    map[int64]*fakeTokens
	updateErr error
}

func (f *fakeOAuthStore) CreateOAuthCode(_ context.Context, c store.OAuthCode) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return f.err
	}
	f.codes = append(f.codes, c)
	return nil
}

func (f *fakeOAuthStore) CountLiveDevices(context.Context, int64, time.Time) (int, error) {
	return f.devices, nil
}

type oauthCounter struct {
	signinCounter
	results  []string
	exceeded []string
	tokens   []string
	proofs   []string
	reuses   []string
	checks   []string
	pairings []string
	refusals []time.Duration
}

func (c *oauthCounter) ObserveSigninRefusal(_ string, d time.Duration) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.refusals = append(c.refusals, d)
}

func (c *oauthCounter) IncOAuthAuthorize(r string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.results = append(c.results, r)
}

func (c *oauthCounter) IncSigninFloorExceeded(where string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.exceeded = append(c.exceeded, where)
}

// fakeHistory is the history of sign-in addresses.
type fakeHistory struct {
	mu   sync.Mutex
	seen map[string]time.Time
	ids  map[string]int64
}

func (h *fakeHistory) RememberSigninAddress(_ context.Context, id int64, address []byte, now, _ time.Time) error {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.seen == nil {
		h.seen = map[string]time.Time{}
	}
	h.seen[string(address)+accountKey(id)] = now
	return nil
}

func (h *fakeHistory) KnownSigninAddress(_ context.Context, email string, address []byte, since time.Time) (bool, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	at, ok := h.seen[string(address)+accountKey(h.ids[email])]
	return ok && !at.Before(since), nil
}

type oauthFixture struct {
	srv     *Server
	h       http.Handler
	dovecot *scriptedDovecot
	api     *fakeExaminer
	dir     *fakeDirectory
	store   *fakeOAuthStore
	counter *oauthCounter
	clock   *fakeClock
	events  []string
	logs    *syncBuffer
	brand   string
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

func anaAccount() store.Account {
	return store.Account{ID: 7, Email: oaAna, State: store.AccountActive, CredentialState: store.CredentialActive}
}

// newOAuthFixture is a server whose issuers are mail.example.test, declared by
// a brand, and webmail.example.test, listed by the operator.
func newOAuthFixture(t *testing.T, mutate func(*Config, *AuthConfig)) *oauthFixture {
	t.Helper()
	fx := &oauthFixture{
		dir: &fakeDirectory{}, store: &fakeOAuthStore{}, counter: &oauthCounter{},
		clock: newFakeClock(), logs: &syncBuffer{}, brand: t.TempDir(),
	}
	fx.dovecot = &scriptedDovecot{events: &fx.events}
	fx.api = &fakeExaminer{events: &fx.events, ev: authn.Evidence{
		Classification: authn.Classification{Kind: authn.MailboxPassword}, PasswordMarker: "marker-1", // secret-guard:allow
	}}
	fx.dir.put(anaAccount())
	fx.store.accounts = fx.dir
	writeBrandFile(t, fx.brand, oaHost, branding.File{
		Name: "Aurora Arquitectura", Domains: []string{"example.test"},
		SupportURL: "mailto:help@example.test",
		Colors:     branding.Colors{Primary: "#a63d0c", OnPrimary: "#ffffff"},
	})
	logger := slog.New(slog.NewTextHandler(fx.logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
	authCfg := AuthConfig{
		Validator: fx.dovecot, Directory: fx.dir, Logger: logger, now: fx.clock.Now, sleep: fx.clock.Advance,
		PerIPFailureBudget: DefaultPerIPFailureBudget, Recorder: fx.counter, patience: time.Millisecond,
		History: &fakeHistory{ids: map[string]int64{oaAna: 7}}, AddressKey: bytes.Repeat([]byte{3}, 32),
	}
	cfg := Config{
		Logger: logger, BrandingDir: fx.brand,
		TrustedProxies: []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8"), netip.MustParsePrefix("192.0.2.0/24")},
		OAuth: &OAuthConfig{
			Store: fx.store, ClientKey: bytes.Repeat([]byte{1}, 32), TransactionKey: bytes.Repeat([]byte{2}, 32), Sealer: fakeSealer{},
			Hosts: []string{"webmail.example.test"}, Classifier: fx.api, Standing: unchanged{fx.api}, Recorder: fx.counter,
			now: fx.clock.Now, ownSchemes: []string{"com.example.muu"},
		},
	}
	if mutate != nil {
		mutate(&cfg, &authCfg)
	}
	auth, err := NewAuthenticator(authCfg)
	if err != nil {
		t.Fatal(err)
	}
	if fx.srv, err = New(cfg, auth); err != nil {
		t.Fatal(err)
	}
	fx.h = fx.srv.Handler()
	return fx
}

func (fx *oauthFixture) do(r *http.Request) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	fx.h.ServeHTTP(w, r)
	return w
}

func (fx *oauthFixture) get(host, target string) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodGet, target, nil)
	r.Host = host
	return fx.do(r)
}

// clientID registers an app over HTTP.
func (fx *oauthFixture) clientID(t *testing.T, redirect string) string {
	t.Helper()
	name := "Muu"
	if redirect != oaRedirect {
		name = "Cliente"
	}
	w := fx.register(map[string]any{"client_name": name, "redirect_uris": []string{redirect}})
	if w.Code != http.StatusCreated {
		t.Fatalf("registration: %d %s", w.Code, w.Body)
	}
	var got struct {
		ID string `json:"client_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	return got.ID
}

func (fx *oauthFixture) register(change map[string]any) *httptest.ResponseRecorder {
	m := map[string]any{
		"client_name": "Muu", "redirect_uris": []string{oaRedirect}, "token_endpoint_auth_method": "none",
		"grant_types": []string{"authorization_code", "refresh_token"}, "response_types": []string{"code"},
		"scope": strings.Join(oauth.Scopes, " "), "dpop_bound_access_tokens": true,
	}
	for k, v := range change {
		m[k] = v
	}
	body, _ := json.Marshal(m)
	r := httptest.NewRequest(http.MethodPost, oauth.PathRegister, bytes.NewReader(body))
	r.Host = oaHost
	r.Header.Set("Content-Type", "application/json")
	return fx.do(r)
}

func authorizeURL(clientID, issuer string, change url.Values) string {
	q := url.Values{
		"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {oaRedirect},
		"scope": {strings.Join(oauth.Scopes, " ")}, "code_challenge": {oaChallenge}, "code_challenge_method": {"S256"},
		"resource": {oauth.Resource(issuer)}, "state": {"xK2"}, "dpop_jkt": {oaThumbprint},
		"login_hint": {oaAna}, "device_name": {"Pixel de Ana"}, "device_platform": {"android"},
	}
	for k, v := range change {
		q[k] = v
	}
	return oauth.PathAuthorize + "?" + q.Encode()
}

// openedPage is a sign-in page and the cookies it came with.
type openedPage struct {
	txn     string
	cookies []*http.Cookie
	body    string
}

func (fx *oauthFixture) open(t *testing.T) openedPage {
	t.Helper()
	return fx.openWith(t, oaHost, nil)
}

func (fx *oauthFixture) openWith(t *testing.T, host string, change url.Values) openedPage {
	t.Helper()
	w := fx.get(host, authorizeURL(fx.clientID(t, oaRedirect), "https://"+host, change))
	if w.Code != http.StatusOK {
		t.Fatalf("the page: %d %s", w.Code, w.Body)
	}
	return openedPage{hidden(t, w.Body.String()), w.Result().Cookies(), w.Body.String()}
}

var hiddenTxn = regexp.MustCompile(`name="txn" value="([^"]+)"`)

func hidden(t *testing.T, body string) string {
	t.Helper()
	m := hiddenTxn.FindStringSubmatch(body)
	if m == nil {
		t.Fatalf("no transaction in the page:\n%s", body)
	}
	return m[1]
}

// submission is the POST a browser would make of the page.
func submission(p openedPage, address, password string) *http.Request {
	form := url.Values{"txn": {p.txn}, "username": {address}, "password": {password}} // secret-guard:allow
	r := httptest.NewRequest(http.MethodPost, oauth.PathAuthorize, strings.NewReader(form.Encode()))
	r.Host = oaHost
	r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	r.Header.Set("Origin", oaIssuer)
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	for _, c := range p.cookies {
		r.AddCookie(c)
	}
	return r
}

func (fx *oauthFixture) submit(t *testing.T, address, password string) *httptest.ResponseRecorder {
	t.Helper()
	return fx.do(submission(fx.open(t), address, password))
}

func fromIP(r *http.Request, ip string) *http.Request {
	r.RemoteAddr = "192.0.2.1:1"
	r.Header.Set("X-Forwarded-For", ip)
	return r
}

var dataCode = regexp.MustCompile(`data-code="([a-z_]+)"`)

func codeOf(w *httptest.ResponseRecorder) string {
	if m := dataCode.FindStringSubmatch(w.Body.String()); m != nil {
		return m[1]
	}
	return ""
}

// AC 1 and 2: the documents, per host.
func TestOAuthMetadata(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	for _, host := range []string{oaHost, "webmail.example.test"} {
		issuer := "https://" + host
		w := fx.get(host, "/.well-known/oauth-authorization-server")
		if w.Code != http.StatusOK || w.Header().Get("Cache-Control") != "no-store" ||
			!strings.Contains(w.Header().Get("Content-Type"), "application/json") || w.Header().Get("Vary") != "Host" {
			t.Fatalf("%d %v", w.Code, w.Header())
		}
		var as map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &as); err != nil {
			t.Fatal(err)
		}
		// Profile §3.2, all of it, and §3.3.1.
		for key, want := range map[string]string{
			"issuer":                                         `"` + issuer + `"`,
			"authorization_endpoint":                         `"` + issuer + `/oauth/authorize"`,
			"token_endpoint":                                 `"` + issuer + `/oauth/token"`,
			"registration_endpoint":                          `"` + issuer + `/oauth/register"`,
			"response_types_supported":                       `["code"]`,
			"grant_types_supported":                          `["authorization_code","refresh_token"]`,
			"token_endpoint_auth_methods_supported":          `["none"]`,
			"code_challenge_methods_supported":               `["S256"]`,
			"authorization_response_iss_parameter_supported": `true`,
			"dpop_signing_alg_values_supported":              `["ES256"]`,
			"protected_resources":                            `["` + issuer + `/.well-known/jmap"]`,
			"muu_dpop_required":                              `true`,
		} {
			got, _ := json.Marshal(as[key])
			if string(got) != want {
				t.Errorf("%s: %s = %s, want %s", host, key, got, want)
			}
		}

		w = fx.get(host, "/.well-known/oauth-protected-resource/.well-known/jmap")
		var pr map[string]any
		if err := json.Unmarshal(w.Body.Bytes(), &pr); err != nil {
			t.Fatal(err)
		}
		if pr["resource"] != issuer+PathWellKnown || pr["dpop_bound_access_tokens_required"] != true {
			t.Errorf("%s: %v", host, pr)
		}
	}
}

// AC 1: an issuer is a host somebody configured, on 443, and nothing a header
// says can add one.
func TestIssuerSetIsClosed(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.BaseURL = "https://door.example.test" })
	paths := []string{oauth.PathServerMetadata, oauth.PathResourceMetadata, oauth.PathAuthorize, PathOAuthStylesheet}
	unknown := fx.get("other.example.test", "/no/such/route")
	for _, host := range []string{
		"other.example.test", "mail.example.test:8443", "mail.example.test.evil.test", "evil.test", "127.0.0.1",
		"", "mail.example.test:80", "mail.example.test@evil.test", "mail.example.test/x",
	} {
		for _, path := range paths {
			r := httptest.NewRequest(http.MethodGet, path, nil)
			r.Host = host
			r.Header.Set("X-Forwarded-Host", oaHost)
			r.Header.Set("Forwarded", "host="+oaHost)
			w := fx.do(r)
			if w.Code != http.StatusNotFound || w.Body.String() != unknown.Body.String() || !sameHeaders(w, unknown) {
				t.Errorf("Host %q, %s: %d %s %v", host, path, w.Code, w.Body, w.Header())
			}
		}
	}
	for host, issuer := range map[string]string{
		oaHost: oaIssuer, "MAIL.example.test": oaIssuer, "mail.example.test:443": oaIssuer,
		"door.example.test": "https://door.example.test",
	} {
		r := httptest.NewRequest(http.MethodGet, oauth.PathServerMetadata, nil)
		r.Host = host
		r.Header.Set("X-Forwarded-Proto", "http")
		if w := fx.do(r); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"issuer":"`+issuer+`"`) {
			t.Errorf("Host %q: %d %s, want the issuer %s", host, w.Code, w.Body, issuer)
		}
	}
}

func sameHeaders(a, b *httptest.ResponseRecorder) bool {
	x, _ := json.Marshal(a.Header())
	y, _ := json.Marshal(b.Header())
	return bytes.Equal(x, y)
}

func TestExternalURLThatCannotBeAnIssuer(t *testing.T) {
	t.Parallel()
	for _, base := range []string{"http://door.example.test", "https://door.example.test:8443"} {
		fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.BaseURL = base })
		if w := fx.get("door.example.test", oauth.PathServerMetadata); w.Code != http.StatusNotFound {
			t.Errorf("%s is an issuer", base)
		}
		if !strings.Contains(fx.logs.String(), "apps cannot sign in at MUU_JMAP_EXTERNAL_URL") {
			t.Errorf("%s: the log does not say so", base)
		}
	}
	auth, _, _, _ := setupAuth(t, func(a *AuthConfig) { a.PerIPFailureBudget = 1 })
	if _, err := New(Config{TrustedProxies: []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}, OAuth: &OAuthConfig{
		Sealer: fakeSealer{}, Store: &fakeOAuthStore{}, ClientKey: make([]byte, 32), TransactionKey: make([]byte, 32),
		Hosts: []string{"https://mail.example.test"},
	}}, auth); err == nil || !strings.Contains(err.Error(), "MUU_OAUTH_HOSTS") {
		t.Errorf("a URL as a host: %v", err)
	}
}

// AC 10: off, every route answers what an unknown one does, and the rest of
// the server is what it was.
func TestOAuthOffIsInvisible(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
		c.OAuth = nil
		c.AllowedOrigins = []string{"*"}
	})
	ask := func(method, path string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, path, nil)
		r.Host = oaHost
		r.Header.Set("Origin", "https://evil.test")
		r.Header.Set("Access-Control-Request-Method", "POST")
		return fx.do(r)
	}
	for _, rt := range fx.srv.routes() {
		if !rt.sameOrigin {
			continue
		}
		for _, method := range []string{rt.method, http.MethodOptions, http.MethodDelete} {
			got, want := ask(method, rt.pattern), ask(method, "/no/such/route")
			if got.Code != http.StatusNotFound || got.Body.String() != want.Body.String() || !sameHeaders(got, want) {
				t.Errorf("%s %s: %d %v", method, rt.pattern, got.Code, got.Header())
			}
		}
	}
	w := fx.get(oaHost, PathWellKnown)
	if got := w.Header().Values("WWW-Authenticate"); len(got) != 1 || !strings.HasPrefix(got[0], "Basic ") {
		t.Errorf("the session's challenge changed: %v", got)
	}
}

// AC 10: no CORS, whatever the JMAP routes allow.
func TestOAuthRoutesHaveNoCORS(t *testing.T) {
	t.Parallel()
	for _, origins := range [][]string{{"*"}, {"https://app.example.test"}} {
		fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.AllowedOrigins = origins })
		n := 0
		for _, rt := range fx.srv.routes() {
			if !rt.sameOrigin {
				continue
			}
			n++
			for _, method := range []string{rt.method, http.MethodOptions} {
				r := httptest.NewRequest(method, rt.pattern, nil)
				r.Host = oaHost
				r.Header.Set("Origin", "https://app.example.test")
				r.Header.Set("Access-Control-Request-Method", rt.method)
				w := fx.do(r)
				for name := range w.Header() {
					if strings.HasPrefix(name, "Access-Control-") {
						t.Errorf("%s %s sent %s", method, rt.pattern, name)
					}
				}
			}
		}
		if n == 0 {
			t.Fatal("no route is marked")
		}
	}
}

// AC 10: whoever serves these paths has to know all of them. The edge, the
// service worker and the development proxy would each answer a path they do not
// know with the webmail's own page.
func TestOAuthRoutesReachMuud(t *testing.T) {
	t.Parallel()
	read := func(path string) string {
		b, err := os.ReadFile(path) // #nosec G304 -- fixed paths
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	list := func(name, text, block string) []string {
		m := regexp.MustCompile(block).FindStringSubmatch(strings.ReplaceAll(text, "\r\n", "\n"))
		if m == nil {
			t.Fatalf("%s: no list of paths", name)
		}
		return regexp.MustCompile(`/[\w./*-]*`).FindAllString(regexp.MustCompile(`(?s)/\*\s.*?\*/`).ReplaceAllString(m[1], ""), -1)
	}
	lists := map[string][]string{
		"sw.js":          list("sw.js", read("../../web/public/sw.js"), `(?s)const BYPASS_PREFIXES = \[(.*?)\];`),
		"vite.config.ts": list("vite.config.ts", read("../../web/vite.config.ts"), `(?s)const apiPaths = \[(.*?)\];`),
	}
	for _, path := range caddyfiles(t) {
		lists[path] = list(path, read(path), `@jmap path (.+)`)
	}
	fx := newOAuthFixture(t, nil)
	for _, rt := range fx.srv.routes() {
		if !rt.sameOrigin {
			continue
		}
		for name, prefixes := range lists {
			if !slices.ContainsFunc(prefixes, func(p string) bool { return strings.HasPrefix(rt.pattern, strings.TrimSuffix(p, "*")) }) {
				t.Errorf("%s does not hand over %s: %v", name, rt.pattern, prefixes)
			}
		}
	}
}

// AC 3: both challenges on the session resource, in an order old clients read,
// and only there (RFC 9728 §3.3).
func TestSessionChallengesTwice(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	got := fx.get(oaHost, PathWellKnown).Header().Values("WWW-Authenticate")
	want := `DPoP algs="ES256", resource_metadata="https://mail.example.test/.well-known/oauth-protected-resource/.well-known/jmap"`
	if len(got) != 2 || !strings.HasPrefix(got[0], "Basic ") || got[1] != want {
		t.Errorf("%q", got)
	}
	r := httptest.NewRequest(http.MethodPost, PathAPI, nil)
	r.Host = oaHost
	if got := fx.do(r).Header().Values("WWW-Authenticate"); len(got) != 1 {
		t.Errorf("another resource: %q", got)
	}
	if got := fx.get("other.example.test", PathWellKnown).Header().Values("WWW-Authenticate"); len(got) != 1 {
		t.Errorf("a host that is no issuer: %q", got)
	}
	// A client that knows only Basic still gets in.
	r = httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
	r.Host = oaHost
	r.SetBasicAuth(oaAna, oaRight)
	if w := fx.do(r); w.Code != http.StatusOK || len(w.Header().Values("WWW-Authenticate")) != 0 {
		t.Errorf("%d %v", w.Code, w.Header())
	}
}

func TestRegistrationOverHTTP(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	w := fx.register(map[string]any{"unknown": 1, "scope": session.ScopeMail + " openid"})
	var got map[string]any
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if w.Code != http.StatusCreated || w.Header().Get("Cache-Control") != "no-store" ||
		got["scope"] != session.ScopeMail || got["dpop_bound_access_tokens"] != true || got["client_id_issued_at"] == nil {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	for _, name := range []string{"client_secret", "client_secret_expires_at", "unknown"} {
		if _, ok := got[name]; ok {
			t.Errorf("the answer has %s", name)
		}
	}

	w = fx.register(map[string]any{"redirect_uris": []string{"https://evil.test/"}})
	if w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"error":"invalid_redirect_uri"`) ||
		!strings.Contains(w.Body.String(), `"muu_code":"redirect_not_allowed"`) {
		t.Errorf("%d %s", w.Code, w.Body)
	}
	if w = fx.register(map[string]any{"client_name": strings.Repeat("x", 9000)}); w.Code != http.StatusBadRequest {
		t.Errorf("a long body: %d", w.Code)
	}
	r := httptest.NewRequest(http.MethodPost, oauth.PathRegister, strings.NewReader("{}"))
	r.Host = oaHost
	r.Header.Set("Content-Type", "text/plain")
	if w = fx.do(r); w.Code != http.StatusBadRequest {
		t.Errorf("another type: %d", w.Code)
	}

	for range registrationsPerMinute {
		w = fx.register(nil)
	}
	if w.Code != http.StatusTooManyRequests || w.Header().Get("Retry-After") == "" ||
		!strings.Contains(w.Body.String(), `"error":"rate_limited"`) {
		t.Errorf("%d %s", w.Code, w.Body)
	}
}

// AC 5: what the page is made of.
func TestSigninPage(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	w := fx.get(oaHost, authorizeURL(fx.clientID(t, oaRedirect), oaIssuer, nil))
	h := w.Header()
	for name, want := range map[string]string{
		"Content-Security-Policy": "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; " +
			"form-action 'self' com.example.muu:; frame-ancestors 'none'; base-uri 'none'",
		"Cache-Control":              "no-store",
		"Referrer-Policy":            "strict-origin",
		"X-Frame-Options":            "DENY",
		"X-Content-Type-Options":     "nosniff",
		"Cross-Origin-Opener-Policy": "same-origin",
		"Content-Type":               "text/html; charset=utf-8",
		"Content-Language":           "es",
	} {
		if got := h.Get(name); got != want {
			t.Errorf("%s: %q, want %q", name, got, want)
		}
	}
	body := w.Body.String()
	for _, want := range []string{
		"Aurora Arquitectura", "Hola, qué bueno verte",
		"Vas a abrir tu correo en «<bdi>Pixel de Ana</bdi>», con una app que se presenta como Muu.",
		"Si no fuiste vos, cerrá esta página.", `value="ana@example.test"`, "Tu dirección", "Contraseña", ">Entrar<",
		"¿Necesitás ayuda?", "usá una contraseña de aplicación con acceso a correo, envío y filtros",
		`href="mailto:help@example.test"`, "Con tecnología de Muu", `<html lang="es">`,
	} {
		if !strings.Contains(body, want) {
			t.Errorf("the page does not say %q", want)
		}
	}
	checkMarkup(t, body)

	cookies := w.Result().Cookies()
	if len(cookies) != 1 {
		t.Fatalf("%d cookies", len(cookies))
	}
	if c := cookies[0]; !strings.HasPrefix(c.Name, "__Host-muu_authz_") || !c.Secure || !c.HttpOnly || c.Path != "/" ||
		c.Domain != "" || c.SameSite != http.SameSiteStrictMode || c.MaxAge != 600 {
		t.Errorf("%+v", c)
	}

	r := httptest.NewRequest(http.MethodGet, authorizeURL(fx.clientID(t, oaRedirect), oaIssuer, url.Values{"device_name": nil}), nil)
	r.Host = oaHost
	r.Header.Set("Accept-Language", "fr, en-GB;q=0.8, es;q=0.5")
	english := fx.do(r).Body.String()
	for _, want := range []string{`<html lang="en">`, "your mail on this phone, with an app that introduces itself as Muu.", "Password", "Need help?"} {
		if !strings.Contains(english, want) {
			t.Errorf("in English the page does not say %q", want)
		}
	}
}

// checkMarkup parses a page and holds it to what no page here may have, and to
// what every form must.
func checkMarkup(t *testing.T, body string) {
	t.Helper()
	doc, err := html.Parse(strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	ids, labels := map[string]bool{}, map[string]bool{}
	var described, inputs []string
	h1 := 0
	for n := range doc.Descendants() {
		if n.Type != html.ElementNode {
			continue
		}
		switch n.Data {
		case "script", "style", "iframe", "object", "embed", "base":
			t.Errorf("the page has a <%s>", n.Data)
		case "h1":
			h1++
		}
		hiddenInput, id := false, ""
		for _, a := range n.Attr {
			switch {
			case a.Key == "style" || strings.HasPrefix(a.Key, "on"):
				t.Errorf("<%s> has %s", n.Data, a.Key)
			case a.Key == "id":
				id = a.Val
				ids[a.Val] = true
			case a.Key == "for":
				labels[a.Val] = true
			case a.Key == "aria-describedby":
				described = append(described, a.Val)
			case a.Key == "type" && a.Val == "hidden":
				hiddenInput = true
			case (a.Key == "src" || a.Key == "href") && strings.Contains(a.Val, "ZgotmplZ"):
				t.Errorf("the template refused %s", a.Key)
			}
		}
		if n.Data == "input" && !hiddenInput {
			inputs = append(inputs, id)
		}
	}
	if h1 != 1 {
		t.Errorf("%d headings", h1)
	}
	for _, id := range inputs {
		if !labels[id] {
			t.Errorf("the field %q has no label", id)
		}
	}
	for _, id := range described {
		if !ids[id] {
			t.Errorf("a field is described by %q, which is not there", id)
		}
	}
}

// Whatever an app calls itself, it is text.
func TestHostileNamesAreText(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	w := fx.register(map[string]any{"client_name": `</p><script>x</script>`, "redirect_uris": []string{"org.example.other:/cb"}})
	var got struct {
		ID string `json:"client_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	w = fx.get(oaHost, authorizeURL(got.ID, oaIssuer, url.Values{
		"redirect_uri": {"org.example.other:/cb"},
		"device_name":  {`"><img src=x onerror=y>`}, "login_hint": {`"><script>z</script>`},
	}))
	if w.Code != http.StatusOK {
		t.Fatal(w.Code)
	}
	checkMarkup(t, w.Body.String())
}

// AC 5: two sign-ins open at once.
func TestTwoSigninsDoNotCollide(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	first, second := fx.open(t), fx.open(t)
	jar := slices.Concat(first.cookies, second.cookies)
	first.cookies, second.cookies = jar, jar
	for i, p := range []openedPage{first, second} {
		if w := fx.do(submission(p, oaAna, oaRight)); w.Code != http.StatusSeeOther {
			t.Errorf("page %d: %d %s", i, w.Code, codeOf(w))
		}
	}
	// And one page's cookie is not the other's.
	first.cookies = []*http.Cookie{{Name: first.cookies[0].Name, Value: second.cookies[1].Value}}
	if w := fx.do(submission(first, oaAna, oaRight)); codeOf(w) != signinExpired {
		t.Errorf("%d %s", w.Code, codeOf(w))
	}
}

// What a browser does, over TLS, with a cookie jar and no help.
func TestSignInAsABrowserWould(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	ts := httptest.NewTLSServer(fx.h)
	defer ts.Close()
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatal(err)
	}
	browser := ts.Client()
	transport, ok := browser.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("%T", browser.Transport)
	}
	transport.TLSClientConfig.ServerName = "example.com" // the test certificate's
	transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		return (&net.Dialer{}).DialContext(ctx, network, ts.Listener.Addr().String())
	}
	browser.Jar = jar
	browser.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

	send := func(method, target string, form url.Values) (int, http.Header, string) {
		t.Helper()
		var body io.Reader
		if form != nil {
			body = strings.NewReader(form.Encode())
		}
		r, err := http.NewRequestWithContext(context.Background(), method, target, body)
		if err != nil {
			t.Fatal(err)
		}
		if form != nil {
			r.Header.Set("Content-Type", "application/x-www-form-urlencoded")
			r.Header.Set("Origin", oaIssuer)
			r.Header.Set("Sec-Fetch-Site", "same-origin")
		}
		resp, err := browser.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = resp.Body.Close() }()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp.StatusCode, resp.Header, string(b)
	}

	status, _, page := send(http.MethodGet, oaIssuer+authorizeURL(fx.clientID(t, oaRedirect), oaIssuer, nil), nil)
	css := regexp.MustCompile(`href="(/oauth/signin\.css[^"]+)"`).FindStringSubmatch(page)
	if status != http.StatusOK || css == nil {
		t.Fatalf("%d %s", status, page)
	}
	if status, h, sheet := send(http.MethodGet, oaIssuer+css[1], nil); status != http.StatusOK ||
		!strings.HasPrefix(h.Get("Content-Type"), "text/css") || !strings.Contains(sheet, "--accent:#a63d0c") {
		t.Errorf("the stylesheet: %d %.200s", status, sheet)
	}

	// Wrong once, right the second time, on the same page.
	form := func(page, password string) url.Values {
		return url.Values{"txn": {hidden(t, page)}, "username": {oaAna}, "password": {password}} // secret-guard:allow
	}
	status, _, page = send(http.MethodPost, oaIssuer+oauth.PathAuthorize, form(page, rand.Text()))
	if status != http.StatusForbidden || !strings.Contains(page, "Dirección o contraseña incorrectas.") ||
		!strings.Contains(page, `value="ana@example.test"`) {
		t.Fatalf("%d %s", status, page)
	}
	checkMarkup(t, page)
	fx.clock.Advance(10 * time.Second) // the lockout of one failure
	status, header, _ := send(http.MethodPost, oaIssuer+oauth.PathAuthorize, form(page, oaRight))
	if status != http.StatusSeeOther {
		t.Fatalf("%d", status)
	}
	location := header.Get("Location")
	if !strings.HasPrefix(location, oaRedirect+"?") {
		t.Fatalf("sent to %s", location)
	}
	back, err := url.Parse(location)
	if err != nil {
		t.Fatal(err)
	}
	q := back.Query()
	if len(q) != 3 || q.Get("state") != "xK2" || q.Get("iss") != oaIssuer || len(q.Get("code")) != 43 {
		t.Errorf("the answer is %v", q)
	}
	if u, _ := url.Parse(oaIssuer + "/"); len(jar.Cookies(u)) != 0 {
		t.Error("the page's cookie outlived it")
	}

	if len(fx.store.codes) != 1 {
		t.Fatalf("%d codes", len(fx.store.codes))
	}
	c := fx.store.codes[0]
	if !bytes.Equal(c.Hash, oauth.CodeHash(q.Get("code"))) || c.AccountID != 7 || c.Host != oaHost ||
		c.RedirectURI != oaRedirect || c.CodeChallenge != oaChallenge || c.DPoPJKT != oaThumbprint || len(c.ClientHash) != 32 ||
		!slices.Equal(c.Scopes, oauth.Scopes) || c.Authn != store.AuthnMailboxPassword || c.AppPasswordID != 0 ||
		c.PasswordMarker != "marker-1" || c.DeviceName != "Pixel de Ana" || c.DevicePlatform != "android" ||
		c.ExpiresAt.Sub(c.CreatedAt) != 10*time.Minute {
		t.Errorf("%+v", c)
	}
	if strings.Contains(fx.logs.String(), oaRight) || strings.Contains(fx.logs.String(), q.Get("code")) {
		t.Error("the log has the password or the code")
	}
}

// AC 7.
func TestAuthorizeCSRF(t *testing.T) {
	t.Parallel()
	for name, forge := range map[string]func(fx *oauthFixture, p openedPage, r *http.Request){
		"no cookie": func(_ *oauthFixture, _ openedPage, r *http.Request) { r.Header.Del("Cookie") },
		"another's cookie": func(_ *oauthFixture, p openedPage, r *http.Request) {
			r.Header.Set("Cookie", p.cookies[0].Name+"=AAAA")
		},
		"two cookies":    func(_ *oauthFixture, p openedPage, r *http.Request) { r.AddCookie(p.cookies[0]) },
		"no origin":      func(_ *oauthFixture, _ openedPage, r *http.Request) { r.Header.Del("Origin") },
		"a null origin":  func(_ *oauthFixture, _ openedPage, r *http.Request) { r.Header.Set("Origin", "null") },
		"another origin": func(_ *oauthFixture, _ openedPage, r *http.Request) { r.Header.Set("Origin", "https://evil.test") },
		"another door": func(_ *oauthFixture, _ openedPage, r *http.Request) {
			r.Host = "webmail.example.test"
			r.Header.Set("Origin", "https://webmail.example.test")
		},
		"a subdomain":     func(_ *oauthFixture, _ openedPage, r *http.Request) { r.Header.Set("Sec-Fetch-Site", "same-site") },
		"cross-site":      func(_ *oauthFixture, _ openedPage, r *http.Request) { r.Header.Set("Sec-Fetch-Site", "cross-site") },
		"an expired page": func(fx *oauthFixture, _ openedPage, _ *http.Request) { fx.clock.Advance(oauth.TransactionTTL) },
		"JSON":            func(_ *oauthFixture, _ openedPage, r *http.Request) { r.Header.Set("Content-Type", "application/json") },
		"a password in query": func(_ *oauthFixture, p openedPage, r *http.Request) {
			r.URL.RawQuery = url.Values{"txn": {p.txn}, "username": {oaAna}, "password": {oaRight}}.Encode() // secret-guard:allow
			r.Body, r.ContentLength = http.NoBody, 0
		},
		"a forged page": func(_ *oauthFixture, p openedPage, r *http.Request) {
			body := url.Values{"txn": {p.txn[:len(p.txn)-1] + "_"}, "username": {oaAna}, "password": {oaRight}}.Encode() // secret-guard:allow
			r.Body, r.ContentLength = io.NopCloser(strings.NewReader(body)), int64(len(body))
		},
		"two addresses": func(_ *oauthFixture, p openedPage, r *http.Request) {
			body := url.Values{"txn": {p.txn}, "username": {oaAna, oaNobody}, "password": {oaRight}}.Encode() // secret-guard:allow
			r.Body, r.ContentLength = io.NopCloser(strings.NewReader(body)), int64(len(body))
		},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fx := newOAuthFixture(t, nil)
			p := fx.open(t)
			r := submission(p, oaAna, oaRight)
			forge(fx, p, r)
			w := fx.do(r)
			if w.Code != http.StatusBadRequest || codeOf(w) != signinExpired || w.Header().Get("Location") != "" {
				t.Errorf("%d %s", w.Code, codeOf(w))
			}
			if n := fx.dovecot.logins(); n != 0 || len(fx.store.codes) != 0 {
				t.Errorf("%d LOGINs and %d codes", n, len(fx.store.codes))
			}
			// Only a page this server issued to this browser may name a way back.
			if back := strings.Contains(w.Body.String(), "com.example.muu:"); back != (name == "an expired page") {
				t.Errorf("a way back to the app: %t", back)
			}
		})
	}
}

// AC 2, 9 and RFC 9700 §4.11.2: a bad request is explained here, and leads to
// the app only if the person asks. Without an app it leads nowhere.
func TestBadRequestsDoNotRedirect(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	id := fx.clientID(t, oaRedirect)
	for name, tc := range map[string]struct {
		change url.Values
		back   string
	}{
		"a repeated parameter": {url.Values{"scope": {session.ScopeMail, session.ScopeMail}}, "invalid_request"},
		"another resource":     {url.Values{"resource": {oaIssuer}}, "invalid_target"},
		"an unknown scope":     {url.Values{"scope": {"root"}}, "invalid_scope"},
		"no PKCE":              {url.Values{"code_challenge": nil}, "invalid_request"},
		"another redirect":     {url.Values{"redirect_uri": {"com.evil.app:/pay"}}, ""},
		"a web redirect":       {url.Values{"redirect_uri": {"https://evil.test/"}}, ""},
		"another client":       {url.Values{"client_id": {"mc1_AAAA"}}, ""},
	} {
		w := fx.get(oaHost, authorizeURL(id, oaIssuer, tc.change))
		if w.Code != http.StatusBadRequest || codeOf(w) != signinClientInvalid || w.Header().Get("Location") != "" ||
			len(w.Result().Cookies()) != 0 {
			t.Errorf("%s: %d %v", name, w.Code, w.Header())
		}
		body := html.UnescapeString(w.Body.String())
		want := oaRedirect + "?error=" + tc.back + "&iss=https%3A%2F%2Fmail.example.test&state=xK2"
		if tc.back != "" && !strings.Contains(body, want) {
			t.Errorf("%s: no way back with %s:\n%s", name, tc.back, body)
		}
		if tc.back == "" && (strings.Contains(body, "evil") || strings.Contains(body, "Volver a la app")) {
			t.Errorf("%s: offers a way back", name)
		}
		checkMarkup(t, w.Body.String())
	}
}

// AC 6 and 5: one refusal, to the byte, for what must not be told apart.
func TestFailuresLookTheSame(t *testing.T) {
	t.Parallel()
	var want string
	for i, address := range []string{oaAna, oaNobody, "bob@elsewhere.test"} {
		fx := newOAuthFixture(t, nil)
		p := fx.open(t)
		w := fx.do(submission(p, address, rand.Text()))
		if w.Code != http.StatusForbidden || codeOf(w) != signinInvalid || w.Header().Get("Retry-After") != "" {
			t.Fatalf("%s: %d %s", address, w.Code, codeOf(w))
		}
		body := strings.ReplaceAll(strings.ReplaceAll(w.Body.String(), p.txn, "TXN"), address, "ADDRESS")
		if i == 0 {
			want = body
		} else if body != want {
			t.Errorf("%s: another page:\n%s\nwant\n%s", address, body, want)
		}
		if n := fx.dovecot.logins(); n != map[bool]int{true: 1, false: 0}[i == 0] {
			t.Errorf("%s: %d LOGINs", address, n)
		}
	}
	// Not an address at all: the same refusal, without echoing what it was.
	for _, address := range []string{"", "ana", strings.Repeat("a", 4000) + "@example.test", "ana@example.test\x00"} {
		fx := newOAuthFixture(t, nil)
		if w := fx.submit(t, address, rand.Text()); w.Code != http.StatusForbidden || codeOf(w) != signinInvalid || fx.dovecot.logins() != 0 {
			t.Errorf("%.20q: %d %s", address, w.Code, codeOf(w))
		}
	}
}

func TestUnprovisionedNeverReachesDovecot(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	// Even with a password Dovecot would accept.
	if w := fx.submit(t, oaNobody, oaRight); codeOf(w) != signinInvalid || fx.dovecot.logins() != 0 {
		t.Errorf("%s after %d LOGINs", codeOf(w), fx.dovecot.logins())
	}
}

// AC 6: every failure takes the same, however long its cause did.
func TestSignInFailuresShareTheFloor(t *testing.T) {
	t.Parallel()
	for name, arrange := range map[string]func(*oauthFixture) (address, password string){
		"wrong password": func(fx *oauthFixture) (string, string) {
			fx.dovecot.takes = func() { fx.clock.Advance(2 * time.Second) }
			return oaAna, rand.Text()
		},
		"no such mailbox": func(*oauthFixture) (string, string) { return oaNobody, rand.Text() },
		"not an address":  func(*oauthFixture) (string, string) { return "x", rand.Text() },
		"suspended": func(fx *oauthFixture) (string, string) {
			a := anaAccount()
			a.Suspended = true
			fx.dir.put(a)
			return oaAna, oaRight
		},
		"store down": func(fx *oauthFixture) (string, string) {
			fx.dir.err = errors.New("down")
			return oaAna, oaRight
		},
	} {
		fx := newOAuthFixture(t, nil)
		address, password := arrange(fx)
		p := fx.open(t)
		before := fx.clock.Now()
		w := fx.do(submission(p, address, password))
		if w.Code == http.StatusSeeOther {
			t.Fatalf("%s: signed in", name)
		}
		if took := fx.clock.Now().Sub(before); took != DefaultFailureFloor {
			t.Errorf("%s took %s, want %s", name, took, DefaultFailureFloor)
		}
		if len(fx.counter.exceeded) != 0 {
			t.Errorf("%s counted as over the floor", name)
		}
	}
	// Slower than the floor cannot be hidden, only counted.
	fx := newOAuthFixture(t, nil)
	fx.dovecot.takes = func() { fx.clock.Advance(DefaultFailureFloor + time.Second) }
	fx.submit(t, oaAna, rand.Text())
	if !slices.Equal(fx.counter.exceeded, []string{"authorize"}) {
		t.Errorf("%v counted over the floor", fx.counter.exceeded)
	}
}

// AC 6: a mailbox that does not exist costs what a wrong password costs, in the
// global budget, in the share of the address, and in the lockout; for Basic
// too, which shares the first.
func TestUnprovisionedChargesGlobalBudget(t *testing.T) {
	t.Parallel()
	type attempt struct {
		status int
		code   string
	}
	drain := func(address string, budget, share int) (out []attempt) {
		fx := newOAuthFixture(t, func(_ *Config, a *AuthConfig) {
			a.GlobalFailureBudget, a.PerIPFailureBudget = budget, share
			a.LockoutBase = time.Nanosecond
		})
		for range 4 {
			w := fx.do(fromIP(submission(fx.open(t), address, rand.Text()), "198.51.100.9"))
			out = append(out, attempt{w.Code, codeOf(w)})
			fx.clock.Advance(time.Second) // past the lockout, which is not under test
		}
		// And whether anyone else still gets in.
		w := fx.do(fromIP(submission(fx.open(t), oaAna, oaRight), "198.51.100.10"))
		return append(out, attempt{w.Code, codeOf(w)})
	}
	for name, limits := range map[string][2]int{"global": {3, 100}, "share": {100, 3}} {
		served, ghost := drain(oaAna, limits[0], limits[1]), drain(oaNobody, limits[0], limits[1])
		if !slices.Equal(served, ghost) {
			t.Errorf("%s: a real mailbox answers %v and one that is not there %v", name, served, ghost)
		}
		if served[3].code != signinRateLimited {
			t.Errorf("%s: the budget did not run out: %v", name, served)
		}
		if want := map[string]int{"global": http.StatusTooManyRequests, "share": http.StatusSeeOther}[name]; served[4].status != want {
			t.Errorf("%s: somebody else gets %v", name, served[4])
		}
	}

	fx := newOAuthFixture(t, func(_ *Config, a *AuthConfig) { a.GlobalFailureBudget = 2 })
	for i, want := range []int{401, 401, 429} {
		r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
		r.SetBasicAuth("ghost"+string(rune('a'+i))+"@example.test", rand.Text())
		if w := fx.do(r); w.Code != want {
			t.Errorf("Basic, guess %d: %d, want %d", i, w.Code, want)
		}
	}
}

// The budgets are taken before anything is looked up. Taken afterwards, a
// second attempt sent at the same time would tell whether the first went to
// Dovecot.
func TestFailuresAreChargedUpFront(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(_ *Config, a *AuthConfig) { a.GlobalFailureBudget = 1 })
	inside, release := make(chan struct{}), make(chan struct{})
	fx.dovecot.script = []func(bool) (bool, error){func(bool) (bool, error) { close(inside); <-release; return false, nil }}
	first, second := fx.open(t), fx.open(t)
	done := make(chan struct{})
	go func() {
		defer close(done)
		fx.do(submission(first, oaAna, rand.Text()))
	}()
	<-inside
	if w := fx.do(submission(second, oaNobody, rand.Text())); codeOf(w) != signinRateLimited {
		t.Errorf("an attempt during a LOGIN: %s", codeOf(w))
	}
	close(release)
	<-done
}

// A double tap: the second submission waits for the first and is judged after
// it, whether or not the mailbox exists.
func TestAttemptsForOneMailboxTakeTurns(t *testing.T) {
	t.Parallel()
	for _, address := range []string{oaAna, oaNobody} {
		fx := newOAuthFixture(t, func(_ *Config, a *AuthConfig) {
			a.sleep = func(time.Duration) { time.Sleep(20 * time.Millisecond) }
		})
		pages := []openedPage{fx.open(t), fx.open(t), fx.open(t)}
		wrong := rand.Text()
		codes := make([]string, len(pages))
		var wg sync.WaitGroup
		for i, p := range pages {
			wg.Go(func() { codes[i] = codeOf(fx.do(submission(p, address, wrong))) })
		}
		wg.Wait()
		slices.Sort(codes)
		if !slices.Equal(codes, []string{signinInvalid, signinRateLimited, signinRateLimited}) {
			t.Errorf("%s: %v, want one refusal and the lockout it left", address, codes)
		}
	}
}

// With Dovecot down, both kinds of mailbox get the same page.
func TestAnOutageDoesNotTellMailboxesApart(t *testing.T) {
	t.Parallel()
	for _, address := range []string{oaAna, oaNobody} {
		fx := newOAuthFixture(t, nil)
		fx.dovecot.down = true
		w := fx.submit(t, address, oaRight)
		if w.Code != http.StatusServiceUnavailable || codeOf(w) != signinBackend {
			t.Errorf("%s: %d %s", address, w.Code, codeOf(w))
		}
		// Nothing was learned, so nothing is held against anyone.
		fx.dovecot.down = false
		if w := fx.submit(t, oaAna, oaRight); w.Code != http.StatusSeeOther {
			t.Errorf("%s: afterwards %d %s", address, w.Code, codeOf(w))
		}
	}
}

// AC 8: the table of §5.5.
func TestAfterACorrectPassword(t *testing.T) {
	t.Parallel()
	appPassword := func(sufficient bool) authn.Evidence {
		return authn.Evidence{Classification: authn.Classification{Kind: authn.AppPassword, AppPasswordID: 3, Sufficient: sufficient}}
	}
	account := func(change func(*store.Account)) func(*oauthFixture) {
		return func(fx *oauthFixture) {
			a := anaAccount()
			change(&a)
			fx.dir.put(a)
		}
	}
	now := time.Now()
	for name, tc := range map[string]struct {
		arrange func(*oauthFixture)
		status  int
		code    string
		says    string
		result  string
	}{
		"read only":       {account(func(a *store.Account) { a.ReadOnly = true }), 303, "", "", "ok"},
		"an app password": {func(fx *oauthFixture) { fx.api.ev = appPassword(true) }, 303, "", "", "ok"},
		"one that is not enough": {func(fx *oauthFixture) { fx.api.ev = appPassword(false) }, 403, signinAppPasswordScope,
			"Creá una con acceso a correo, envío y filtros.", "app_password"},
		"not to be told": {func(fx *oauthFixture) { fx.api.ev = authn.Evidence{} }, 503, signinUnverifiable,
			"No pudimos comprobar tu ingreso.", "unverifiable"},
		"the classifier busy": {func(fx *oauthFixture) { fx.api.err = authn.ErrBusy }, 503, signinBackend, "", "backend"},
		"suspended": {account(func(a *store.Account) { a.Suspended, a.State = true, store.AccountDisabled }), 403,
			signinSuspended, "Tu casilla está suspendida.", "account"},
		"disabled": {account(func(a *store.Account) { a.State = store.AccountDisabled }), 403, signinDisabled, "", "account"},
		"deleting": {account(func(a *store.Account) { a.DeletingSince = &now }), 403, signinDeleting, "", "account"},
		"credential revoked": {account(func(a *store.Account) { a.CredentialState = store.CredentialRevoked }), 403,
			signinCredentialRevoked, "Muu perdió el acceso a tu casilla.", "account"},
		"another door": {func(fx *oauthFixture) {
			writeBrandFile(t, fx.brand, "mail.example.org", branding.File{Name: "Other", Domains: []string{"example.org"}})
			a := anaAccount()
			a.Email = "bob@example.org"
			fx.dir.put(a)
			fx.srv.branding.invalidate(oaHost)
		}, 403, signinWrongHost, `<a href="https://mail.example.org/" rel="noreferrer">Ir a mail.example.org</a>`, "account"},
		"twenty devices": {func(fx *oauthFixture) { fx.store.devices = 20 }, 403, signinTooManyDevices, "", "account"},
		"nineteen":       {func(fx *oauthFixture) { fx.store.devices = 19 }, 303, "", "", "ok"},
		"the store down": {func(fx *oauthFixture) { fx.store.err = errors.New("down") }, 503, signinBackend, "", "backend"},
	} {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			fx := newOAuthFixture(t, nil)
			tc.arrange(fx)
			address := oaAna
			if tc.code == signinWrongHost {
				address = "bob@example.org"
			}
			w := fx.submit(t, address, oaRight)
			if w.Code != tc.status || codeOf(w) != tc.code || !strings.Contains(w.Body.String(), tc.says) {
				t.Fatalf("%d %s\n%s", w.Code, codeOf(w), w.Body)
			}
			if !slices.Equal(fx.counter.results, []string{tc.result}) {
				t.Errorf("counted %v, want %s", fx.counter.results, tc.result)
			}
			if tc.status == http.StatusSeeOther {
				return
			}
			checkMarkup(t, w.Body.String())
			if len(fx.store.codes) != 0 {
				t.Error("a code was issued")
			}
			// The app learns that there is no code, not why (§5.5).
			body := html.UnescapeString(w.Body.String())
			if back := strings.Contains(body, oaRedirect+"?error=access_denied&iss="); back == keepsForm(tc.code) {
				t.Errorf("a way back: %t, with the form on the page: %t", back, keepsForm(tc.code))
			}
			// None of them is a wrong password: no lockout, no budget.
			if wait := fx.srv.auth.lockout.lockedFor("192.0.2.1|" + address); wait != 0 {
				t.Errorf("locked out for %s", wait)
			}
		})
	}
}

// What each way of signing in is worth, in the code.
func TestCodeCarriesOnlyWhatTheSecretIsWorth(t *testing.T) {
	t.Parallel()
	limited := []string{session.ScopeMail, session.ScopePush}
	for name, tc := range map[string]struct {
		ev       authn.Evidence
		unlocked bool
		authn    string
		scopes   []string
		id       int64
	}{
		"mailbox password": {authn.Evidence{Classification: authn.Classification{Kind: authn.MailboxPassword}}, false, // secret-guard:allow
			store.AuthnMailboxPassword, oauth.Scopes, 0},
		"app password": {authn.Evidence{Classification: authn.Classification{Kind: authn.AppPassword, AppPasswordID: 3, Sufficient: true}}, false, // secret-guard:allow
			store.AuthnAppPassword, limited, 3},
		"unverifiable, allowed": {authn.Evidence{}, true, store.AuthnUnverified, limited, 0},
	} {
		fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.LimitUnverified = tc.unlocked })
		fx.api.ev = tc.ev
		if w := fx.submit(t, oaAna, oaRight); w.Code != http.StatusSeeOther {
			t.Errorf("%s: %d %s", name, w.Code, codeOf(w))
			continue
		}
		if c := fx.store.codes[0]; c.Authn != tc.authn || !slices.Equal(c.Scopes, tc.scopes) || c.AppPasswordID != tc.id {
			t.Errorf("%s: %+v", name, c)
		}
	}
	// Without an API key nothing can be told apart.
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.Classifier = nil })
	if w := fx.submit(t, oaAna, oaRight); codeOf(w) != signinUnverifiable {
		t.Errorf("without a classifier: %d %s", w.Code, codeOf(w))
	}
}

// AC 11. Dovecot accepting a password once, out of an expired cache entry while
// Mailcow's backend was failing, is not enough.
func TestExpiredCacheEntryNeedsBothLogins(t *testing.T) {
	t.Parallel()
	yes := func(bool) (bool, error) { return true, nil }
	for name, second := range map[string]func(bool) (bool, error){
		"the backend came back": func(bool) (bool, error) { return false, nil },
		"the backend went away": func(bool) (bool, error) { return false, errors.New("timeout") },
	} {
		for _, limited := range []bool{false, true} {
			fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.LimitUnverified = limited })
			fx.dovecot.script = []func(bool) (bool, error){yes, second}
			w := fx.submit(t, oaAna, rand.Text())
			if codeOf(w) != signinUnverifiable || len(fx.store.codes) != 0 {
				t.Errorf("%s: %d %s, %d codes", name, w.Code, codeOf(w), len(fx.store.codes))
			}
		}
	}
	fx := newOAuthFixture(t, nil)
	if w := fx.submit(t, oaAna, oaRight); w.Code != http.StatusSeeOther {
		t.Fatal(w.Code)
	}
	if want := []string{"login", "api", "login"}; !slices.Equal(fx.events, want) {
		t.Errorf("%v, want %v", fx.events, want)
	}
}

func TestRecentPasswordChangeGivesLimitedSession(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	fx.api.ev.RecentPassword = true
	if w := fx.submit(t, oaAna, oaRight); w.Code != http.StatusSeeOther {
		t.Fatalf("%d %s", w.Code, codeOf(w))
	}
	if c := fx.store.codes[0]; c.Authn != store.AuthnUnverified || slices.Contains(c.Scopes, session.ScopeDevices) || c.PasswordMarker != "marker-1" {
		t.Errorf("%+v", c)
	}
}

func TestMarkerIsReadBetweenTheLogins(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	fx.api.after = func(f *fakeExaminer) { f.ev.PasswordMarker = "marker-2" } // secret-guard:allow
	if w := fx.submit(t, oaAna, oaRight); w.Code != http.StatusSeeOther {
		t.Fatalf("%d %s", w.Code, codeOf(w))
	}
	if got := fx.store.codes[0].PasswordMarker; got != "marker-1" {
		t.Errorf("the code carries %q: a change during the sign-in would count as already known", got)
	}
}

// §5.19-2: correct sign-ins have a limit of their own.
func TestCorrectSignInsAreLimited(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	for i := range signinsPerAccount {
		if w := fx.submit(t, oaAna, oaRight); w.Code != http.StatusSeeOther {
			t.Fatalf("sign-in %d: %d %s", i, w.Code, codeOf(w))
		}
	}
	examined := len(fx.events)
	w := fx.submit(t, oaAna, oaRight)
	if w.Code != http.StatusTooManyRequests || codeOf(w) != signinRateLimited || w.Header().Get("Retry-After") == "" {
		t.Errorf("%d %s", w.Code, codeOf(w))
	}
	if got := fx.events[examined:]; !slices.Equal(got, []string{"login"}) {
		t.Errorf("one more sign-in still cost %v", got)
	}
}

// A code never leaves without its row, and a page is told apart from a client
// that hung up.
func TestHangingUpDoesNotCutTheAttemptShort(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	p := fx.open(t)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	before := fx.clock.Now()
	fx.do(submission(p, oaAna, rand.Text()).WithContext(ctx))
	if fx.clock.Now().Sub(before) != DefaultFailureFloor || fx.srv.auth.lockout.lockedFor("192.0.2.1|"+oaAna) == 0 {
		t.Error("a canceled attempt left early or was not counted")
	}
}

// Nothing typed here is written anywhere, not even when the code breaks.
func TestThePasswordIsNeverWritten(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	typed := rand.Text()
	fx.dovecot.script = []func(bool) (bool, error){func(bool) (bool, error) { panic("LOGIN " + typed) }}
	w := fx.submit(t, oaAna, typed)
	if w.Code != http.StatusServiceUnavailable || codeOf(w) != signinBackend {
		t.Errorf("%d %s", w.Code, codeOf(w))
	}
	if strings.Contains(w.Body.String(), typed) {
		t.Error("the page repeats the password")
	}
	if logs := fx.logs.String(); strings.Contains(logs, typed) || !strings.Contains(logs, "panic while signing in") {
		t.Errorf("the log of the panic:\n%s", logs)
	}
	// People also type it in the wrong field.
	fx = newOAuthFixture(t, nil)
	fx.submit(t, typed, "x")
	fx.submit(t, oaAna, typed)
	if logs := fx.logs.String(); strings.Contains(logs, typed) || strings.Contains(logs, "login_hint") {
		t.Errorf("the log has what was typed:\n%s", logs)
	}
}

// A redirect to an IPv6 loopback cannot be named in form-action, so the browser
// would block it; the person follows a link instead.
func TestIPv6LoopbackGoesBackByLink(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.AllowLoopback = true })
	id := fx.clientID(t, "http://[::1]/cb")
	w := fx.get(oaHost, authorizeURL(id, oaIssuer, url.Values{"redirect_uri": {"http://[::1]:49152/cb"}}))
	if got := w.Header().Get("Content-Security-Policy"); !strings.Contains(got, "form-action 'self';") {
		t.Errorf("%s", got)
	}
	p := openedPage{txn: hidden(t, w.Body.String()), cookies: w.Result().Cookies()}
	w = fx.do(submission(p, oaAna, oaRight))
	if w.Code != http.StatusOK || !strings.Contains(html.UnescapeString(w.Body.String()), `href="http://[::1]:49152/cb?code=`) {
		t.Errorf("%d %s", w.Code, w.Body)
	}
}

func TestSigninLanguage(t *testing.T) {
	t.Parallel()
	for header, want := range map[string]string{
		"": "es", "es-AR": "es", "en": "en", "en-US,en;q=0.9,es;q=0.8": "en", "fr-FR": "es",
		"es;q=0.1, en;q=0.2": "en", "en;q=0": "es", "en;q=x": "es", "*": "es", "EN-gb": "en",
	} {
		if got := signinLanguage(header); got != want {
			t.Errorf("%q: %s, want %s", header, got, want)
		}
	}
}

func TestSigninTextsAreComplete(t *testing.T) {
	t.Parallel()
	for lang := range signinTexts {
		for code, m := range signinMessages[defaultSigninLanguage] {
			if got := signinMessages[lang][code]; (got.What == "") != (m.What == "") || (got.Then == "") != (m.Then == "") {
				t.Errorf("%s: %s is %+v", lang, code, got)
			}
		}
		if len(signinMessages[lang]) != len(signinMessages[defaultSigninLanguage]) {
			t.Errorf("%s has %d messages", lang, len(signinMessages[lang]))
		}
	}
}

// Every pair of colors the page puts together can be read, whatever the brand.
func TestSigninColorsAreReadable(t *testing.T) {
	t.Parallel()
	primaries := []string{"#000000", "#ffffff", "#111418", "#a63d0c", "#bfffe0", "#ffff00", "#0000ff", "#808080", "#767676", "#f00", "#ff6600", "#123456"}
	for _, primary := range primaries {
		for _, on := range []string{"#ffffff", "#000000", primary} {
			for _, splash := range [][2]string{{"", ""}, {"#ffffff", "#000000"}, {"#808080", "#7f7f7f"}, {"#ffffff", "#e6e9ee"}} {
				doc := Branding{Colors: BrandingColors{Primary: primary, OnPrimary: on, SplashFrom: splash[0], SplashTo: splash[1]}}
				if splash[0] == "" {
					doc.Colors.SplashFrom, doc.Colors.SplashTo = branding.DeriveSplashColors(primary)
				}
				light, dark := signinPalettes(doc)
				for _, p := range []signinPalette{light, dark} {
					for name, pair := range map[string][2]string{
						"accent": {p.accent, p.surface}, "accent on canvas": {p.accent, p.canvas}, "button": {p.onButton, p.button},
						"header": {p.heroInk, p.heroFrom}, "header end": {p.heroInk, p.heroTo}, "text": {p.text, p.surface},
						"muted": {p.muted, p.surface}, "error": {p.error, p.surface},
					} {
						if c := contrast(pair[0], pair[1]); c < 4.5 {
							t.Errorf("%s %s, %s: %s on %s is %.2f:1", primary, p.scheme, name, pair[0], pair[1], c)
						}
					}
					if c := contrast(p.border, p.surface); c < 3 {
						t.Errorf("%s: the edge of a field is %.2f:1", p.scheme, c)
					}
				}
			}
		}
	}
	// A color that can be read already is the customer's, untouched.
	if light, dark := signinPalettes(Branding{Colors: BrandingColors{Primary: "#a63d0c", OnPrimary: "#ffffff", SplashFrom: "#a63d0c", SplashTo: "#6d2607"}}); light.accent != "#a63d0c" || dark.button != "#a63d0c" || light.onButton != "#ffffff" {
		t.Errorf("%+v", light)
	}
}

// The header shows the brand's own picture, on a ground it can be seen on.
func TestSigninHeaderShowsTheBrand(t *testing.T) {
	t.Parallel()
	picture := func(w, h int, c color.Color) []byte {
		img := image.NewNRGBA(image.Rect(0, 0, w, h))
		for i := range w * h {
			img.Set(i%w, i/w, c)
		}
		var b bytes.Buffer
		if err := png.Encode(&b, img); err != nil {
			t.Fatal(err)
		}
		return b.Bytes()
	}
	assets := map[string][]byte{
		"icon.png": picture(64, 64, color.White), "dark-icon.png": picture(64, 64, color.Black),
		"logo.png": picture(300, 60, color.Black), "logo-dark.png": picture(300, 60, color.White),
	}
	for name, tc := range map[string]struct {
		doc  map[string]any
		want signinBrand
	}{
		"a light icon":     {map[string]any{"icon": "icon.png", "logo": "logo.png"}, signinBrand{Logo: "icon.png", Plate: "tint"}},
		"a dark icon":      {map[string]any{"icon": "dark-icon.png"}, signinBrand{Logo: "dark-icon.png", Plate: "light"}},
		"a dark wordmark":  {map[string]any{"logo": "logo.png"}, signinBrand{Logo: "logo.png", Plate: "light", Wide: true}},
		"one for the dark": {map[string]any{"logo": "logo.png", "logoDark": "logo-dark.png"}, signinBrand{Logo: "logo-dark.png", Wide: true}},
		"nothing":          {map[string]any{}, signinBrand{}},
	} {
		root := t.TempDir()
		tc.doc["name"], tc.doc["colors"] = "Aurora", map[string]any{"primary": "#a63d0c"}
		writeBrand(t, root, oaHost, tc.doc, assets)
		var brands signinBrands
		got := brands.of(oaHost, newBrandingStore(root, slog.New(slog.DiscardHandler), nil))
		if tc.want.Logo != "" {
			tc.want.Logo = "/branding/assets/" + oaHost + "/" + tc.want.Logo
		}
		if got.Logo != tc.want.Logo || got.Plate != tc.want.Plate || got.Wide != tc.want.Wide || got.Default {
			t.Errorf("%s: %+v, want %+v", name, got, tc.want)
		}
	}
}

// Mailcow failing to check passwords is not anybody's
// wrong password, on either way in, and does not say which mailboxes exist.
func TestTemporaryFailureIsNotAWrongPassword(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(_ *Config, a *AuthConfig) { a.GlobalFailureBudget, a.PerIPFailureBudget = 1, 1 })
	basic := func(address string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
		r.Host = oaHost
		r.SetBasicAuth(address, rand.Text())
		return fx.do(r)
	}
	unavailable := func(bool) (bool, error) {
		return false, fmt.Errorf("%w: %w", imap.ErrAuthUnavailable, imap.ErrAuthTemporary)
	}
	fx.dovecot.script = []func(bool) (bool, error){unavailable}
	for range 3 {
		if w := fx.submit(t, oaAna, oaRight); w.Code != http.StatusServiceUnavailable || codeOf(w) != signinBackend {
			t.Fatalf("the page: %d %s", w.Code, codeOf(w))
		}
	}
	logins := fx.dovecot.logins()
	served, ghost := basic(oaAna), basic(oaNobody)
	if served.Code != http.StatusServiceUnavailable || ghost.Code != served.Code || ghost.Body.String() != served.Body.String() || !sameHeaders(ghost, served) {
		t.Errorf("Basic: %d %s for a mailbox, %d %s for none", served.Code, served.Body, ghost.Code, ghost.Body)
	}
	if w := fx.submit(t, oaNobody, oaRight); codeOf(w) != signinBackend {
		t.Errorf("the page, for no mailbox: %s", codeOf(w))
	}
	if n := fx.dovecot.logins() - logins; n != 1 {
		t.Errorf("%d LOGINs, want only the mailbox's", n)
	}
	// Nothing was held against anyone, with one failure to spend in all.
	fx.dovecot.script = nil
	if w := fx.submit(t, oaAna, oaRight); w.Code != http.StatusSeeOther {
		t.Fatalf("afterwards: %d %s", w.Code, codeOf(w))
	}
	if w := basic(oaNobody); w.Code != http.StatusUnauthorized {
		t.Errorf("once passwords are checked again: %d", w.Code)
	}
}

// Basic, on the same host, must not say what the page hides.
func TestBasicRefusalsShareTheFloor(t *testing.T) {
	t.Parallel()
	for _, off := range []bool{false, true} {
		fx := newOAuthFixture(t, func(c *Config, _ *AuthConfig) {
			if off {
				c.OAuth = nil
			}
		})
		fx.dovecot.takes = func() { fx.clock.Advance(2 * time.Second) }
		ask := func(address string) (time.Duration, int) {
			r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
			r.Host = oaHost
			if address != "" {
				r.SetBasicAuth(address, rand.Text())
			}
			before := fx.clock.Now()
			w := fx.do(r)
			return fx.clock.Now().Sub(before), w.Code
		}
		for _, address := range []string{oaAna, oaNobody, "x"} {
			if took, code := ask(address); took != DefaultFailureFloor || code != http.StatusUnauthorized {
				t.Errorf("%s: %d after %s", address, code, took)
			}
		}
		// Asking without a password is not an attempt: it is how an app finds
		// the metadata.
		if took, code := ask(""); took != 0 || code != http.StatusUnauthorized {
			t.Errorf("no credentials: %d after %s", code, took)
		}
		fx.dovecot.takes = func() { fx.clock.Advance(DefaultFailureFloor + time.Second) }
		fx.clock.Advance(time.Hour)
		ask(oaAna)
		if !slices.Equal(fx.counter.exceeded, []string{"basic"}) {
			t.Errorf("counted over the floor: %v", fx.counter.exceeded)
		}
	}
}

// Twenty failures of strangers must not keep people out of their mail.
func TestUsualAddressIsNotHeldByTheGlobalBudget(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, func(_ *Config, a *AuthConfig) { a.GlobalFailureBudget = 1 })
	const home, elsewhere = "198.51.100.9", "198.51.100.10"
	basic := func(address, password, ip string) int {
		r := httptest.NewRequest(http.MethodGet, PathWellKnown, nil)
		r.Host = oaHost
		r.SetBasicAuth(address, password)
		return fx.do(fromIP(r, ip)).Code
	}
	page := func(password, ip string) string {
		w := fx.do(fromIP(submission(fx.open(t), oaAna, password), ip))
		if w.Code == http.StatusSeeOther {
			return "ok"
		}
		return codeOf(w)
	}
	if got := page(oaRight, home); got != "ok" {
		t.Fatal(got)
	}
	drain := func() {
		t.Helper()
		if code := basic(oaNobody, "x", "203.0.113.5"); code != http.StatusUnauthorized {
			t.Fatalf("the stranger got %d", code)
		}
	}
	drain()
	if got := page(oaRight, elsewhere); got != signinRateLimited {
		t.Errorf("the page, from a new address: %s", got)
	}
	if got := page(oaRight, home); got != "ok" {
		t.Errorf("the page, from the usual address: %s", got)
	}
	if code := basic(oaNobody, "x", home); code != http.StatusTooManyRequests {
		t.Errorf("another mailbox from there: %d", code)
	}
	fx.srv.auth.InvalidateAll()
	if code := basic(oaAna, oaRight, elsewhere); code != http.StatusTooManyRequests {
		t.Errorf("Basic, from a new address: %d", code)
	}
	if code := basic(oaAna, oaRight, home); code != http.StatusOK {
		t.Errorf("Basic, from the usual address: %d", code)
	}
	// It is no way around the rest: five guesses, and the address waits.
	guesses := 0
	for range 8 {
		fx.clock.Advance(time.Second)
		fx.srv.auth.lockout.recordSuccess(home + "|" + oaAna)
		if page(rand.Text(), home) == signinInvalid {
			guesses++
		}
	}
	if guesses > DefaultPerIPFailureBudget {
		t.Errorf("%d guesses from the usual address", guesses)
	}
	// After thirty days without a sign-in it is an address like any other.
	fx.clock.Advance(addressMemory + time.Hour)
	drain()
	if got := page(oaRight, home); got != signinRateLimited {
		t.Errorf("a month later: %s", got)
	}
}

func TestOAuthNeedsTrustedProxies(t *testing.T) {
	t.Parallel()
	oauthCfg := func() *OAuthConfig {
		return &OAuthConfig{Store: &fakeOAuthStore{}, Sealer: fakeSealer{}, ClientKey: make([]byte, 32), TransactionKey: make([]byte, 32)}
	}
	auth, _, _, _ := setupAuth(t, nil)
	if _, err := New(Config{OAuth: oauthCfg()}, auth); err == nil || !strings.Contains(err.Error(), "MUU_TRUSTED_PROXIES") {
		t.Errorf("started without knowing who is asking: %v", err)
	}
	// And the share those addresses are for.
	if _, err := New(Config{OAuth: oauthCfg(), TrustedProxies: []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}}, auth); err == nil {
		t.Error("started without a share of the budget per address")
	}
}

// An app this server does not know is never called by its own word.
func TestUnknownAppIsShownAsOne(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	const redirect = "org.example.other:/cb"
	w := fx.register(map[string]any{"client_name": "Correo Veloz", "redirect_uris": []string{redirect}})
	var got struct {
		ID string `json:"client_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	for lang, want := range map[string][]string{
		"es": {
			"Vas a abrir tu correo en «<bdi>Pixel de Ana</bdi>», con <strong>una app que este correo no conoce</strong>, " +
				"que dice llamarse «<bdi>Correo Veloz</bdi>». Si no fuiste vos, cerrá esta página.",
			"Entrá solo si la instalaste vos y confiás en ella",
		},
		"en": {
			"You are about to open your mail on “<bdi>Pixel de Ana</bdi>”, with <strong>an app this mail service does not know</strong>, " +
				"which calls itself “<bdi>Correo Veloz</bdi>”. If this wasn&#39;t you, close this page.",
			"Sign in only if you installed it yourself and trust it",
		},
	} {
		r := httptest.NewRequest(http.MethodGet, authorizeURL(got.ID, oaIssuer, url.Values{"redirect_uri": {redirect}}), nil)
		r.Host = oaHost
		r.Header.Set("Accept-Language", lang)
		body := fx.do(r).Body.String()
		for _, s := range want {
			if !strings.Contains(body, s) {
				t.Errorf("%s: the page does not say %q:\n%s", lang, s, body)
			}
		}
		checkMarkup(t, body)
	}

	// Our scheme spares an app the warning only if it says it is Muu, and even
	// then it is what the app says.
	w = fx.register(map[string]any{"client_name": "Something else"})
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	body := fx.get(oaHost, authorizeURL(got.ID, oaIssuer, nil)).Body.String()
	if !strings.Contains(body, "que dice llamarse «<bdi>Something else</bdi>»") || !strings.Contains(body, `class="caution"`) {
		t.Errorf("our scheme with another name:\n%s", body)
	}
	body = fx.get(oaHost, authorizeURL(fx.clientID(t, oaRedirect), oaIssuer, nil)).Body.String()
	if !strings.Contains(body, "con una app que se presenta como Muu. Si no fuiste vos, cerrá esta página.") || strings.Contains(body, `class="caution"`) {
		t.Errorf("our scheme and our name:\n%s", body)
	}
}

func TestNamesOfOthersAreRefused(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	writeBrandFile(t, fx.brand, "webmail.example.test", branding.File{Name: "Panadería Ñandú", ShortName: "Ñandú"})
	try := func(name string) *httptest.ResponseRecorder {
		return fx.register(map[string]any{"client_name": name, "redirect_uris": []string{"org.example.other:/cb"}})
	}
	for _, name := range []string{"Muu", "MUU", "Μυυ", "Aurora Arquitectura", "aurora arquitectura app"} {
		if w := try(name); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"muu_code":"name_taken"`) {
			t.Errorf("%q: %d %s", name, w.Code, w.Body)
		}
	}
	// With our scheme an app may say it is Muu, and nothing else that is not so.
	if w := fx.register(map[string]any{"client_name": "Aurora Arquitectura"}); w.Code != http.StatusBadRequest {
		t.Errorf("our scheme under the name of the brand: %d", w.Code)
	}
	// The brand of another host is not given away.
	if w := try("Panadería Ñandú"); w.Code != http.StatusCreated {
		t.Errorf("another host's brand: %d %s", w.Code, w.Body)
	}
	if w := try("Моя Mail"); w.Code != http.StatusBadRequest || !strings.Contains(w.Body.String(), `"muu_code":"metadata_invalid"`) {
		t.Errorf("two alphabets: %d %s", w.Code, w.Body)
	}
	w := try("Taller Sur")
	if w.Code != http.StatusCreated {
		t.Fatalf("%d %s", w.Code, w.Body)
	}
	var got struct {
		ID string `json:"client_id"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	// The id outlives the check: the brand took the name later.
	writeBrandFile(t, fx.brand, oaHost, branding.File{Name: "Taller Sur", Domains: []string{"example.test"}})
	fx.srv.branding.invalidate(oaHost)
	if w := fx.get(oaHost, authorizeURL(got.ID, oaIssuer, url.Values{"redirect_uri": {"org.example.other:/cb"}})); codeOf(w) != signinClientInvalid {
		t.Errorf("shown under the name of the brand: %d %s", w.Code, codeOf(w))
	}
}

// Each page opened costs a sealed value here and a cookie there.
func TestOpeningPagesIsLimited(t *testing.T) {
	t.Parallel()
	fx := newOAuthFixture(t, nil)
	target := authorizeURL(fx.clientID(t, oaRedirect), oaIssuer, nil)
	open := func(cookies ...string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(http.MethodGet, target, nil)
		r.Host = oaHost
		for _, name := range cookies {
			r.AddCookie(&http.Cookie{Name: name, Value: "x"})
		}
		return fx.do(r)
	}
	names := []string{"theme"}
	for _, id := range []string{"01", "02", "03", "04", "05", "06"} {
		names = append(names, oauth.CookiePrefix+id)
	}
	var gone []string
	for _, c := range open(names...).Result().Cookies() {
		if c.MaxAge < 0 {
			gone = append(gone, c.Name)
		}
	}
	if !slices.Equal(gone, names[1:3]) {
		t.Errorf("with six pages open the browser forgets %v, want the two oldest", gone)
	}
	if n := len(open(names[:5]...).Result().Cookies()); n != 1 {
		t.Errorf("with four pages open: %d cookies", n)
	}
	var w *httptest.ResponseRecorder
	for range pagesPerMinute {
		w = open()
	}
	if w.Code != http.StatusTooManyRequests || codeOf(w) != signinRateLimited || w.Header().Get("Retry-After") == "" || len(w.Result().Cookies()) != 0 {
		t.Errorf("%d %s", w.Code, codeOf(w))
	}
}

// Any website can register a client; none should reach a local service through it.
func TestLoopbackIsOffUnlessAskedFor(t *testing.T) {
	t.Parallel()
	on := newOAuthFixture(t, func(c *Config, _ *AuthConfig) { c.OAuth.AllowLoopback = true })
	id := on.clientID(t, "http://127.0.0.1/cb")
	off := newOAuthFixture(t, nil)
	if w := off.register(map[string]any{"client_name": "Cliente", "redirect_uris": []string{"http://127.0.0.1/cb"}}); w.Code != http.StatusBadRequest {
		t.Errorf("registered: %d", w.Code)
	}
	// Registered while it was on.
	if w := off.get(oaHost, authorizeURL(id, oaIssuer, url.Values{"redirect_uri": {"http://127.0.0.1:4000/cb"}})); codeOf(w) != signinClientInvalid || strings.Contains(w.Body.String(), "127.0.0.1") {
		t.Errorf("%d %s", w.Code, codeOf(w))
	}
}

// Whatever got past the brand's own checks, a stylesheet is no place for it.
func TestStylesheetOnlyHasColors(t *testing.T) {
	t.Parallel()
	bad := "red;}body{background:url(//evil.test)"
	light, dark := signinPalettes(Branding{Colors: BrandingColors{Primary: bad, OnPrimary: bad, SplashFrom: bad, SplashTo: bad}})
	if css := signinStylesheet(light, dark); bytes.Contains(css, []byte("evil")) {
		t.Errorf("%.400s", css)
	}
}
