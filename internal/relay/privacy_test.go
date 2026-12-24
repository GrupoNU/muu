package relay

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/metrics"
	"github.com/GrupoNU/muu/internal/webpush"
)

// captureOutput runs f with the process's standard output, standard error and
// standard logger redirected, and returns what was written to any of them.
func captureOutput(t *testing.T, f func(logs io.Writer)) string {
	t.Helper()
	read, write, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	stdout, stderr := os.Stdout, os.Stderr
	os.Stdout, os.Stderr = write, write
	log.SetOutput(write)
	captured := make(chan string)
	go func() {
		b, _ := io.ReadAll(read)
		captured <- string(b)
	}()
	func() {
		defer func() {
			os.Stdout, os.Stderr = stdout, stderr
			log.SetOutput(stderr)
			_ = write.Close()
		}()
		f(write)
	}()
	return <-captured
}

// TestRelayWritesNothingAboutARequest is the proof behind the privacy statement
// of L2-push §10.9. It runs the relay as it is deployed — a real listener, a
// proxy's X-Forwarded-For, a platform that misbehaves in every way the code
// knows — and searches everything the process wrote for anything that came in a
// request.
func TestRelayWritesNothingAboutARequest(t *testing.T) {
	const clientAddress = "203.0.113.77"
	revocationsPath := filepath.Join(t.TempDir(), "revocations")
	forbidden := map[string]string{
		"the client's address": clientAddress,
		"the device token":     testDevice,
		"an Android token":     testDroid,
		"an access token":      "access-1", // secret-guard:allow (invented)
		"a delivery path":      "/p/v1",
		"a platform path":      "/3/device",
		"loopback":             "127.0.0.1",
	}
	var fingerprintSeen string
	var registry *metrics.Registry

	output := captureOutput(t, func(logs io.Writer) {
		apple := newAPNsRig(t, testKeyOne)
		logger := slog.New(slog.NewJSONHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug}))
		apple.opts.Logger, apple.quiet = logger, newQuietLog(logger, apple.opts.Now)
		panics := false
		google := newFCMRig(t, "one@example.com")
		google.opts.Logger, google.quiet = logger, newQuietLog(logger, google.opts.Now)
		provider := providerFunc(func(ctx context.Context, n Notification) Result {
			if panics {
				panic("quoting " + n.Token)
			}
			return apple.Push(ctx, n)
		})
		revocations, err := OpenRevocations(revocationsPath, testStart)
		if err != nil {
			t.Fatal(err)
		}
		r := newRig(t, func(o *Options) {
			o.Logger = logger
			o.Providers = map[Platform]Provider{PlatformAPNs: provider, PlatformFCM: google}
			o.Revocations = revocations
			o.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8")}
		})
		registry = r.server.events.registry
		ln, err := net.Listen("tcp", "127.0.0.1:0") //nolint:noctx // a test listener
		if err != nil {
			t.Fatal(err)
		}
		ctx, stop := context.WithCancel(t.Context())
		served := make(chan error)
		go func() { served <- r.server.Serve(ctx, ln) }()
		base := "http://" + ln.Addr().String()

		send := func(method, path string, body []byte, headers map[string]string) (int, []byte) {
			req, err := http.NewRequest(method, base+path, bytes.NewReader(body))
			if err != nil {
				t.Fatal(err)
			}
			req.Header.Set("X-Forwarded-For", clientAddress)
			for k, v := range headers {
				req.Header.Set(k, v)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			defer func() { _ = resp.Body.Close() }()
			answer, _ := io.ReadAll(resp.Body)
			return resp.StatusCode, answer
		}
		authorization := r.signer.sign(r.claims(time.Hour))
		push := func(endpoint string) int {
			status, _ := send(http.MethodPost, strings.TrimPrefix(endpoint, testOrigin), make([]byte, webpush.BodySize),
				map[string]string{"Authorization": authorization, "TTL": "60", "Content-Encoding": "aes128gcm"})
			return status
		}
		want := func(name string, got, status int) {
			if got != status {
				t.Errorf("%s: %d, want %d: the scenario did not happen", name, got, status)
			}
		}

		body, _ := json.Marshal(registerRequest{PlatformAPNs, testApp, testDevice, r.signer.PublicKey(), new(int)})
		status, answer := send(http.MethodPost, pathRegistrations, body, nil)
		want("register", status, 200)
		var reg registerResponse
		if err := json.Unmarshal(answer, &reg); err != nil {
			t.Fatal(err)
		}
		forbidden["the capsule"] = strings.TrimPrefix(reg.Endpoint, testOrigin+pathDelivery)
		forbidden["the revocation token"] = reg.RevokeToken
		forbidden["the server's key"] = r.signer.PublicKey()
		forbidden["the server's token"] = strings.TrimPrefix(strings.SplitN(authorization, ",", 2)[0], "vapid t=")
		key, err := webpush.ParsePublicKey(r.signer.PublicKey())
		if err != nil {
			t.Fatal(err)
		}
		fingerprintSeen = fingerprint(key)

		// Another phone each time: the relay does not ask twice about a token that
		// was disowned.
		phones := 0
		phone := func() string {
			phones++
			token := strings.Repeat(fmt.Sprintf("%02x", phones), 32)
			forbidden[fmt.Sprint("the token of phone ", phones)] = token
			return r.sealed(func(g *registration) { g.token = token })
		}

		want("accepted", push(reg.Endpoint), 201)
		want("bad capsule", push(reg.Endpoint+"A"), 404)
		status, _ = send(http.MethodPost, pathRegistrations, []byte(`{"token":"`+testDevice), nil)
		want("bad registration", status, 400)

		for _, tc := range []struct {
			appleStatus int
			reason      string
			status      int
		}{
			{410, "Unregistered", 410}, {400, "BadDeviceToken", 410}, {429, "TooManyRequests", 429},
			{500, "InternalServerError", 503}, {400, "TopicDisallowed", 503}, {418, testDevice, 502},
			{403, "InvalidProviderToken", 503},
		} {
			apple.apple.answerWith(func(appleRequest) (int, string) { return tc.appleStatus, tc.reason })
			want(tc.reason, push(phone()), tc.status)
		}
		panics = true
		want("panic", push(phone()), 503)
		panics = false
		apple.now = apple.now.Add(time.Hour)
		apple.apple.Close()
		want("Apple unreachable", push(phone()), 503)

		android := func(g *registration) { g.platform, g.token = PlatformFCM, testDroid }
		for _, tc := range []struct {
			googleStatus int
			body         string
			status       int
		}{
			{200, "", 201}, {404, fcmError("NOT_FOUND", "UNREGISTERED"), 410}, {404, "{}", 503},
			{418, fcmError(testDroid, testDroid), 502}, {403, `{"error":{"status":"PERMISSION_DENIED"}}`, 503},
		} {
			google.google.set(func(g *fakeGoogle) {
				g.answer = func(fcmRequest) (int, string) { return tc.googleStatus, tc.body }
			})
			want(tc.body, push(r.sealed(android)), tc.status)
		}
		google.now = google.now.Add(time.Minute)
		google.google.Close()
		want("Google unreachable", push(r.sealed(android)), 503)

		// Garbage that net/http itself complains about.
		if conn, err := net.Dial("tcp", ln.Addr().String()); err == nil { //nolint:noctx // a test connection
			_, _ = fmt.Fprintf(conn, "POST %sx HTTP/9.9\r\n\r\n", pathDelivery)
			_, _ = io.ReadAll(conn)
			_ = conn.Close()
		}

		// Over the key's quota: the one thing that is written about a server.
		for {
			if ok, _ := r.server.perKey.take(string(key), r.now); !ok {
				break
			}
		}
		want("over the key quota", push(phone()), 429)

		body, _ = json.Marshal(map[string]string{"endpoint": reg.Endpoint, "revokeToken": reg.RevokeToken})
		status, _ = send(http.MethodDelete, pathRegistrations, body, nil)
		want("revoke", status, 204)
		_ = revocations.Close()
		other := r.sealed()
		opened, err := r.server.opts.Sealer.open(capsuleVersion, strings.TrimPrefix(other, testOrigin+pathDelivery))
		if err != nil {
			t.Fatal(err)
		}
		body, _ = json.Marshal(map[string]string{"endpoint": other, "revokeToken": r.server.revokeToken(opened.id)})
		status, _ = send(http.MethodDelete, pathRegistrations, body, nil)
		want("revoke with a broken disk", status, 503)

		stop()
		if err := <-served; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})

	// The scenarios did produce output; an empty log would pass for the wrong
	// reason.
	for _, expected := range []string{
		"BadDeviceToken", "InvalidProviderToken", "a handler panicked", "a revocation could not be stored",
		"apns.visible.accepted", "Google refused an FCM credential", "fcm.visible.gone.UNREGISTERED", fingerprintSeen,
	} {
		if !strings.Contains(output, expected) {
			t.Errorf("the output lacks %q, so the scenario that writes it did not run", expected)
		}
	}
	file, err := os.ReadFile(revocationsPath)
	if err != nil {
		t.Fatal(err)
	}
	var scraped strings.Builder
	if err := registry.Write(&scraped); err != nil {
		t.Fatal(err)
	}
	searchForRequests(t, "the log", output, forbidden)
	searchForRequests(t, "the revocation list", string(file), forbidden)
	searchForRequests(t, "the metrics", scraped.String(), forbidden)
	if t.Failed() {
		t.Logf("output:\n%s", output)
	}
}

var addressPattern = regexp.MustCompile(`\b\d{1,3}(\.\d{1,3}){3}\b|\[[0-9a-f:]+\]:\d+`)

// searchForRequests fails if text holds any of the forbidden values, or
// anything that looks like an IP address.
func searchForRequests(t *testing.T, where, text string, forbidden map[string]string) {
	t.Helper()
	for what, value := range forbidden {
		if value != "" && strings.Contains(text, value) {
			t.Errorf("%s contains %s", where, what)
		}
	}
	if m := addressPattern.FindString(text); m != "" {
		t.Errorf("%s contains an address: %s", where, m)
	}
}

type providerFunc func(context.Context, Notification) Result

func (f providerFunc) TokenAge(Platform) (time.Duration, bool) { return 0, false }

func (f providerFunc) Push(ctx context.Context, n Notification) Result { return f(ctx, n) }

// What net/http writes on its own goes through ErrorLog, with the peer in it.
func TestHTTPServerMessagesAreCountedNotRepeated(t *testing.T) {
	r := newRig(t)
	n, err := countingWriter{r.server}.Write([]byte("http: panic serving 203.0.113.77:1234: x"))
	if err != nil || n == 0 {
		t.Fatal(n, err)
	}
	r.server.events.flush(r.server.opts.Logger)
	if got := r.log.String(); !strings.Contains(got, "http_server_error") || strings.Contains(got, "203.0.113.77") {
		t.Errorf("log = %s", got)
	}
}
