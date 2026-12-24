package jmaphttp

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"html"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/oauth/oauthtest"
)

// testApp behaves like an app on a phone, over HTTP and with nothing it could
// not have there. Read from top to bottom it is also the contract an app
// follows: what it sends, what it keeps, and what it does when told to repeat.
type testApp struct {
	t    *testing.T
	http *http.Client
	// issuer is the address the person's mail is at.
	issuer string
	now    func() time.Time

	key            *oauthtest.Key
	name, clientID string
	redirect       string
	verifier       string
	state          string

	// The last nonce each side gave. They are never mixed (RFC 9449 §9).
	tokenNonce, resourceNonce string

	code   string
	tokens appTokens
}

type appTokens struct {
	Type      string `json:"token_type"`
	Access    string `json:"access_token"`
	ExpiresIn int    `json:"expires_in"`
	Refresh   string `json:"refresh_token"`
	Scope     string `json:"scope"`
	DeviceID  string `json:"muu_device_id"`
	Login     string `json:"muu_login"`
	Limited   bool   `json:"muu_limited"`
	JMAP      string `json:"muu_jmap_session"`
}

// answer is a response already read.
type answer struct {
	status int
	header http.Header
	body   []byte
}

func (a answer) json(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	mustJSON(t, a.body, &m)
	return m
}

// onHandler is an http.Client that calls a handler, without a network.
func onHandler(h http.Handler) *http.Client {
	return &http.Client{Transport: handlerTransport{h}, CheckRedirect: noRedirects}
}

func noRedirects(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }

type handlerTransport struct{ h http.Handler }

func (tr handlerTransport) RoundTrip(r *http.Request) (*http.Response, error) {
	in := httptest.NewRequest(r.Method, r.URL.String(), r.Body)
	in.Header, in.RemoteAddr = r.Header.Clone(), "192.0.2.1:1"
	in.TLS = nil // muud is behind a proxy, which speaks plain HTTP to it
	w := httptest.NewRecorder()
	tr.h.ServeHTTP(w, in)
	return w.Result(), nil
}

func newTestApp(t *testing.T, client *http.Client, issuer string, now func() time.Time) *testApp {
	t.Helper()
	return &testApp{t: t, http: client, issuer: issuer, now: now, key: oauthtest.NewKey(t), redirect: oaRedirect, name: "Muu"}
}

func (a *testApp) send(r *http.Request) answer {
	a.t.Helper()
	resp, err := a.http.Do(r)
	if err != nil {
		a.t.Fatal(err)
	}
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		a.t.Fatal(err)
	}
	return answer{resp.StatusCode, resp.Header, b}
}

func (a *testApp) request(method, target, contentType string, body io.Reader) *http.Request {
	a.t.Helper()
	r, err := http.NewRequestWithContext(context.Background(), method, target, body)
	if err != nil {
		a.t.Fatal(err)
	}
	if contentType != "" {
		r.Header.Set("Content-Type", contentType)
	}
	return r
}

// 1. Find the server's endpoints, and check that they are its own.
func (a *testApp) discover() map[string]any {
	a.t.Helper()
	doc := a.send(a.request(http.MethodGet, a.issuer+oauth.PathServerMetadata, "", nil)).json(a.t)
	if doc["issuer"] != a.issuer {
		a.t.Fatalf("the metadata is of %v", doc["issuer"])
	}
	return doc
}

// 2. Register: there is no list of known apps.
func (a *testApp) register() {
	a.t.Helper()
	body, err := json.Marshal(map[string]any{
		"client_name": a.name, "software_id": "6f1c2d0e", "software_version": "1.0.0", "redirect_uris": []string{a.redirect},
		"token_endpoint_auth_method": "none", "grant_types": []string{"authorization_code", "refresh_token"},
		"response_types": []string{"code"}, "scope": strings.Join(oauth.Scopes, " "), "dpop_bound_access_tokens": true,
	})
	if err != nil {
		a.t.Fatal(err)
	}
	got := a.send(a.request(http.MethodPost, a.issuer+oauth.PathRegister, "application/json", bytes.NewReader(body)))
	if got.status != http.StatusCreated {
		a.t.Fatalf("registering: %d %s", got.status, got.body)
	}
	a.clientID, _ = got.json(a.t)["client_id"].(string)
}

// 3. The address of the sign-in page, which the app opens in the system's sheet.
func (a *testApp) authorizeURL() string {
	a.t.Helper()
	a.verifier, a.state = rand.Text()+rand.Text(), rand.Text()
	challenge := sha256.Sum256([]byte(a.verifier))
	return a.issuer + oauth.PathAuthorize + "?" + url.Values{
		"response_type": {"code"}, "client_id": {a.clientID}, "redirect_uri": {a.redirect},
		"scope": {strings.Join(oauth.Scopes, " ")}, "state": {a.state}, "resource": {a.issuer + "/.well-known/jmap"},
		"code_challenge": {base64.RawURLEncoding.EncodeToString(challenge[:])}, "code_challenge_method": {"S256"},
		"dpop_jkt": {a.key.Thumbprint()}, "device_name": {"Pixel de Ana"}, "device_platform": {"android"},
	}.Encode()
}

// signInOnThePage is the person and their browser, not the app: open the page,
// type, submit. It returns where the browser is sent.
func (a *testApp) signInOnThePage(address, password string) string {
	a.t.Helper()
	page := a.send(a.request(http.MethodGet, a.authorizeURL(), "", nil))
	if page.status != http.StatusOK {
		a.t.Fatalf("the page: %d %s", page.status, page.body)
	}
	form := url.Values{"txn": {hidden(a.t, string(page.body))}, "username": {address}, "password": {password}} // secret-guard:allow
	r := a.request(http.MethodPost, a.issuer+oauth.PathAuthorize, "application/x-www-form-urlencoded", strings.NewReader(form.Encode()))
	r.Header.Set("Origin", a.issuer)
	for _, c := range (&http.Response{Header: page.header}).Cookies() {
		r.AddCookie(c)
	}
	got := a.send(r)
	if got.status != http.StatusSeeOther {
		a.t.Fatalf("signing in: %d %s", got.status, html.UnescapeString(string(got.body)))
	}
	return got.header.Get("Location")
}

// 4. The browser comes back. Only an answer to this very question, from this
// very server, is one.
func (a *testApp) comesBack(location string) {
	a.t.Helper()
	back, err := url.Parse(location)
	if err != nil || !strings.HasPrefix(location, a.redirect+"?") {
		a.t.Fatalf("sent to %s (%v)", location, err)
	}
	q := back.Query()
	if q.Get("state") != a.state || q.Get("iss") != a.issuer || q.Get("code") == "" {
		a.t.Fatalf("not our answer: %v", q)
	}
	a.code = q.Get("code")
}

func (a *testApp) exchangeForm() url.Values {
	return url.Values{
		"grant_type": {"authorization_code"}, "code": {a.code}, "code_verifier": {a.verifier},
		"client_id": {a.clientID}, "redirect_uri": {a.redirect}, "resource": {a.issuer + "/.well-known/jmap"},
	}
}

func (a *testApp) tokenProof() string {
	return a.key.Proof(oauthtest.Claims(http.MethodPost, a.issuer+oauth.PathToken, a.tokenNonce, "", a.now()))
}

// askToken posts one token request and keeps the nonce of the answer.
func (a *testApp) askToken(form url.Values, proof string) answer {
	a.t.Helper()
	r := a.request(http.MethodPost, a.issuer+oauth.PathToken, "application/x-www-form-urlencoded", strings.NewReader(form.Encode()))
	if proof != "" {
		r.Header.Set("DPoP", proof)
	}
	got := a.send(r)
	if n := got.header.Get("DPoP-Nonce"); n != "" {
		a.tokenNonce = n
	}
	return got
}

// 5. The code for a session. The first request has no nonce and is told to
// repeat with the one it is given; that is not an error.
func (a *testApp) exchange() answer {
	a.t.Helper()
	got := a.askToken(a.exchangeForm(), a.tokenProof())
	if got.status == http.StatusBadRequest && got.json(a.t)["error"] == "use_dpop_nonce" {
		got = a.askToken(a.exchangeForm(), a.tokenProof())
	}
	if got.status == http.StatusOK {
		a.tokens = appTokens{} // secret-guard:allow
		mustJSON(a.t, got.body, &a.tokens)
	}
	return got
}

// signIn is all of the above.
func (a *testApp) signIn(address, password string) {
	a.t.Helper()
	a.discover()
	a.register()
	a.comesBack(a.signInOnThePage(address, password))
	if got := a.exchange(); got.status != http.StatusOK {
		a.t.Fatalf("exchanging: %d %s", got.status, got.body)
	}
}

func (a *testApp) refreshForm() url.Values {
	return url.Values{"grant_type": {"refresh_token"}, "refresh_token": {a.tokens.Refresh}, "client_id": {a.clientID}} // secret-guard:allow
}

// refresh gets new tokens. The refresh token is kept before the access token is
// used for anything: the other way round, an app that dies in between has
// neither (spec §5.20-1).
func (a *testApp) refresh() answer {
	a.t.Helper()
	got := a.askToken(a.refreshForm(), a.tokenProof())
	if got.status == http.StatusBadRequest && got.json(a.t)["error"] == "use_dpop_nonce" {
		got = a.askToken(a.refreshForm(), a.tokenProof())
	}
	a.keep(got)
	return got
}

// refreshUnanswered is a refresh whose answer never arrives.
func (a *testApp) refreshUnanswered() (lost answer) {
	a.t.Helper()
	kept := a.tokens
	lost = a.refresh()
	a.tokens = kept
	return lost
}

func (a *testApp) keep(got answer) {
	a.t.Helper()
	if got.status == http.StatusOK {
		mustJSON(a.t, got.body, &a.tokens)
	}
}

// prove signs a request with the access token and the last nonce.
func (a *testApp) prove(r *http.Request) {
	a.t.Helper()
	r.Header.Set("Authorization", "DPoP "+a.tokens.Access)
	r.Header.Set("DPoP", a.key.Proof(oauthtest.Claims(r.Method, r.URL.String(), a.resourceNonce, a.tokens.Access, a.now())))
}

// 6. Every request after: the token, and a proof of its own.
func (a *testApp) call(method, target, body string) answer {
	a.t.Helper()
	var got answer
	for range 2 {
		contentType := ""
		if body != "" {
			contentType = "application/json"
		}
		r := a.request(method, target, contentType, strings.NewReader(body))
		a.prove(r)
		got = a.send(r)
		if n := got.header.Get("DPoP-Nonce"); n != "" {
			a.resourceNonce = n
		}
		if got.status != http.StatusUnauthorized || got.json(a.t)["code"] != "dpopNonce" {
			break
		}
	}
	return got
}

func (a *testApp) get(path string) answer {
	a.t.Helper()
	return a.call(http.MethodGet, a.issuer+path, "")
}
