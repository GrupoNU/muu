package relay

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

const (
	testTeam     = "TEAM000000"
	testKeyOne   = "KEYONE0000"
	testKeyTwo   = "KEYTWO0000"
	fakeAccepted = ""
)

// fakeApple is an HTTP/2 stand-in for APNs.
type fakeApple struct {
	*httptest.Server
	t    *testing.T
	keys map[string]*ecdsa.PublicKey

	mu       sync.Mutex
	requests []appleRequest
	owners   map[string]string // connection -> the key it was first used with
	// answer decides each response; nil accepts everything.
	answer func(appleRequest) (status int, reason string)
}

type appleRequest struct {
	*http.Request
	body   []byte
	kid    string
	issued time.Time
	bearer string
}

func newFakeApple(t *testing.T, keys ...APNsKey) *fakeApple {
	t.Helper()
	f := &fakeApple{t: t, keys: map[string]*ecdsa.PublicKey{}, owners: map[string]string{}}
	for _, k := range keys {
		f.keys[k.ID] = &k.Key.PublicKey
	}
	f.Server = httptest.NewUnstartedServer(http.HandlerFunc(f.serve))
	f.EnableHTTP2 = true
	f.StartTLS()
	t.Cleanup(f.Close)
	return f
}

func (f *fakeApple) serve(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	got := appleRequest{Request: r, body: body}
	f.mu.Lock()
	defer f.mu.Unlock()
	if r.ProtoMajor != 2 {
		f.t.Errorf("the request came over %s; APNs speaks only HTTP/2", r.Proto)
	}
	got.bearer = strings.TrimPrefix(r.Header.Get("Authorization"), "bearer ")
	got.kid, got.issued = f.checkToken(got.bearer)
	f.requests = append(f.requests, got)
	// "Apple ties a connection to the first key": UnrelatedKeyIdInToken.
	owner := got.kid + " in " + r.Host
	if first, used := f.owners[r.RemoteAddr]; used && first != owner {
		f.t.Errorf("a connection opened with %s was used with %s", first, owner)
	}
	f.owners[r.RemoteAddr] = owner
	status, reason := http.StatusOK, fakeAccepted
	if f.answer != nil {
		status, reason = f.answer(got)
	}
	w.WriteHeader(status)
	if status != http.StatusOK {
		_, _ = fmt.Fprintf(w, `{"reason":%q}`, reason)
	}
}

// checkToken verifies a provider token the way Apple documents it.
func (f *fakeApple) checkToken(token string) (string, time.Time) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		f.t.Errorf("the provider token has %d parts", len(parts))
		return "", time.Time{}
	}
	var header struct{ Alg, Kid string }
	var claims struct {
		Iss string
		Iat int64
	}
	for i, into := range []any{&header, &claims} {
		raw, err := base64.RawURLEncoding.DecodeString(parts[i])
		if err == nil {
			err = json.Unmarshal(raw, into)
		}
		if err != nil {
			f.t.Errorf("provider token: %v", err)
		}
	}
	sig, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil || len(sig) != 64 || header.Alg != "ES256" || claims.Iss != testTeam {
		f.t.Errorf("provider token: alg %s, iss %s, %d-byte signature, %v", header.Alg, claims.Iss, len(sig), err)
		return "", time.Time{}
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	key := f.keys[header.Kid]
	if key == nil || !ecdsa.Verify(key, digest[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		f.t.Errorf("the provider token does not verify under key %s", header.Kid)
	}
	return header.Kid, time.Unix(claims.Iat, 0)
}

func (f *fakeApple) seen() []appleRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]appleRequest(nil), f.requests...)
}

func (f *fakeApple) answerWith(fn func(appleRequest) (int, string)) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.answer = fn
}

type apnsRig struct {
	*APNs
	apple *fakeApple
	log   *bytes.Buffer
	now   time.Time
}

func newAPNsRig(t *testing.T, keyIDs ...string) *apnsRig {
	t.Helper()
	r := &apnsRig{log: &bytes.Buffer{}, now: testStart}
	keys := make([]APNsKey, 0, len(keyIDs))
	for _, id := range keyIDs {
		key, err := webpush.GenerateKey()
		if err != nil {
			t.Fatal(err)
		}
		keys = append(keys, APNsKey{ID: id, Key: key})
	}
	r.apple = newFakeApple(t, keys...)
	roots := x509.NewCertPool()
	roots.AddCert(r.apple.Certificate())
	var err error
	r.APNs, err = NewAPNs(APNsOptions{
		TeamID: testTeam, Keys: keys,
		Logger: slog.New(slog.NewJSONHandler(r.log, nil)),
		Now:    func() time.Time { return r.now },
		roots:  roots,
	})
	if err != nil {
		t.Fatal(err)
	}
	// Apple's real host names, so that the environments stay distinct, dialed to
	// the fake. The certificate is the test server's.
	address, err := url.Parse(r.apple.URL)
	if err != nil {
		t.Fatal(err)
	}
	for _, key := range r.keys {
		for _, client := range key.clients {
			transport, ok := client.Transport.(*http.Transport)
			if !ok {
				t.Fatal("unexpected transport")
			}
			transport.TLSClientConfig.ServerName = "example.com"
			dial := transport.DialContext
			transport.DialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
				return dial(ctx, network, address.Host)
			}
		}
	}
	return r
}

func testNotification(class Class) Notification {
	return Notification{
		Platform: PlatformAPNs, App: testApp, Token: testDevice, Class: class,
		TTL: 48 * time.Hour, Body: bytes.Repeat([]byte{0xfb}, webpush.BodySize),
	}
}

func (r *apnsRig) push(t *testing.T, class Class) Result {
	t.Helper()
	return r.Push(t.Context(), testNotification(class))
}

func TestAPNsVisibleRequest(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	n := testNotification(ClassVisible)
	n.Topic = strings.Repeat("t", 32)
	if got := r.Push(t.Context(), n); got.Outcome != Accepted {
		t.Fatalf("outcome = %+v", got)
	}
	req := r.apple.seen()[0]
	if req.Method != http.MethodPost || req.URL.Path != "/3/device/"+testDevice {
		t.Errorf("%s %s", req.Method, req.URL.Path)
	}
	for name, want := range map[string]string{
		"apns-push-type": "alert", "apns-priority": "10", "apns-topic": testApp,
		"apns-expiration":  fmt.Sprint(testStart.Add(48 * time.Hour).Unix()),
		"apns-collapse-id": n.Topic,
	} {
		if got := req.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	// Written out whole: this is the contract with the app's extension.
	want := `{"aps":{"alert":{"title-loc-key":"push_fallback_title","loc-key":"push_fallback_body"},` +
		`"mutable-content":1,"sound":"default"},"muu":{"v":1,"m":"` + base64.RawURLEncoding.EncodeToString(n.Body) + `"}}`
	if string(req.body) != want {
		t.Errorf("payload = %s\nwant %s", req.body, want)
	}
	if len(req.body) > 3000 {
		t.Errorf("the payload is %d bytes; §6.2 budgets about 2.9 KB of Apple's 4 KB", len(req.body))
	}
}

func TestAPNsSilentRequest(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	n := testNotification(ClassSilent)
	n.TTL = 0
	if got := r.Push(t.Context(), n); got.Outcome != Accepted {
		t.Fatalf("outcome = %+v", got)
	}
	req := r.apple.seen()[0]
	for name, want := range map[string]string{
		"apns-push-type": "background", "apns-priority": "5", "apns-expiration": "0", "apns-collapse-id": "",
	} {
		if got := req.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}
	if !strings.HasPrefix(string(req.body), `{"aps":{"content-available":1},"muu":`) {
		t.Errorf("payload = %.80s", req.body)
	}
}

func TestLargestConfigurableBodyFitsAPNs(t *testing.T) {
	n := testNotification(ClassVisible)
	n.Body = make([]byte, MaxAPNsBody)
	if _, err := apnsBody(n); err != nil {
		t.Error(err)
	}
	n.Body = make([]byte, MaxAPNsBody+200)
	if _, err := apnsBody(n); err == nil {
		t.Error("a payload over 4096 bytes was built")
	}
}

func TestAPNsProviderTokenRenewal(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	for _, step := range []time.Duration{0, 19 * time.Minute, 30 * time.Minute, 2 * time.Minute} {
		r.now = r.now.Add(step)
		r.push(t, ClassVisible)
	}
	seen := r.apple.seen()
	if seen[1].bearer != seen[0].bearer || seen[2].bearer != seen[0].bearer {
		t.Error("the token was renewed before fifty minutes")
	}
	if seen[3].bearer == seen[0].bearer {
		t.Error("the token was not renewed after fifty minutes")
	}
	if !seen[3].issued.Equal(r.now) {
		t.Errorf("iat = %s, want %s", seen[3].issued, r.now)
	}
}

// Apple calls the token expired. If it is over twenty minutes old a new one may
// fix it; if it is younger, renewing would only earn TooManyProviderTokenUpdates.
func TestAPNsExpiredProviderToken(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	r.push(t, ClassVisible)
	stale := r.apple.seen()[0].bearer
	r.apple.answerWith(func(q appleRequest) (int, string) {
		if q.bearer == stale {
			return 403, "ExpiredProviderToken"
		}
		return 200, fakeAccepted
	})

	r.now = r.now.Add(19 * time.Minute)
	if got := r.push(t, ClassVisible); got.Outcome != Unavailable {
		t.Errorf("with a 19-minute-old token: %+v, want Unavailable", got)
	}
	for _, q := range r.apple.seen() {
		if q.bearer != stale {
			t.Fatal("a token was renewed within twenty minutes")
		}
	}
	r.now = r.now.Add(2 * time.Minute)
	if got := r.push(t, ClassVisible); got.Outcome != Accepted {
		t.Errorf("with a 21-minute-old token: %+v, want Accepted after renewing", got)
	}
}

// Two notifications in flight when the token expires: the second one must use
// the replacement the first one made, not conclude that the key is bad.
func TestAPNsRequestsInFlightShareOneRenewal(t *testing.T) {
	c := newAPNsRig(t, testKeyOne).keys[0]
	stale, _, err := c.token(testStart, "")
	if err != nil {
		t.Fatal(err)
	}
	later := testStart.Add(30 * time.Minute)
	first, ok1, _ := c.token(later, stale)
	second, ok2, _ := c.token(later, stale)
	if !ok1 || !ok2 || first == stale || second != first {
		t.Errorf("first usable %v, second usable %v, shared %v", ok1, ok2, first == second)
	}
	if _, ok, _ := c.token(later, first); ok {
		t.Error("a token renewed a moment ago was renewed again")
	}
}

func TestAPNsReasonTranslation(t *testing.T) {
	cases := []struct {
		status  int
		reason  string
		outcome Outcome
		retry   time.Duration
	}{
		{410, "Unregistered", DeviceGone, 0},
		{410, "ExpiredToken", DeviceGone, 0},
		{400, "BadDeviceToken", InvalidToken, 0},
		{400, "DeviceTokenNotForTopic", InvalidToken, 0},
		{429, "TooManyRequests", RateLimited, time.Minute},
		{429, "TooManyProviderTokenUpdates", Unavailable, time.Minute},
		{400, "TopicDisallowed", Unavailable, time.Minute},
		{400, "BadTopic", Unavailable, time.Minute},
		{500, "InternalServerError", Unavailable, 15 * time.Minute},
		{503, "ServiceUnavailable", Unavailable, 15 * time.Minute},
		{503, "Shutdown", Unavailable, 15 * time.Minute},
		{413, "PayloadTooLarge", Rejected, 0},
		{400, "BadPriority", Rejected, 0},
		{404, "BadPath", Rejected, 0},
	}
	for _, tc := range cases {
		r := newAPNsRig(t, testKeyOne)
		r.apple.answerWith(func(appleRequest) (int, string) { return tc.status, tc.reason })
		got := r.push(t, ClassVisible)
		if got.Outcome != tc.outcome || got.Reason != tc.reason || got.RetryAfter != tc.retry {
			t.Errorf("%d %s = %+v, want outcome %d after %s", tc.status, tc.reason, got, tc.outcome, tc.retry)
		}
		if n := len(r.apple.seen()); n != 1 {
			t.Errorf("%s: sent %d times; the retries are the sender's", tc.reason, n)
		}
	}

	// Fifteen minutes is Apple's floor, whatever a header says; a longer wait
	// is respected.
	apple := newAPNsRig(t, testKeyOne)
	for asked, want := range map[time.Duration]time.Duration{time.Minute: 15 * time.Minute, 40 * time.Minute: 40 * time.Minute} {
		got := apple.translate(apnsAnswer{status: 503, reason: "ServiceUnavailable", retryAfter: asked}, testNotification(ClassVisible))
		if got.RetryAfter != want {
			t.Errorf("a 503 asking for %s waits %s, want %s", asked, got.RetryAfter, want)
		}
	}

	r := newAPNsRig(t, testKeyOne)
	r.apple.answerWith(func(appleRequest) (int, string) { return 418, testDevice })
	if got := r.push(t, ClassVisible); got.Outcome != Rejected || got.Reason != "other" {
		t.Errorf("an unknown reason = %+v; it must not be repeated", got)
	}
}

// What a Muu server is told when Apple refuses the RELAY's key: 503. A 403 would
// make every one of them blame its own.
func TestRefusedRelayCredentialIs503Never403(t *testing.T) {
	for reason := range apnsCredentialReasons {
		apns := newAPNsRig(t, testKeyOne)
		apns.apple.answerWith(func(appleRequest) (int, string) { return 403, reason })
		r := newRig(t, func(o *Options) { o.Providers = map[Platform]Provider{PlatformAPNs: apns} })
		expect(t, reason, r.push(r.sealed()), http.StatusServiceUnavailable, codeUnavailable)
		if !strings.Contains(apns.log.String(), `"level":"ERROR"`) || !strings.Contains(apns.log.String(), reason) {
			t.Errorf("%s: no error in the log: %s", reason, apns.log)
		}
		apns.apple.answerWith(nil)
		apns.now = apns.now.Add(credentialPause)
		expect(t, reason+" fixed", r.push(r.sealed()), http.StatusCreated, "")
	}
	// "The specified action is not allowed" is about one notification. It must
	// not be blamed on the key, nor reach a server as a 403.
	apns := newAPNsRig(t, testKeyOne, testKeyTwo)
	apns.apple.answerWith(func(appleRequest) (int, string) { return 403, "Forbidden" })
	r := newRig(t, func(o *Options) { o.Providers = map[Platform]Provider{PlatformAPNs: apns} })
	expect(t, "Forbidden", r.push(r.sealed()), http.StatusBadGateway, codeProviderError)
	if n := len(apns.apple.seen()); n != 1 {
		t.Errorf("Forbidden: %d keys tried", n)
	}
}

// Pausing a platform silences everybody, so it takes the relay's own token
// failing, or several servers refused with nothing accepted in between.
func TestAPNsPauseNeedsMoreThanOneServer(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	refuse := func(appleRequest) (int, string) { return 403, "InvalidProviderToken" }
	push := func(sender string) Result {
		n := testNotification(ClassVisible)
		n.Sender = sender
		return r.Push(t.Context(), n)
	}
	r.apple.answerWith(refuse)
	for range 20 {
		if got := push("one"); got.Outcome != Unavailable {
			t.Fatalf("%+v", got)
		}
	}
	push("two")
	r.apple.answerWith(nil)
	if got := push("three"); got.Outcome != Accepted {
		t.Fatalf("one insistent server paused the platform: %+v", got)
	}
	// Something accepted starts the count over: these are the first two of a new one.
	r.apple.answerWith(refuse)
	push("four")
	push("five")
	before := len(r.apple.seen())
	push("six")
	push("seven")
	if n := len(r.apple.seen()); n != before+1 {
		t.Errorf("%d requests after three servers were refused, want the third one's alone", n-before)
	}
	if n := strings.Count(r.log.String(), "Apple refused an APNs key"); n != 1 {
		t.Errorf("%d log lines in one minute, want 1", n)
	}
	if n := strings.Count(r.log.String(), "the platform is paused"); n != 1 {
		t.Errorf("%d lines say it is paused, want 1", n)
	}
}

// A token signed this second that Apple already calls expired is our clock, not
// anybody's message.
func TestAPNsPausesAtOnceWhenItsOwnFreshTokenIsExpired(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	r.push(t, ClassVisible)
	r.now = r.now.Add(21 * time.Minute)
	r.apple.answerWith(func(appleRequest) (int, string) { return 403, "ExpiredProviderToken" })
	r.push(t, ClassVisible)
	before := len(r.apple.seen())
	if got := r.push(t, ClassVisible); got.Outcome != Unavailable || len(r.apple.seen()) != before {
		t.Errorf("%+v, and Apple was asked again", got)
	}
}

// Apple restricts new team keys to one environment. With one key for each,
// nobody says which is which: each environment finds its own and remembers it.
func TestAPNsEnvironmentsFindAndRememberTheirKeys(t *testing.T) {
	r := newAPNsRig(t, testKeyOne, testKeyTwo)
	belongs := map[string]string{testKeyOne: apnsProduction, testKeyTwo: apnsSandbox}
	r.apple.answerWith(func(q appleRequest) (int, string) {
		if belongs[q.kid] != "https://"+q.Host {
			return 403, "BadEnvironmentKeyIdInToken"
		}
		return 200, fakeAccepted
	})
	push := func(p Platform) {
		t.Helper()
		n := testNotification(ClassVisible)
		n.Platform = p
		if got := r.Push(t.Context(), n); got.Outcome != Accepted {
			t.Fatalf("%s: %+v", p, got)
		}
	}
	for range 3 {
		push(PlatformAPNs)
		push(PlatformAPNsSandbox)
	}
	// The sandbox tried the first key once, the production never the second.
	want := []string{testKeyOne, testKeyOne, testKeyTwo, testKeyOne, testKeyTwo, testKeyOne, testKeyTwo}
	if got := kids(r.apple.seen()); !slices.Equal(got, want) {
		t.Errorf("keys used: %v\nwant       %v", got, want)
	}
	r.now = r.now.Add(5 * time.Minute)
	for _, p := range []Platform{PlatformAPNs, PlatformAPNsSandbox} {
		if age, ok := r.TokenAge(p); !ok || age != 5*time.Minute {
			t.Errorf("%s: TokenAge = %s, %v", p, age, ok)
		}
	}
}

// A refused key closes its connections, which hides sharing whenever nothing else
// is in flight. So this uses the keys one after the other with nothing refused.
func TestAPNsEachKeyHasItsOwnConnections(t *testing.T) {
	r := newAPNsRig(t, testKeyOne, testKeyTwo)
	connections := map[string]bool{}
	for range 2 {
		for _, key := range r.keys {
			for platform, env := range r.environments {
				n := testNotification(ClassVisible)
				n.Platform = platform
				if answer := r.post(t.Context(), key, env, n, []byte("{}"), ""); answer.status != http.StatusOK {
					t.Fatalf("%+v", answer)
				}
			}
		}
	}
	for _, q := range r.apple.seen() { // which also fails on a connection used with two keys
		connections[q.RemoteAddr] = true
	}
	if len(connections) != 4 {
		t.Errorf("%d connections for two keys in two environments, want 4", len(connections))
	}
}

// Rotating production without letting go of the sandbox takes more than two
// keys at once, and the good one may be the last.
func TestAPNsTriesEveryKey(t *testing.T) {
	r := newAPNsRig(t, testKeyOne, testKeyTwo, "KEYTHREE00", "KEYFOUR000")
	r.apple.answerWith(func(q appleRequest) (int, string) {
		if q.kid != "KEYFOUR000" {
			return 403, "InvalidProviderToken"
		}
		return 200, fakeAccepted
	})
	for range 2 {
		if got := r.push(t, ClassVisible); got.Outcome != Accepted {
			t.Fatalf("%+v", got)
		}
	}
	if n := len(r.apple.seen()); n != 5 {
		t.Errorf("%d requests, want four to find the key and one to use it", n)
	}
}

func kids(requests []appleRequest) []string {
	out := make([]string, 0, len(requests))
	for _, r := range requests {
		out = append(out, r.kid)
	}
	return out
}

func TestAPNsReusesItsConnection(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	for range 5 {
		r.push(t, ClassVisible)
	}
	for _, q := range r.apple.seen() {
		if q.RemoteAddr != r.apple.seen()[0].RemoteAddr {
			t.Fatal("a new connection was opened for each notification")
		}
	}
}

func TestAPNsUnreachable(t *testing.T) {
	r := newAPNsRig(t, testKeyOne)
	r.apple.Close()
	if got := r.push(t, ClassVisible); got.Outcome != Unavailable || got.Reason != "network" || got.RetryAfter != 30*time.Second {
		t.Errorf("unreachable = %+v", got)
	}
}

func TestParseAPNsKey(t *testing.T) {
	key, err := webpush.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	p8 := pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})
	if got, err := ParseAPNsKey(p8); err != nil || !got.Equal(key) {
		t.Errorf("ParseAPNsKey: %v", err)
	}
	for name, bad := range map[string][]byte{
		"empty": nil, "not PEM": []byte("hello"),
		"garbage": pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: []byte("x")}),
	} {
		if _, err := ParseAPNsKey(bad); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	for name, opts := range map[string]APNsOptions{
		"team id": {TeamID: "short", Keys: []APNsKey{{testKeyOne, key}}, Logger: slog.Default()},
		"key id":  {TeamID: testTeam, Keys: []APNsKey{{"short", key}}, Logger: slog.Default()},
		"no key":  {TeamID: testTeam, Logger: slog.Default()},
	} {
		if _, err := NewAPNs(opts); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}
