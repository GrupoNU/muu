package oauth

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/url"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
)

const (
	testIssuer   = "https://mail.example.test"
	testRedirect = "com.example.muu:/oauth/callback"
	// The example of RFC 7636 appendix B, and the thumbprint of RFC 9449 §10.
	testChallenge  = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
	testThumbprint = "NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs"
)

func newClients(t *testing.T, key byte) *Clients {
	t.Helper()
	cs, err := NewClients(bytes.Repeat([]byte{key}, 32), ClientPolicy{
		OwnSchemes: []string{"com.example.muu"}, Loopback: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	return cs
}

// registrationBody is a valid registration with some members replaced; a nil
// value removes one.
func registrationBody(t *testing.T, change map[string]any) []byte {
	t.Helper()
	m := map[string]any{
		"client_name": "Muu", "software_id": "6f1c2d0e-0000-4000-8000-000000000001", "software_version": "1.0.0",
		"redirect_uris": []string{testRedirect}, "token_endpoint_auth_method": "none",
		"grant_types": []string{"authorization_code", "refresh_token"}, "response_types": []string{"code"},
		"scope": strings.Join(Scopes, " "), "dpop_bound_access_tokens": true,
	}
	for k, v := range change {
		if v == nil {
			delete(m, k)
		} else {
			m[k] = v
		}
	}
	b, err := json.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func register(t *testing.T, cs *Clients, change map[string]any) (Client, string) {
	t.Helper()
	c, id, err := cs.Register(registrationBody(t, change))
	if err != nil {
		t.Fatal(err)
	}
	return c, id
}

// AC 4: the client_id is the registration.
func TestClientIDCarriesTheRegistration(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	c, id := register(t, cs, nil)
	got, err := cs.Open(id)
	if err != nil {
		t.Fatal(err)
	}
	if got.Name != "Muu" || !slices.Equal(got.RedirectURIs, []string{testRedirect}) || !slices.Equal(got.Scopes, Scopes) {
		t.Errorf("%+v", got)
	}
	a, errA := c.Hash()
	b, errB := got.Hash()
	if errA != nil || errB != nil || !bytes.Equal(a, b) {
		t.Error("the hash did not survive the trip")
	}

	// One byte anywhere, a key that was rotated, a shorter one: none opens.
	for i := range len(id) {
		flipped := []byte(id)
		if flipped[i] == 'A' {
			flipped[i] = 'B'
		} else {
			flipped[i] = 'A'
		}
		if _, err := cs.Open(string(flipped)); err == nil {
			t.Fatalf("opened with byte %d changed", i)
		}
	}
	if _, err := newClients(t, 2).Open(id); err == nil {
		t.Error("opened with another key")
	}
	for _, bad := range []string{"", "mc1_", "mc1_AAAA", id[:len(id)-4], id + "AAAA", id + "="} {
		if _, err := cs.Open(bad); err == nil {
			t.Errorf("%.12q opened", bad)
		}
	}
}

// After a key rotation the app registers again and its session has to
// recognize it, also when the app was updated in between.
func TestClientHashIgnoresTheVersionAndNothingElse(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	base, _ := register(t, cs, nil)
	want, err := base.Hash()
	if err != nil {
		t.Fatal(err)
	}
	for change, same := range map[string]bool{"software_version": true, "software_id": false, "client_name": false} {
		c, _ := register(t, cs, map[string]any{change: "other"})
		if got, err := c.Hash(); err != nil || bytes.Equal(got, want) != same {
			t.Errorf("another %s: same hash = %t, want %t (%v)", change, !same, same, err)
		}
	}
}

func TestRegistrationIsWhatTheProfileAsks(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	for name, tc := range map[string]struct {
		change map[string]any
		code   string
	}{
		"no redirects":            {map[string]any{"redirect_uris": nil}, CodeMetadataInvalid},
		"no auth method":          {map[string]any{"token_endpoint_auth_method": nil}, CodeMetadataInvalid},
		"a secret":                {map[string]any{"token_endpoint_auth_method": "client_secret_basic"}, CodeMetadataInvalid},
		"no refresh":              {map[string]any{"grant_types": []string{"authorization_code"}}, CodeMetadataInvalid},
		"no grants":               {map[string]any{"grant_types": nil}, CodeMetadataInvalid},
		"no response type":        {map[string]any{"response_types": nil}, CodeMetadataInvalid},
		"no scope":                {map[string]any{"scope": nil}, CodeMetadataInvalid},
		"scope as an array":       {map[string]any{"scope": []string{session.ScopeMail}}, CodeMetadataInvalid},
		"without mail":            {map[string]any{"scope": session.ScopePush}, CodeMetadataInvalid},
		"no name":                 {map[string]any{"client_name": nil}, CodeMetadataInvalid},
		"an invisible name":       {map[string]any{"client_name": "\u202e\u200b\u2800 "}, CodeMetadataInvalid},
		"no DPoP":                 {map[string]any{"dpop_bound_access_tokens": nil}, CodeDPoPRequired},
		"DPoP refused":            {map[string]any{"dpop_bound_access_tokens": false}, CodeDPoPRequired},
		"a policy over http":      {map[string]any{"policy_uri": "http://example.test/"}, CodeMetadataInvalid},
		"a script for a homepage": {map[string]any{"client_uri": "javascript:alert(1)"}, CodeMetadataInvalid},
		"too long": {map[string]any{"client_name": "Cliente", "redirect_uris": []string{
			"com.example.a:/" + strings.Repeat("a", 490), "com.example.b:/" + strings.Repeat("b", 490),
			"com.example.c:/" + strings.Repeat("c", 490), "com.example.d:/" + strings.Repeat("d", 490),
			"com.example.e:/" + strings.Repeat("e", 490),
		}}, CodeMetadataInvalid},
	} {
		_, _, err := cs.Register(registrationBody(t, tc.change))
		var refused *RegistrationError
		if !errors.As(err, &refused) || refused.MuuCode != tc.code || refused.Code != ErrInvalidClientMetadata {
			t.Errorf("%s: %v, want %s", name, err, tc.code)
		}
	}
	for _, body := range []string{"", "null{", "[]", `"x"`, `{"redirect_uris":"x"}`} {
		if _, _, err := cs.Register([]byte(body)); err == nil {
			t.Errorf("%q registered", body)
		}
	}
}

func TestRegistrationKeepsWhatItKnows(t *testing.T) {
	t.Parallel()
	c, _ := register(t, newClients(t, 1), map[string]any{
		"scope":         "openid " + session.ScopeBrandAdmin + " " + session.ScopeMail,
		"client_name":   "  Muu\u202e\n<b>. " + strings.Repeat("x", 80),
		"logo_uri":      "http://169.254.169.254/latest",
		"redirect_uris": []string{testRedirect, testRedirect},
	})
	if !slices.Equal(c.Scopes, []string{session.ScopeMail}) {
		t.Errorf("scopes %v: an app must never be given the brand", c.Scopes)
	}
	if len([]rune(c.Name)) != MaxNameRunes || !strings.HasPrefix(c.Name, "Muu b xxx") {
		t.Errorf("name %q", c.Name)
	}
	if len(c.RedirectURIs) != 1 {
		t.Errorf("redirects %v", c.RedirectURIs)
	}
}

// AC 4: the grammar, with what would break a header or lead to a web page.
func TestRedirectGrammar(t *testing.T) {
	t.Parallel()
	good := []string{
		testRedirect, "com.example:/", "com.example.app:/cb?x=1&y=%2F", "a1.b+c-d:/x", "com.example.app://callback/x",
		"http://127.0.0.1/", "http://127.0.0.1/cb?x=1", "http://[::1]/cb", "com.example-one.x:/~a_b",
	}
	bad := []string{
		"", "https://example.test/cb", "HTTPS://example.test/cb", "http://example.test/cb",
		"http://localhost/cb", "http://127.0.0.1:8080/cb", "http://127.0.0.1", "http://127.0.0.1.example.test/cb",
		"http://127.0.0.1@example.test/", "http://127.1/", "http://[::1].example.test/", "http://[::2]/",
		"javascript:alert(1)", "data:text/html,x", "intent://x#Intent;end", "file:///etc/passwd", "muu:/cb",
		"Com.Example.muu:/cb", "com.example.muu", "com.example.muu:", "com.example.muu:cb", "com..example:/cb",
		"com.example.:/cb", ".com.example:/cb", "1com.example:/cb", "com.example.muu:/a/../b", "com.example.muu:/cb#f",
		"com.example.muu;x:/cb", "com.example.muu; script-src *:/cb", "com.example.muu 'unsafe-inline':/cb", "com.example\t:/cb",
		"com.example.muu\r\nX-Y: z:/cb", "com.example.múu:/cb", "com.example.muu,https://example.test:/cb",
		"com.example_muu.x:/cb", "com.example.muu:/cb\"", "com.example.muu:/<b>", "com.example.muu:/a b",
		"com.example.muu:/%zz", "com.example.muu:/%4", "com.example.muu:/a\\b", " com.example.muu:/cb",
		"com." + strings.Repeat("a", 64) + ":/cb", "com.example.muu:/" + strings.Repeat("a", 512),
	}
	for _, uri := range good {
		if err := checkRedirect(uri, true); err != nil {
			t.Errorf("%q refused", uri)
		}
		if src := FormActionSource(uri); strings.ContainsAny(src, " ;,'\"\r\n") {
			t.Errorf("%q becomes the CSP source %q", uri, src)
		}
	}
	cs := newClients(t, 1)
	for _, uri := range bad {
		_, _, err := cs.Register(registrationBody(t, map[string]any{"redirect_uris": []string{testRedirect, uri}}))
		var refused *RegistrationError
		if !errors.As(err, &refused) || refused.Code != ErrInvalidRedirectURI {
			t.Errorf("%q: %v, want %s", uri, err, ErrInvalidRedirectURI)
		}
	}
}

func FuzzRedirectNeverEscapesTheHeader(f *testing.F) {
	f.Add(testRedirect)
	f.Add("com.example; script-src *:/x")
	f.Fuzz(func(t *testing.T, uri string) {
		if checkRedirect(uri, true) != nil {
			return
		}
		if src := FormActionSource(uri); strings.ContainsAny(src, " ;,'\"\r\n\t") ||
			strings.HasPrefix(src, "http") && src != loopback4+":*" {
			t.Fatalf("%q becomes %q", uri, src)
		}
		back, err := url.Parse(CodeRedirect(uri, testIssuer, "code", "st&te"))
		if err != nil || back.Query().Get("state") != "st&te" || back.Query().Get("iss") != testIssuer {
			t.Fatalf("%q does not carry an answer: %v", uri, err)
		}
	})
}

func TestRedirectExactMatch(t *testing.T) {
	t.Parallel()
	registered := []string{testRedirect, "http://127.0.0.1/cb", "http://[::1]/cb"}
	for uri, want := range map[string]bool{
		testRedirect:                        true,
		testRedirect + "/":                  false,
		testRedirect + "?x=1":               false,
		testRedirect + "x":                  false,
		"com.example.muu:/oauth":            false,
		"com.example.muu:/OAUTH/callback":   false,
		"com.example.muu:/oauth/%63allback": false,
		"":                                  false,
		"http://127.0.0.1/cb":               true,
		"http://127.0.0.1:49152/cb":         true,
		"http://[::1]:49152/cb":             true,
		"http://127.0.0.1:49152/cb2":        false,
		"http://127.0.0.1:49152/":           false,
		"http://127.0.0.1:/cb":              false,
		"http://127.0.0.1:0/cb":             false,
		"http://127.0.0.1:065/cb":           false,
		"http://127.0.0.1:65536/cb":         false,
		"http://127.0.0.1:80@example.test/": false,
		"http://127.0.0.1:x/cb":             false,
		"http://[::2]:1/cb":                 false,
		"https://127.0.0.1:49152/cb":        false,
	} {
		if got := redirectAllowed(registered, uri); got != want {
			t.Errorf("%q: allowed = %t, want %t", uri, got, want)
		}
	}
}

// authorizeQuery is a valid request with some parameters replaced; a nil value
// removes one, several repeat it.
func authorizeQuery(clientID string, change url.Values) string {
	q := url.Values{
		"response_type": {"code"}, "client_id": {clientID}, "redirect_uri": {testRedirect},
		"scope":          {strings.Join(Scopes, " ")},
		"code_challenge": {testChallenge}, "code_challenge_method": {"S256"},
		"resource": {Resource(testIssuer)}, "state": {"xK2"}, "dpop_jkt": {testThumbprint},
		"login_hint": {"ana@example.test"}, "device_name": {"Pixel"}, "device_platform": {"android"},
	}
	for k, v := range change {
		if v == nil {
			q.Del(k)
		} else {
			q[k] = v
		}
	}
	return q.Encode()
}

func TestParseRequest(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	c, id := register(t, cs, nil)
	r, err := ParseRequest(authorizeQuery(id, nil), Resource(testIssuer), cs)
	if err != nil {
		t.Fatal(err)
	}
	hash, _ := c.Hash()
	if r.ClientName != "Muu" || !bytes.Equal(r.ClientHash, hash) || r.RedirectURI != testRedirect || r.State != "xK2" ||
		!slices.Equal(r.Scopes, Scopes) || r.CodeChallenge != testChallenge || r.DPoPThumbprint != testThumbprint ||
		r.LoginHint != "ana@example.test" || r.DeviceName != "Pixel" || r.DevicePlatform != "android" {
		t.Errorf("%+v", r)
	}
	if r, err = ParseRequest(authorizeQuery(id, url.Values{
		"device_name": {"\u202eevil\n" + strings.Repeat("x", 90)}, "device_platform": {"windows"}, "login_hint": nil,
		"scope": {session.ScopeMail}, "resource": {Resource(testIssuer), Resource(testIssuer)}, "future": {"1"},
	}), Resource(testIssuer), cs); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(r.DeviceName, "evil x") || len([]rune(r.DeviceName)) != MaxNameRunes ||
		r.DevicePlatform != "unknown" || !slices.Equal(r.Scopes, []string{session.ScopeMail}) {
		t.Errorf("%+v", r)
	}
}

// AC 2, 9 and the rest of profile §5.4.
func TestParseRequestRefusals(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	_, id := register(t, cs, map[string]any{"scope": session.ScopeMail + " " + session.ScopePush})
	twice := func(v string) []string { return []string{v, v} }
	const other = "xK2"
	for name, tc := range map[string]struct {
		change url.Values
		code   string
		// nowhere: the app cannot be told.
		nowhere bool
		state   string
	}{
		"no client":              {url.Values{"client_id": nil}, ErrInvalidRequest, true, ""},
		"a client of another":    {url.Values{"client_id": {"mc1_AAAA"}}, ErrInvalidRequest, true, ""},
		"client twice":           {url.Values{"client_id": twice(id)}, ErrInvalidRequest, true, ""},
		"no redirect":            {url.Values{"redirect_uri": nil}, ErrInvalidRequest, true, ""},
		"another redirect":       {url.Values{"redirect_uri": {"https://example.test/"}}, ErrInvalidRequest, true, ""},
		"redirect twice":         {url.Values{"redirect_uri": twice(testRedirect)}, ErrInvalidRequest, true, ""},
		"no response type":       {url.Values{"response_type": nil}, ErrInvalidRequest, false, other},
		"implicit":               {url.Values{"response_type": {"token"}}, ErrUnsupportedResponseType, false, other},
		"no state":               {url.Values{"state": nil}, ErrInvalidRequest, false, ""},
		"an empty state":         {url.Values{"state": {""}}, ErrInvalidRequest, false, ""},
		"a huge state":           {url.Values{"state": {strings.Repeat("x", 1025)}}, ErrInvalidRequest, false, ""},
		"state twice":            {url.Values{"state": {"a", "b"}}, ErrInvalidRequest, false, ""},
		"scope twice":            {url.Values{"scope": twice(session.ScopeMail)}, ErrInvalidRequest, false, other},
		"an unknown one twice":   {url.Values{"future": twice("1")}, ErrInvalidRequest, false, other},
		"no challenge":           {url.Values{"code_challenge": nil}, ErrInvalidRequest, false, other},
		"plain":                  {url.Values{"code_challenge_method": {"plain"}}, ErrInvalidRequest, false, other},
		"no method":              {url.Values{"code_challenge_method": nil}, ErrInvalidRequest, false, other},
		"a short challenge":      {url.Values{"code_challenge": {"abc"}}, ErrInvalidRequest, false, other},
		"no key":                 {url.Values{"dpop_jkt": nil}, ErrInvalidRequest, false, other},
		"a bad key":              {url.Values{"dpop_jkt": {testThumbprint + "A"}}, ErrInvalidRequest, false, other},
		"no scope":               {url.Values{"scope": nil}, ErrInvalidScope, false, other},
		"a scope not registered": {url.Values{"scope": {session.ScopeMail + " " + session.ScopeDevices}}, ErrInvalidScope, false, other},
		"without mail":           {url.Values{"scope": {session.ScopePush}}, ErrInvalidScope, false, other},
		"no resource":            {url.Values{"resource": nil}, ErrInvalidTarget, false, other},
		"another resource":       {url.Values{"resource": {testIssuer}}, ErrInvalidTarget, false, other},
		"one more resource":      {url.Values{"resource": {Resource(testIssuer), testIssuer + "/x"}}, ErrInvalidTarget, false, other},
	} {
		_, err := ParseRequest(authorizeQuery(id, tc.change), Resource(testIssuer), cs)
		var refused *RequestError
		if !errors.As(err, &refused) {
			t.Errorf("%s: %v", name, err)
			continue
		}
		if refused.Code != tc.code || (refused.RedirectURI == "") != tc.nowhere || refused.State != tc.state {
			t.Errorf("%s: %+v, want %+v", name, refused, tc)
		}
	}
	if _, err := ParseRequest("client_id=%zz", Resource(testIssuer), cs); err == nil {
		t.Error("a broken query parsed")
	}
}

func TestTransactionIsTiedToItsBrowserAndTime(t *testing.T) {
	t.Parallel()
	ts, err := NewTransactions(bytes.Repeat([]byte{3}, 32))
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 23, 12, 0, 0, 0, time.UTC)
	_, sealed, cookie, err := ts.Begin(Request{RedirectURI: testRedirect, State: "s"}, testIssuer, now)
	if err != nil {
		t.Fatal(err)
	}
	other, _, otherCookie, err := ts.Begin(Request{}, testIssuer, now)
	if err != nil {
		t.Fatal(err)
	}
	got, err := ts.Open(sealed)
	if err != nil {
		t.Fatal(err)
	}
	if got.Issuer != testIssuer || got.Request.State != "s" {
		t.Errorf("%+v", got)
	}
	if !got.BoundTo(cookie) || got.BoundTo(otherCookie) || got.BoundTo("") {
		t.Error("the cookie does not decide")
	}
	if got.CookieName() == other.CookieName() || !strings.HasPrefix(got.CookieName(), "__Host-muu_authz_") {
		t.Errorf("cookies %s and %s", got.CookieName(), other.CookieName())
	}
	if got.Expired(now.Add(TransactionTTL-time.Second)) || !got.Expired(now.Add(TransactionTTL)) {
		t.Error("the page does not last ten minutes")
	}
	// A client id is not a transaction, although both are sealed.
	_, id := register(t, newClients(t, 3), nil)
	if _, err := ts.Open(id); err == nil {
		t.Error("a client_id opened as a transaction")
	}
	if _, err := ts.Open(strings.Replace(id, "mc1_", "tx1_", 1)); err == nil {
		t.Error("a relabeled client_id opened as a transaction")
	}
}

func TestAnswersKeepTheRegisteredQuery(t *testing.T) {
	t.Parallel()
	got := CodeRedirect("com.example.muu:/cb?a=%2F&b=1", testIssuer, "c0de", "a b&c=d")
	if want := "com.example.muu:/cb?a=%2F&b=1&code=c0de&iss=https%3A%2F%2Fmail.example.test&state=a+b%26c%3Dd"; got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
	got = ErrorRedirect(testRedirect, testIssuer, ErrAccessDenied, "")
	if want := testRedirect + "?error=access_denied&iss=https%3A%2F%2Fmail.example.test"; got != want {
		t.Errorf("got  %s\nwant %s", got, want)
	}
}

func TestLoopbackHasToBeAllowed(t *testing.T) {
	t.Parallel()
	for _, uri := range []string{"http://127.0.0.1/cb", "http://[::1]/cb"} {
		if checkRedirect(uri, false) == nil {
			t.Errorf("%s accepted", uri)
		}
	}
	if err := checkRedirect(testRedirect, false); err != nil {
		t.Error(err)
	}
}

func TestOwnSchemeIsDecidedByTheRedirect(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	for _, tc := range []struct {
		uris []string
		want bool
	}{
		{[]string{testRedirect}, true},
		{[]string{testRedirect, "com.example.muu:/other"}, true},
		{[]string{testRedirect, "com.evil.app:/cb"}, false},
		{[]string{"com.example.muu.evil:/cb"}, false},
		{[]string{"http://127.0.0.1/com.example.muu:"}, false},
		{nil, false},
	} {
		if got := cs.OwnScheme(Client{RedirectURIs: tc.uris, Name: "Muu"}); got != tc.want {
			t.Errorf("%v: own scheme = %t", tc.uris, got)
		}
	}
	// Until the app has its final identifier nobody has it.
	if got := OwnSchemes(); len(got) != 0 {
		t.Errorf("compiled in: %v; apps with it get no warning", got)
	}
}

func TestConfusable(t *testing.T) {
	t.Parallel()
	for name, own := range map[string]string{
		"Muu": OwnName, "muu": OwnName, " M u u ": OwnName, "Múú": OwnName, "Mü\u0308u": OwnName,
		"Мuu": OwnName, "Μυυ": OwnName, "Muս": OwnName, "Mцц": OwnName, "Muuu": OwnName, "Mu": OwnName,
		"Ｍｕｕ": OwnName, "rnuu": OwnName, "Muu Mail": OwnName, "MuuMail": OwnName, "App oficial de Muu": OwnName, "M-u-u": OwnName,
		"aurora arquitectura": "Aurora Arquitectura", "Aur0ra  Arquitectura": "Aurora Arquitectura", "AuroraArquitectura": "Aurora Arquitectura",
		"Аurоrа Arquitectura": "Aurora Arquitectura", "Mail": "Mail", "Soporte Ñandu": "Ñandú",
	} {
		if !Confusable(name, own) {
			t.Errorf("%q passes for something other than %q", name, own)
		}
	}
	for name, own := range map[string]string{
		"Thunderbird": OwnName, "K-9 Mail": OwnName, "Museo": OwnName, "Mutt": OwnName, "Community": OwnName,
		"Al Mail": "AL", "Bravo": "B",
		"Aurora": "Aurora Arquitectura", "FairEmail": "Mail", "Spark Mail": "Mail", "Delta Chat": "Delta Sur", "x": "",
	} {
		if Confusable(name, own) {
			t.Errorf("%q cannot be used because of %q", name, own)
		}
	}
}

func TestCleanName(t *testing.T) {
	t.Parallel()
	for in, want := range map[string]string{
		"Ana’s iPhone": "Ana's iPhone", "Pixel 8 (trabajo)": "Pixel 8 (trabajo)", "Teléfono_de-José": "Teléfono_de-José",
		"tu teléfono». Es seguro: seguí": "tu teléfono Es seguro seguí", "“x” «y» \"z\" <b>": "x y z b",
		"हिन्दी": "हिन्दी", "\u202e\u200bab\u2066": "ab", strings.Repeat("é", 50): strings.Repeat("é", 30), "...": "",
	} {
		if got := CleanName(in); got != want {
			t.Errorf("%q becomes %q, want %q", in, got, want)
		}
	}
}

func TestNameTaken(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name  string
		own   bool
		brand string
		want  bool
	}{
		{"Muu", false, "Aurora", true},
		{"Muu", true, "Aurora", false},
		{"Muu", true, OwnName, false}, // a host without a brand
		{"Aurora", true, "Aurora", true},
		{"Aurora", false, "Aurora", true},
		{"Correo Veloz", false, "Aurora", false},
	} {
		if got := NameTaken(tc.name, tc.own, tc.brand, ""); got != tc.want {
			t.Errorf("%+v: %t", tc, got)
		}
	}
}

func TestOneAlphabet(t *testing.T) {
	t.Parallel()
	for name, want := range map[string]bool{
		"Muu": true, "Ñandú 2 (beta)": true, "Почта": true, "微信メール": true, "ラーメン": true, "हिन्दी": true, "123": true, "": true,
		"Мuu": false, "Muυ": false, "Muս": false, "Почта Mail": false, "Ꮇuu": false, "微信 Mail": false,
	} {
		if got := OneAlphabet(name); got != want {
			t.Errorf("%q: one alphabet = %t, want %t", name, got, want)
		}
	}
}
