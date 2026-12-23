package relay

import (
	"net/http"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

func TestDeliveryReachesThePlatform(t *testing.T) {
	r := newRig(t)
	reg := r.registered(PlatformAPNs, strings.ToUpper(testDevice))
	if want := testStart.Add(90 * 24 * time.Hour); !reg.ExpiresAt.Equal(want) {
		t.Errorf("expiresAt = %s, want %s", reg.ExpiresAt, want)
	}

	w := r.push(reg.Endpoint, setHeader("Topic", "abc_-1"), setHeader("Urgency", "low"))
	expect(t, "silent push", w, http.StatusCreated, "")
	if got := w.Header().Get("TTL"); got != "172800" {
		t.Errorf("TTL in the response = %q", got)
	}
	if r.provider.calls() != 1 {
		t.Fatalf("%d calls to the platform", r.provider.calls())
	}
	n := r.provider.got[0]
	if n.Platform != PlatformAPNs || n.App != testApp || n.Token != testDevice || n.Class != ClassSilent ||
		n.TTL != 48*time.Hour || n.Topic != "abc_-1" || len(n.Body) != webpush.BodySize {
		t.Errorf("the platform was given %+v", n)
	}
}

func TestUrgencyDecidesTheClassAndTTLIsBounded(t *testing.T) {
	r := newRig(t)
	for urgency, want := range map[string]Class{
		"": ClassVisible, "normal": ClassVisible, "high": ClassVisible, "low": ClassSilent, "very-low": ClassSilent,
	} {
		change := setHeader("Urgency", urgency)
		if urgency == "" {
			change = dropHeader("Urgency")
		}
		expect(t, urgency, r.push(r.sealed(func(reg *registration) { reg.platform = PlatformFCM }), change), http.StatusCreated, "")
		if got := r.provider.got[len(r.provider.got)-1].Class; got != want {
			t.Errorf("urgency %q is %s, want %s", urgency, got, want)
		}
	}
	for ttl, want := range map[string]time.Duration{
		"0": 0, "60": time.Minute, "2592000": maxTTL, "2592001": maxTTL, "99999999999999999999999": maxTTL,
	} {
		expect(t, ttl, r.push(r.sealed(), setHeader("TTL", ttl)), http.StatusCreated, "")
		if got := r.provider.got[len(r.provider.got)-1].TTL; got != want {
			t.Errorf("TTL %s became %s, want %s", ttl, got, want)
		}
	}
}

// Every refusal of L2-push §10.2 that the relay decides by itself. In all of
// them the platform must hear nothing.
func TestRefusalsNeverReachThePlatform(t *testing.T) {
	r := newRig(t)
	good := r.sealed()
	stranger := newSender(t)
	audience := func(aud string) string {
		return r.signer.sign(`{"aud":"` + aud + `","exp":` + strconv.FormatInt(r.now.Add(time.Hour).Unix(), 10) + `}`)
	}
	auth := func(value string) func(*http.Request) { return setHeader("Authorization", value) }
	big := webpush.BodySize + 1

	cases := []struct {
		name     string
		endpoint string
		change   func(*http.Request)
		status   int
		code     string
	}{
		{"declared too large", good, setBody(big, true), 413, codeTooLarge},
		{"undeclared too large", good, setBody(big, false), 413, codeTooLarge},
		{"empty", good, setBody(0, true), 400, codeBadRequest},
		{"no TTL", good, dropHeader("TTL"), 400, codeBadRequest},
		{"negative TTL", good, setHeader("TTL", "-1"), 400, codeBadRequest},
		{"TTL in words", good, setHeader("TTL", "soon"), 400, codeBadRequest},
		{"no encoding", good, dropHeader("Content-Encoding"), 400, codeBadRequest},
		{"old encoding", good, setHeader("Content-Encoding", "aesgcm"), 400, codeBadRequest},
		{"unknown urgency", good, setHeader("Urgency", "urgent"), 400, codeBadRequest},
		{"topic too long", good, setHeader("Topic", strings.Repeat("a", 33)), 400, codeBadRequest},
		{"topic alphabet", good, setHeader("Topic", "a b"), 400, codeBadRequest},
		{"repeated header", good, func(q *http.Request) { q.Header.Add("TTL", "1") }, 400, codeBadRequest},

		{"no credentials", good, dropHeader("Authorization"), 401, codeVAPIDMissing},
		{"other scheme", good, auth("Bearer abc"), 401, codeVAPIDMissing},

		{"garbled capsule", good[:len(good)-4] + "AAAA", nil, 404, codeEndpointUnknown},
		{"unknown kid", strings.Replace(good, "/k1.", "/k7.", 1), nil, 404, codeEndpointUnknown},
		{"expired", r.sealed(func(g *registration) { g.expires = r.now }), nil, 404, codeEndpointUnknown},
		{"app no longer served", r.sealed(func(g *registration) { g.app = "com.example.other" }), nil, 404, codeEndpointUnknown},
		{"other version", strings.Replace(good, "/v1/", "/v2/", 1), nil, 404, codeEndpointUnknown},

		{"another server's key", good, auth(stranger.sign(r.claims(time.Hour))), 403, codeKeyMismatch},
		{"malformed credentials", good, auth("vapid t=x"), 403, codeVAPIDInvalid},
		{"token for another service", good, auth(audience("https://push.example.net")), 403, codeVAPIDInvalid},
		{"exp in 48 hours", good, auth(r.signer.sign(r.claims(48 * time.Hour))), 403, codeVAPIDInvalid},
		{"expired token", good, auth(r.signer.sign(r.claims(-time.Hour))), 403, codeVAPIDInvalid},
	}
	for _, tc := range cases {
		change := tc.change
		if change == nil {
			change = func(*http.Request) {}
		}
		expect(t, tc.name, r.push(tc.endpoint, change), tc.status, tc.code)
	}
	if n := r.provider.calls(); n != 0 {
		t.Errorf("%d refused requests reached the platform", n)
	}
	expect(t, "control", r.push(good), http.StatusCreated, "")
}

// The key in the capsule is what ties an endpoint to one server. A signature
// that verifies under some OTHER key must not be enough.
func TestSignedByTheWrongKeyIsAMismatchNotADelivery(t *testing.T) {
	r := newRig(t)
	stranger := newSender(t)
	w := r.push(r.sealed(), setHeader("Authorization", stranger.sign(r.claims(time.Hour))))
	expect(t, "stranger", w, http.StatusForbidden, codeKeyMismatch)
	if r.provider.calls() != 0 {
		t.Error("another server delivered to this device")
	}
}

func TestBlockedKey(t *testing.T) {
	sender := newSender(t)
	key, err := webpush.ParsePublicKey(sender.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	for name, entry := range map[string]string{"whole key": sender.PublicKey(), "fingerprint": fingerprint(key)} {
		denied, err := ParseDenyList("# reported\n" + entry + "\n")
		if err != nil {
			t.Fatal(err)
		}
		r := newRig(t, func(o *Options) { o.Denied = denied })
		r.signer = sender
		expect(t, name, r.push(r.sealed()), http.StatusForbidden, codeKeyBlocked)
		expect(t, name+" registering", r.registerAs(testPeer, PlatformAPNs, testDevice, sender.PublicKey()), http.StatusForbidden, codeKeyBlocked)
		if r.provider.calls() != 0 {
			t.Errorf("%s: a blocked key reached the platform", name)
		}
	}
	if _, err := ParseDenyList("not a key\n"); err == nil {
		t.Error("a deny list with an unreadable entry was accepted: someone thinks a key is blocked")
	}
}

// A verified token is remembered, but only for its key and only until it
// expires.
func TestVerifiedTokensAreCachedSafely(t *testing.T) {
	r := newRig(t)
	endpoint := r.sealed(func(g *registration) { g.expires = r.now.Add(30 * 24 * time.Hour) })
	header := setHeader("Authorization", r.signer.sign(r.claims(time.Hour)))
	for range 2 {
		expect(t, "within its life", r.push(endpoint, header), http.StatusCreated, "")
	}
	if len(r.server.verified) != 1 {
		t.Errorf("%d cached tokens, want 1", len(r.server.verified))
	}
	r.now = r.now.Add(2 * time.Hour)
	expect(t, "after it expired", r.push(endpoint, header), http.StatusForbidden, codeVAPIDInvalid)
	r.server.sweep()
	if len(r.server.verified) != 0 {
		t.Error("an expired token stays cached")
	}

	// The same token presented with a stranger's key, to the stranger's own
	// endpoint: the cache must not vouch for the pair.
	r.now = testStart
	expect(t, "prime the cache", r.push(endpoint, header), http.StatusCreated, "")
	stranger := newSender(t)
	strangerKey, err := webpush.ParsePublicKey(stranger.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	own := r.sealed(func(g *registration) { g.vapidKey = strangerKey })
	forged := r.signer.sign(r.claims(time.Hour))
	forged = forged[:strings.Index(forged, ", k=")] + ", k=" + stranger.PublicKey()
	expect(t, "borrowed token", r.push(own, setHeader("Authorization", forged)), http.StatusForbidden, codeVAPIDInvalid)
}

func TestPlatformOutcomes(t *testing.T) {
	cases := []struct {
		result Result
		status int
		code   string
		retry  string
	}{
		{Result{Outcome: DeviceGone, Reason: "Unregistered"}, 410, codeDeviceGone, ""},
		{Result{Outcome: InvalidToken, Reason: "BadDeviceToken"}, 410, codeDeviceGone, ""},
		{Result{Outcome: RateLimited, Reason: "TooManyRequests", RetryAfter: 90 * time.Second}, 429, codeRateLimited, "90"},
		{Result{Outcome: Unavailable, Reason: "ServiceUnavailable", RetryAfter: 1500 * time.Millisecond}, 503, codeUnavailable, "2"},
		{Result{Outcome: Rejected, Reason: "other"}, 502, codeProviderError, ""},
	}
	for _, tc := range cases {
		r := newRig(t)
		r.provider.result = tc.result
		w := r.push(r.sealed())
		expect(t, tc.result.Reason, w, tc.status, tc.code)
		if got := w.Header().Get("Retry-After"); got != tc.retry {
			t.Errorf("%s: Retry-After = %q, want %q", tc.result.Reason, got, tc.retry)
		}
	}
}

func TestSaturationIs503(t *testing.T) {
	limits := DefaultLimits()
	limits.Concurrent = 1
	r := newRig(t, func(o *Options) { o.Limits = limits })
	entered, release := make(chan struct{}), make(chan struct{})
	r.provider.hook = func() { entered <- struct{}{}; <-release }
	first, second := r.sealed(), r.sealed()
	done := make(chan int)
	go func() { done <- r.push(first).Code }()
	<-entered
	expect(t, "second", r.push(second), http.StatusServiceUnavailable, codeUnavailable)
	close(release)
	if code := <-done; code != http.StatusCreated {
		t.Errorf("first = %d", code)
	}
}

func TestPanicIsContained(t *testing.T) {
	r := newRig(t)
	r.provider.hook = func() { panic("a value quoting " + testDevice) }
	expect(t, "panic", r.push(r.sealed()), http.StatusServiceUnavailable, codeUnavailable)
	if strings.Contains(r.log.String(), testDevice) {
		t.Error("the panic value was logged")
	}
}

func TestRoutes(t *testing.T) {
	r := newRig(t)
	for _, tc := range []struct {
		method, path string
		status       int
	}{
		{"GET", "/p/v1/k1.x", 405}, {"GET", "/v1/registrations", 405}, {"POST", "/v1/status", 405},
		{"GET", "/", 404}, {"POST", "//p/v1/k1.x", 404}, {"POST", "/p/v1", 404},
	} {
		req, err := http.NewRequest(tc.method, "http://relay"+tc.path, http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		req.RemoteAddr = testPeer
		if w := r.do(req); w.Code != tc.status {
			t.Errorf("%s %s = %d, want %d", tc.method, tc.path, w.Code, tc.status)
		}
	}
	req, _ := http.NewRequest(http.MethodGet, "http://relay/v1/status", http.NoBody)
	w := r.do(req)
	for _, want := range []string{`"visiblePerEndpointPerHour":60`, `"platforms":["apns","apns-sandbox","fcm"]`, `"maxBody":2048`} {
		if !strings.Contains(w.Body.String(), want) {
			t.Errorf("status lacks %s: %s", want, w.Body)
		}
	}
}

func TestNewServerRefusals(t *testing.T) {
	r := newRig(t)
	for _, bad := range []string{"", "http://relay.example.com", "https://relay.example.com/path", "https://u:p@relay.example.com", "https://relay.example.com?x=1"} {
		opts := r.server.opts
		opts.PublicURL = bad
		if _, err := NewServer(opts); err == nil {
			t.Errorf("public URL %q accepted", bad)
		}
	}
	opts := r.server.opts
	opts.Providers = nil
	if _, err := NewServer(opts); err == nil {
		t.Error("a relay with no platform was accepted")
	}
}
