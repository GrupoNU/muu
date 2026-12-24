package relay

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

const (
	testOrigin = "https://relay.example.com"
	testApp    = "com.example.muu"
	testPeer   = "192.0.2.10:4711"
)

var (
	testStart = time.Unix(1_800_000_000, 0)
	// testDevice has the form of an APNs device token and belongs to nobody.
	testDevice = strings.Repeat("00fc13ad", 8)
	// testDroid has the form of an FCM registration and belongs to nobody.
	testDroid = strings.Repeat("dR0iD_-:", 18)
)

// fakeProvider answers what it is told and remembers what it was given.
type fakeProvider struct {
	mu     sync.Mutex
	result Result
	got    []Notification
	hook   func()
}

func (p *fakeProvider) Push(_ context.Context, n Notification) Result {
	if p.hook != nil {
		p.hook()
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	p.got = append(p.got, n)
	return p.result
}

func (p *fakeProvider) TokenAge(Platform) (time.Duration, bool) { return 90 * time.Second, true }

func (p *fakeProvider) calls() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.got)
}

// rig is a relay with a fake platform and a clock the test moves.
type rig struct {
	t        *testing.T
	server   *Server
	provider *fakeProvider
	log      *bytes.Buffer
	now      time.Time
	signer   *sender
}

// sender is a Muu server as the relay sees one: a key and the tokens it signs.
type sender struct {
	*webpush.Signer
	sign func(claims string) string
}

func newSender(t *testing.T) *sender {
	t.Helper()
	key, err := webpush.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	signer, err := webpush.NewSigner(key)
	if err != nil {
		t.Fatal(err)
	}
	return &sender{Signer: signer, sign: func(claims string) string {
		enc := base64.RawURLEncoding
		input := enc.EncodeToString([]byte(`{"typ":"JWT","alg":"ES256"}`)) + "." + enc.EncodeToString([]byte(claims))
		sig, err := webpush.SignES256(key, input)
		if err != nil {
			t.Fatal(err)
		}
		return "vapid t=" + input + "." + sig + ", k=" + signer.PublicKey()
	}}
}

func randomKey(t *testing.T) string {
	t.Helper()
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(b)
}

func newSealer(t *testing.T, text string) *Sealer {
	t.Helper()
	s, err := ParseSealKeys(text)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func newRig(t *testing.T, change ...func(*Options)) *rig {
	t.Helper()
	r := &rig{t: t, provider: &fakeProvider{}, log: &bytes.Buffer{}, now: testStart, signer: newSender(t)}
	revocations, err := OpenRevocations(filepath.Join(t.TempDir(), "revocations"), r.now)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = revocations.Close() })
	opts := Options{
		PublicURL:   testOrigin,
		Sealer:      newSealer(t, "k1:"+randomKey(t)),
		MACKey:      []byte("a test MAC key"),
		Revocations: revocations,
		Providers:   map[Platform]Provider{PlatformAPNs: r.provider, PlatformAPNsSandbox: r.provider, PlatformFCM: r.provider},
		Apps:        map[Platform][]string{PlatformAPNs: {testApp}, PlatformAPNsSandbox: {testApp}, PlatformFCM: {testApp}},
		Logger:      slog.New(slog.NewJSONHandler(r.log, nil)),
		Now:         func() time.Time { return r.now },
	}
	for _, f := range change {
		f(&opts)
	}
	r.server, err = NewServer(opts)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func (r *rig) do(req *http.Request) *httptest.ResponseRecorder {
	if req.RemoteAddr == "" || strings.HasPrefix(req.RemoteAddr, "192.0.2.1:") {
		req.RemoteAddr = testPeer
	}
	w := httptest.NewRecorder()
	r.server.ServeHTTP(w, req)
	return w
}

func (r *rig) registerAs(from string, platform Platform, token, vapidKey string) *httptest.ResponseRecorder {
	body, err := json.Marshal(registerRequest{Platform: platform, App: testApp, Token: token, VAPIDKey: vapidKey, Slot: new(int)})
	if err != nil {
		r.t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, pathRegistrations, bytes.NewReader(body))
	req.RemoteAddr = from
	return r.do(req)
}

// registered registers a device over HTTP and returns the answer.
func (r *rig) registered(platform Platform, token string) registerResponse {
	r.t.Helper()
	w := r.registerAs(testPeer, platform, token, r.signer.PublicKey())
	if w.Code != http.StatusOK {
		r.t.Fatalf("registering: %d %s", w.Code, w.Body)
	}
	var out registerResponse
	if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
		r.t.Fatal(err)
	}
	return out
}

// sealed makes an endpoint without going through registration and its quotas.
func (r *rig) sealed(change ...func(*registration)) string {
	r.t.Helper()
	key, err := webpush.ParsePublicKey(r.signer.PublicKey())
	if err != nil {
		r.t.Fatal(err)
	}
	reg := registration{platform: PlatformAPNs, app: testApp, issued: r.now, expires: r.now.Add(24 * time.Hour), vapidKey: key, token: testDevice}
	if _, err := rand.Read(reg.id[:]); err != nil {
		r.t.Fatal(err)
	}
	for _, f := range change {
		f(&reg)
	}
	capsule, err := r.server.opts.Sealer.seal(capsuleVersion, reg)
	if err != nil {
		r.t.Fatal(err)
	}
	return testOrigin + pathDelivery + capsule
}

func (r *rig) claims(exp time.Duration) string {
	b, err := json.Marshal(map[string]any{"aud": testOrigin, "exp": r.now.Add(exp).Unix()})
	if err != nil {
		r.t.Fatal(err)
	}
	return string(b)
}

// push builds a valid delivery to endpoint, which change may spoil.
func (r *rig) push(endpoint string, change ...func(*http.Request)) *httptest.ResponseRecorder {
	r.t.Helper()
	u, err := url.Parse(endpoint)
	if err != nil {
		r.t.Fatal(err)
	}
	req := httptest.NewRequest(http.MethodPost, u.Path, bytes.NewReader(make([]byte, webpush.BodySize)))
	req.Header.Set("Authorization", r.signer.sign(r.claims(12*time.Hour)))
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("TTL", "172800")
	req.Header.Set("Urgency", "high")
	for _, f := range change {
		f(req)
	}
	return r.do(req)
}

func setHeader(name, value string) func(*http.Request) {
	return func(req *http.Request) { req.Header.Set(name, value) }
}

func dropHeader(name string) func(*http.Request) {
	return func(req *http.Request) { req.Header.Del(name) }
}

func setBody(n int, declared bool) func(*http.Request) {
	return func(req *http.Request) {
		req.Body = io.NopCloser(bytes.NewReader(make([]byte, n)))
		req.ContentLength = int64(n)
		if !declared {
			req.ContentLength = -1
		}
	}
}

func from(addr string) func(*http.Request) {
	return func(req *http.Request) { req.RemoteAddr = addr }
}

// expect checks a status and a problem code ("" for a response without one).
func expect(t *testing.T, name string, w *httptest.ResponseRecorder, status int, code string) {
	t.Helper()
	var body struct {
		Status int
		Code   string
	}
	if w.Body.Len() > 0 {
		if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil {
			t.Errorf("%s: the body is not JSON: %s", name, w.Body)
		}
	}
	if w.Code != status || body.Code != code {
		t.Errorf("%s: %d %q, want %d %q", name, w.Code, body.Code, status, code)
		return
	}
	if code != "" && (w.Header().Get("Content-Type") != "application/problem+json" || body.Status != status) {
		t.Errorf("%s: not a problem document: %q %s", name, w.Header().Get("Content-Type"), w.Body)
	}
	if status == http.StatusTooManyRequests || status == http.StatusServiceUnavailable {
		if w.Header().Get("Retry-After") == "" {
			t.Errorf("%s: %d without Retry-After", name, status)
		}
	}
}
