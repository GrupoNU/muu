package relay

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

const testProject = "muu-test-project"

// fakeGoogle stands in for the token endpoint and for FCM.
type fakeGoogle struct {
	*httptest.Server
	t *testing.T

	mu       sync.Mutex
	accounts map[string]*rsa.PublicKey
	issued   map[string]string // access token -> account
	grants   int
	sent     []fcmRequest
	// answer decides each send; "" accepts it.
	answer func(fcmRequest) (status int, body string)
	// tokenStatus, if set, is what the token endpoint fails with.
	tokenStatus int
	hold        chan struct{} // if set, the token endpoint waits for it to close
	lifetime    int
}

type fcmRequest struct {
	account string
	bearer  string
	body    string
	path    string
}

func (g *fakeGoogle) serve(w http.ResponseWriter, r *http.Request) {
	g.mu.Lock()
	hold := g.hold
	g.mu.Unlock()
	if hold != nil && r.URL.Path == "/token" {
		<-hold
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	if r.URL.Path == "/token" {
		if g.tokenStatus != 0 {
			w.WriteHeader(g.tokenStatus)
			return
		}
		account, ok := g.checkAssertion(r)
		if !ok {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = io.WriteString(w, `{"error":"invalid_grant"}`)
			return
		}
		g.grants++
		value := fmt.Sprintf("access-%d", g.grants)
		g.issued[value] = account
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": value, "expires_in": g.lifetime, "token_type": "Bearer"})
		return
	}
	body, _ := io.ReadAll(r.Body)
	bearer := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	req := fcmRequest{account: g.issued[bearer], bearer: bearer, body: string(body), path: r.URL.Path}
	g.sent = append(g.sent, req)
	if req.account == "" {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":{"status":"UNAUTHENTICATED"}}`)
		return
	}
	if g.answer != nil {
		if status, text := g.answer(req); status != http.StatusOK {
			w.WriteHeader(status)
			_, _ = io.WriteString(w, text)
			return
		}
	}
	_, _ = io.WriteString(w, `{"name":"projects/x/messages/1"}`)
}

// checkAssertion verifies the signed request for a token as Google documents it.
func (g *fakeGoogle) checkAssertion(r *http.Request) (string, bool) {
	if r.PostFormValue("grant_type") != "urn:ietf:params:oauth:grant-type:jwt-bearer" {
		g.t.Errorf("grant_type = %q", r.PostFormValue("grant_type"))
	}
	parts := strings.Split(r.PostFormValue("assertion"), ".")
	if len(parts) != 3 {
		g.t.Error("the assertion is not a compact JWS")
		return "", false
	}
	var claims struct {
		Iss, Scope, Aud string
		Iat, Exp        int64
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err == nil {
		err = json.Unmarshal(raw, &claims)
	}
	if err != nil || claims.Aud != g.URL+"/token" || claims.Exp-claims.Iat != 3600 ||
		claims.Scope != "https://www.googleapis.com/auth/firebase.messaging" {
		g.t.Errorf("claims = %+v, %v", claims, err)
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	key := g.accounts[claims.Iss]
	return claims.Iss, err == nil && key != nil && rsa.VerifyPKCS1v15(key, crypto.SHA256, digest[:], signature) == nil
}

func (g *fakeGoogle) requests() []fcmRequest {
	g.mu.Lock()
	defer g.mu.Unlock()
	return append([]fcmRequest(nil), g.sent...)
}

func (g *fakeGoogle) set(change func(*fakeGoogle)) {
	g.mu.Lock()
	defer g.mu.Unlock()
	change(g)
}

type fcmRig struct {
	*FCM
	google *fakeGoogle
	log    *bytes.Buffer
	now    time.Time
}

// serviceAccount makes a key file like the ones Google issues, with a new key.
func serviceAccount(t *testing.T, email string) ([]byte, *rsa.PublicKey) {
	t.Helper()
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(map[string]string{
		"type": "service_account", "client_email": email, "private_key_id": "one",
		"private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})),
	})
	if err != nil {
		t.Fatal(err)
	}
	return raw, &key.PublicKey
}

func newFCMRig(t *testing.T, accounts ...string) *fcmRig {
	t.Helper()
	g := &fakeGoogle{t: t, accounts: map[string]*rsa.PublicKey{}, issued: map[string]string{}, lifetime: 3600}
	g.Server = httptest.NewServer(http.HandlerFunc(g.serve))
	t.Cleanup(g.Close)
	r := &fcmRig{google: g, log: &bytes.Buffer{}, now: testStart}
	var credentials []FCMCredential
	for _, email := range accounts {
		raw, public := serviceAccount(t, email)
		c, err := ParseFCMCredential(raw)
		if err != nil {
			t.Fatal(err)
		}
		g.accounts[email] = public
		credentials = append(credentials, c)
	}
	var err error
	r.FCM, err = NewFCM(FCMOptions{
		ProjectID: testProject, Credentials: credentials,
		Logger:   slog.New(slog.NewJSONHandler(r.log, nil)),
		Now:      func() time.Time { return r.now },
		sendHost: g.URL, tokenURL: g.URL + "/token",
	})
	if err != nil {
		t.Fatal(err)
	}
	return r
}

func fcmNotification(class Class) Notification {
	return Notification{
		Platform: PlatformFCM, App: testApp, Token: testDroid, Class: class,
		TTL: 48 * time.Hour, Slot: 3, Topic: "topic", Body: bytes.Repeat([]byte{0xfb}, webpush.BodySize),
	}
}

func fcmError(status, code string) string {
	return `{"error":{"status":"` + status + `","message":"about ` + testDroid + `","details":[` +
		`{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"` + code + `"}]}}`
}

func TestFCMMessages(t *testing.T) {
	r := newFCMRig(t, "one@example.com")
	encoded := base64.RawURLEncoding.EncodeToString(fcmNotification(ClassVisible).Body)
	for class, want := range map[Class]string{
		ClassVisible: `{"message":{"token":"` + testDroid + `","data":{"m":"` + encoded + `","v":"1"},` +
			`"android":{"priority":"HIGH","ttl":"172800s"}}}`,
		ClassSilent: `{"message":{"token":"` + testDroid + `","data":{"m":"` + encoded + `","v":"1"},` +
			`"android":{"priority":"NORMAL","ttl":"172800s","collapse_key":"muu3"}}}`,
	} {
		if got := r.Push(t.Context(), fcmNotification(class)); got.Outcome != Accepted {
			t.Fatalf("%s: %+v", class, got)
		}
		seen := r.google.requests()
		last := seen[len(seen)-1]
		// Written out whole: it is the contract with the app's service, and a
		// "notification" block anywhere would break it.
		if last.body != want {
			t.Errorf("%s = %s\nwant %s", class, last.body, want)
		}
		if last.path != "/v1/projects/"+testProject+"/messages:send" {
			t.Errorf("path = %s", last.path)
		}
	}
	n := fcmNotification(ClassVisible)
	n.TTL = 60 * 24 * time.Hour
	if body, _ := fcmBody(n); !bytes.Contains(body, []byte(`"ttl":"2419200s"`)) {
		t.Error("the TTL exceeds the four weeks FCM allows")
	}
}

func TestFCMAccessTokenIsReusedAndRenewed(t *testing.T) {
	r := newFCMRig(t, "one@example.com")
	push := func() Result { return r.Push(t.Context(), fcmNotification(ClassVisible)) }
	push()
	r.now = r.now.Add(54 * time.Minute)
	push()
	if r.google.grants != 1 {
		t.Errorf("%d tokens requested in 54 minutes, want 1", r.google.grants)
	}
	if age, ok := r.TokenAge(PlatformFCM); !ok || age != 54*time.Minute {
		t.Errorf("TokenAge = %s, %v", age, ok)
	}
	// Due for renewal, and Google's token service is down: the old one is still
	// good for a few minutes.
	r.now = r.now.Add(2 * time.Minute)
	r.google.set(func(g *fakeGoogle) { g.tokenStatus = http.StatusServiceUnavailable })
	if got := push(); got.Outcome != Accepted {
		t.Errorf("with a token about to expire: %+v", got)
	}
	r.now = r.now.Add(5 * time.Minute)
	if got := push(); got.Outcome != Unavailable || got.RetryAfter != noAnswerRetry {
		t.Errorf("with an expired token and no way to renew: %+v", got)
	}
	r.google.set(func(g *fakeGoogle) { g.tokenStatus = 0 })
	if got := push(); got.Outcome != Accepted || r.google.grants != 2 {
		t.Errorf("after recovering: %+v with %d grants", got, r.google.grants)
	}
}

func TestFCMConcurrentPushesShareOneRenewal(t *testing.T) {
	r := newFCMRig(t, "one@example.com")
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			if got := r.Push(context.Background(), fcmNotification(ClassVisible)); got.Outcome != Accepted {
				t.Errorf("%+v", got)
			}
		})
	}
	wg.Wait()
	if r.google.grants != 1 {
		t.Errorf("%d tokens requested, want 1", r.google.grants)
	}
}

func TestFCMRevokedAccessTokenIsReplacedOnce(t *testing.T) {
	r := newFCMRig(t, "one@example.com")
	r.Push(t.Context(), fcmNotification(ClassVisible))
	r.google.set(func(g *fakeGoogle) { clear(g.issued) })
	if got := r.Push(t.Context(), fcmNotification(ClassVisible)); got.Outcome != Accepted || r.google.grants != 2 {
		t.Errorf("%+v after %d grants", got, r.google.grants)
	}
}

func TestFCMErrorTranslation(t *testing.T) {
	invalid := func(field string) string {
		return `{"error":{"status":"INVALID_ARGUMENT","details":[` +
			`{"@type":"type.googleapis.com/google.firebase.fcm.v1.FcmError","errorCode":"INVALID_ARGUMENT"},` +
			`{"@type":"type.googleapis.com/google.rpc.BadRequest","fieldViolations":[{"field":"` + field + `"}]}]}}`
	}
	cases := []struct {
		name    string
		status  int
		body    string
		outcome Outcome
		reason  string
		retry   time.Duration
	}{
		{"unregistered", 404, fcmError("NOT_FOUND", "UNREGISTERED"), DeviceGone, "UNREGISTERED", 0},
		{"other project's token", 403, fcmError("PERMISSION_DENIED", "SENDER_ID_MISMATCH"), InvalidToken, "SENDER_ID_MISMATCH", 0},
		{"bad token", 400, invalid("message.token"), InvalidToken, "INVALID_ARGUMENT", 0},
		{"bad message", 400, invalid("message.android.ttl"), Rejected, "INVALID_ARGUMENT", 0},
		{"quota", 429, fcmError("RESOURCE_EXHAUSTED", "QUOTA_EXCEEDED"), RateLimited, "QUOTA_EXCEEDED", time.Minute},
		{"overloaded", 503, fcmError("UNAVAILABLE", "UNAVAILABLE"), Unavailable, "UNAVAILABLE", noAnswerRetry},
		{"internal", 500, fcmError("INTERNAL", "INTERNAL"), Unavailable, "INTERNAL", noAnswerRetry},
		// Google answers 404 for a project it does not know, too. No device is
		// gone because the relay is misconfigured.
		{"unknown project", 404, `{"error":{"status":"NOT_FOUND"}}`, Unavailable, "NOT_FOUND", credentialPause},
		{"not JSON", 502, "<html>", Unavailable, "other", noAnswerRetry},
		{"unknown reason", 418, fcmError(testDroid, testDroid), Rejected, "other", 0},
	}
	for _, tc := range cases {
		r := newFCMRig(t, "one@example.com")
		r.google.answer = func(fcmRequest) (int, string) { return tc.status, tc.body }
		got := r.Push(t.Context(), fcmNotification(ClassVisible))
		if got.Outcome != tc.outcome || got.Reason != tc.reason || got.RetryAfter != tc.retry {
			t.Errorf("%s = %+v, want %s %s after %s", tc.name, got, tc.outcome, tc.reason, tc.retry)
		}
		if n := len(r.google.requests()); n != 1 {
			t.Errorf("%s: sent %d times", tc.name, n)
		}
	}
}

func TestUnregisteredAndroidDeviceIs410(t *testing.T) {
	fcm := newFCMRig(t, "one@example.com")
	fcm.google.answer = func(fcmRequest) (int, string) { return 404, fcmError("NOT_FOUND", "UNREGISTERED") }
	r := newRig(t, func(o *Options) { o.Providers = map[Platform]Provider{PlatformFCM: fcm} })
	reg := r.registered(PlatformFCM, testDroid)
	expect(t, "unregistered", r.push(reg.Endpoint), http.StatusGone, codeDeviceGone)
}

func TestFCMRefusedCredentialIs503AndTheOtherOneIsRemembered(t *testing.T) {
	r := newFCMRig(t, "one@example.com", "two@example.com")
	r.google.set(func(g *fakeGoogle) { delete(g.accounts, "one@example.com") }) // its key was revoked
	for range 2 {
		if got := r.Push(t.Context(), fcmNotification(ClassVisible)); got.Outcome != Accepted {
			t.Fatalf("%+v", got)
		}
	}
	if got := strings.Count(r.log.String(), "Google refused an FCM credential"); got != 1 {
		t.Errorf("the refused credential was tried %d times, want 1", got)
	}

	denied := newFCMRig(t, "one@example.com")
	denied.google.answer = func(fcmRequest) (int, string) { return 403, `{"error":{"status":"PERMISSION_DENIED"}}` }
	relay := newRig(t, func(o *Options) { o.Providers = map[Platform]Provider{PlatformFCM: denied} })
	endpoint := relay.registered(PlatformFCM, testDroid).Endpoint
	expect(t, "denied", relay.push(endpoint), http.StatusServiceUnavailable, codeUnavailable)
}

// Anybody can register a token that makes FCM answer 401 or 403: one from
// another project, or an iPhone's or a browser's through Firebase. That must
// cost its owner a dead endpoint, and nobody else anything.
func TestFCMAnswersAboutOneMessageDoNotPauseThePlatform(t *testing.T) {
	for _, tc := range []struct {
		name    string
		status  int
		body    string
		outcome Outcome
	}{
		{"iPhone or browser token", 401, fcmError("UNAUTHENTICATED", "THIRD_PARTY_AUTH_ERROR"), InvalidToken},
		{"browser push denied", 403, fcmError("PERMISSION_DENIED", "THIRD_PARTY_PERMISSION_DENIED"), InvalidToken},
		{"other project's token", 403, fcmError("PERMISSION_DENIED", "SENDER_ID_MISMATCH"), InvalidToken},
		{"a code from the future", 401, fcmError("UNAUTHENTICATED", "SOMETHING_NEW"), Rejected},
		{"no reason at all", 403, "<html>", Rejected},
	} {
		r := newFCMRig(t, "one@example.com", "two@example.com")
		r.google.answer = func(fcmRequest) (int, string) { return tc.status, tc.body }
		for i := range 10 {
			n := fcmNotification(ClassVisible)
			n.Sender = fmt.Sprint("server ", i)
			if got := r.Push(t.Context(), n); got.Outcome != tc.outcome {
				t.Errorf("%s: %+v, want %s", tc.name, got, tc.outcome)
			}
		}
		if n := len(r.google.requests()); n != 10 {
			t.Errorf("%s: %d requests for 10 messages: another credential was tried", tc.name, n)
		}
		r.google.set(func(g *fakeGoogle) { g.answer = nil })
		if got := r.Push(t.Context(), fcmNotification(ClassVisible)); got.Outcome != Accepted {
			t.Errorf("%s: the next phone got %+v", tc.name, got)
		}
		if r.log.Len() != 0 {
			t.Errorf("%s: logged %s", tc.name, r.log)
		}
	}
}

func TestFCMPauseNeedsSeveralServersOrItsOwnToken(t *testing.T) {
	r := newFCMRig(t, "one@example.com")
	push := func(sender string) Result {
		n := fcmNotification(ClassVisible)
		n.Sender = sender
		return r.Push(t.Context(), n)
	}
	r.google.answer = func(fcmRequest) (int, string) { return 403, `{"error":{"status":"PERMISSION_DENIED"}}` }
	for range 10 {
		push("one")
	}
	push("two")
	before := len(r.google.requests())
	push("three")
	push("four")
	if n := len(r.google.requests()); n != before+1 {
		t.Errorf("%d requests, want the third server's and then a pause", n-before)
	}

	// Google will not give the relay a token at all: no message can cause that.
	own := newFCMRig(t, "one@example.com")
	own.google.set(func(g *fakeGoogle) { delete(g.accounts, "one@example.com") })
	first := own.Push(t.Context(), fcmNotification(ClassVisible))
	own.google.set(func(g *fakeGoogle) { g.tokenStatus = http.StatusTeapot })
	if second := own.Push(t.Context(), fcmNotification(ClassVisible)); first.Outcome != Unavailable || second.Reason != "credential_refused" {
		t.Errorf("%+v then %+v", first, second)
	}
	if _, wait := own.state(own.now); wait == 0 {
		t.Error("the platform is not paused though the relay has no token")
	}
}

// The notification that finds the token expired may be canceled; the renewal
// belongs to all of them.
func TestFCMRenewalOutlivesTheNotificationThatStartedIt(t *testing.T) {
	r := newFCMRig(t, "one@example.com")
	release := make(chan struct{})
	r.google.set(func(g *fakeGoogle) { g.hold = release })
	ctx, cancel := context.WithCancel(t.Context())
	first := make(chan Result)
	go func() { first <- r.Push(ctx, fcmNotification(ClassVisible)) }()
	time.Sleep(50 * time.Millisecond)
	second := make(chan Result)
	go func() { second <- r.Push(t.Context(), fcmNotification(ClassVisible)) }()
	time.Sleep(50 * time.Millisecond)
	cancel()
	if got := <-first; got.Outcome != Unavailable {
		t.Errorf("the canceled one: %+v", got)
	}
	close(release)
	if got := <-second; got.Outcome != Accepted {
		t.Errorf("the one waiting beside it: %+v", got)
	}
	if r.google.grants != 1 {
		t.Errorf("%d tokens requested, want 1", r.google.grants)
	}
}

func TestParseFCMCredentialRefusals(t *testing.T) {
	good, _ := serviceAccount(t, "one@example.com")
	if _, err := ParseFCMCredential(good); err != nil {
		t.Fatal(err)
	}
	for name, raw := range map[string]string{
		"not JSON": "x", "another kind": `{"type":"authorized_user"}`,
		"no key": `{"type":"service_account","client_email":"one@example.com"}`,
	} {
		if _, err := ParseFCMCredential([]byte(raw)); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
	if _, err := NewFCM(FCMOptions{ProjectID: "a/../b", Credentials: []FCMCredential{{}}, Logger: slog.Default()}); err == nil {
		t.Error("a project id with a path was accepted")
	}
}

func TestRetryAfterForms(t *testing.T) {
	for value, want := range map[string]time.Duration{
		"": 0, "30": 30 * time.Second, "-5": 0, "junk": 0, "999999": time.Hour, "7200": time.Hour,
		testStart.Add(90 * time.Second).UTC().Format(http.TimeFormat): 90 * time.Second,
		testStart.Add(-time.Hour).UTC().Format(http.TimeFormat):       0,
	} {
		h := http.Header{}
		h.Set("Retry-After", value)
		got := retryAfter(h, testStart)
		if got != want {
			t.Errorf("%q = %s, want %s", value, got, want)
		}
	}
}
