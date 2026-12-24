package relay

import (
	"bytes"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

const (
	exampleCaddyfile = "../../deploy/relay/Caddyfile"
	exampleCompose   = "../../deploy/relay/docker-compose.yml"
	webDockerfile    = "../../web/Dockerfile"
)

// withoutComments drops comments and blank lines, and trims the rest.
func withoutComments(t *testing.T, path string) []string {
	t.Helper()
	raw, err := os.ReadFile(path) //nolint:gosec // a file of this repository
	if err != nil {
		t.Fatal(err)
	}
	var lines []string
	for line := range strings.Lines(string(raw)) {
		line, _, _ = strings.Cut(line, "# ")
		if line = strings.TrimSpace(line); line != "" && !strings.HasPrefix(line, "#") {
			lines = append(lines, line)
		}
	}
	return lines
}

// TestExampleProxyLogsNoRequest pins the example edge where Caddy is not at
// hand: one log, and it lists what may be written rather than what may not.
func TestExampleProxyLogsNoRequest(t *testing.T) {
	lines := withoutComments(t, exampleCaddyfile)
	text := strings.Join(lines, "\n")
	if want := "log default {\noutput stderr\nformat json\ninclude tls.obtain tls.renew\n}"; !strings.Contains(text, want) {
		t.Errorf("the default log is not the allow-list this test knows; want\n%s", want)
	}
	for _, line := range lines {
		switch directive, _, _ := strings.Cut(line, " "); directive {
		case "log":
			if line != "log default {" {
				t.Errorf("a second log: %q", line)
			}
		case "debug", "log_append", "log_name", "log_credentials", "import", "tracing":
			t.Errorf("%q can write about requests", line)
		}
	}
	if !strings.Contains(text, "trusted_proxies static\n") {
		t.Error("the edge believes an X-Forwarded-For written by a client")
	}
}

func TestExampleComposePublishesOnlyTheProxy(t *testing.T) {
	raw, err := os.ReadFile(exampleCompose)
	if err != nil {
		t.Fatal(err)
	}
	text := strings.ReplaceAll(string(raw), "\r\n", "\n")
	relay, proxy, ok := strings.Cut(text, "\n  proxy:\n")
	if !ok || strings.Count(text, "\n    ports:\n") != 1 || !strings.Contains(proxy, "\n    ports:\n") {
		t.Error("something other than the proxy publishes a port")
	}
	for _, want := range []string{`user: "65532:65532"`, "read_only: true", "cap_drop: [ALL]", "no-new-privileges:true"} {
		if !strings.Contains(relay, want) {
			t.Errorf("the relay runs without %s", want)
		}
	}
	// One Caddy in the repository, so that a security release is one decision.
	image := regexp.MustCompile(`caddy:\S+@sha256:[0-9a-f]{64}`)
	web, err := os.ReadFile(webDockerfile)
	if err != nil {
		t.Fatal(err)
	}
	if a, b := image.FindString(text), image.FindString(string(web)); a == "" || a != b {
		t.Errorf("the proxy is %q and the web image is %q", a, b)
	}
}

// lockedBuffer collects the output of several writers.
type lockedBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (l *lockedBuffer) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.Write(p)
}

func (l *lockedBuffer) String() string {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.b.String()
}

// TestRelayAndItsProxyWriteNothingAboutRequests is the condition for signing the
// privacy statement (L2-push §10.9, D-P4): the example edge as it ships, in front
// of the relay as it ships, under load, through the failures that make a proxy
// talk — an upstream that is gone, a client that hangs up, a handshake that is
// not one. It searches everything both of them printed.
//
// It needs a Caddy binary, named by MUU_TEST_CADDY. CI takes it out of the image
// the compose file names.
func TestRelayAndItsProxyWriteNothingAboutRequests(t *testing.T) {
	caddy := os.Getenv("MUU_TEST_CADDY")
	if caddy == "" {
		t.Skip("MUU_TEST_CADDY is not set: the proxy half of the privacy test needs a Caddy binary")
	}
	var output lockedBuffer

	// The relay.
	r := newRig(t, func(o *Options) {
		o.Logger = slog.New(slog.NewJSONHandler(&output, &slog.HandlerOptions{Level: slog.LevelDebug}))
		o.TrustedProxies = []netip.Prefix{netip.MustParsePrefix("127.0.0.0/8"), netip.MustParsePrefix("::1/128")}
		o.Limits = DefaultLimits()
		o.Limits.VisiblePerAccountBurst = 1000
	})
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	relayCtx, stopRelay := context.WithCancel(t.Context())
	relayDone := make(chan error, 1)
	go func() { relayDone <- r.server.Serve(relayCtx, ln) }()

	// The proxy, with the file that ships. "localhost" makes Caddy use its own
	// certificate authority instead of asking for a certificate.
	httpPort, httpsPort := freePort(t), freePort(t)
	config, err := filepath.Abs(exampleCaddyfile)
	if err != nil {
		t.Fatal(err)
	}
	home := t.TempDir()
	proxy := exec.CommandContext(t.Context(), caddy, "run", "--config", config, "--adapter", "caddyfile") //nolint:gosec // the test names the binary
	proxy.Env = []string{
		"HOME=" + home, "XDG_DATA_HOME=" + home, "XDG_CONFIG_HOME=" + home, "PATH=" + os.Getenv("PATH"),
		"RELAY_HOST=localhost", "RELAY_ACME_EMAIL=relay@example.com", "RELAY_UPSTREAM=" + ln.Addr().String(),
		"RELAY_HTTP_PORT=" + httpPort, "RELAY_HTTPS_PORT=" + httpsPort,
	}
	proxy.Stdout, proxy.Stderr = &output, &output
	if err := proxy.Start(); err != nil {
		t.Fatal(err)
	}
	proxyDone := make(chan struct{})
	go func() {
		defer close(proxyDone)
		_ = proxy.Wait() // stopped by a signal, which is an exit status
	}()

	client := &http.Client{
		Timeout: 10 * time.Second,
		Transport: &http.Transport{
			TLSClientConfig:   &tls.Config{InsecureSkipVerify: true}, //nolint:gosec // a certificate made a second ago
			ForceAttemptHTTP2: true,
		},
	}
	base := "https://localhost:" + httpsPort
	authorization := r.signer.sign(r.claims(time.Hour))
	push := func(capsule string) int {
		req, err := http.NewRequest(http.MethodPost, base+pathDelivery+capsule, bytes.NewReader(make([]byte, webpush.BodySize)))
		if err != nil {
			t.Error(err)
			return 0
		}
		for k, v := range map[string]string{"Authorization": authorization, "TTL": "60", "Content-Encoding": "aes128gcm"} {
			req.Header.Set(k, v)
		}
		resp, err := client.Do(req)
		if err != nil {
			return 0
		}
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
		return resp.StatusCode
	}
	capsule := func() string { return strings.TrimPrefix(r.sealed(), testOrigin+pathDelivery) }

	ready := false
	for range 100 {
		if resp, err := client.Get(base + pathStatus); err == nil {
			_ = resp.Body.Close()
			ready = resp.StatusCode == http.StatusOK
			break
		}
		time.Sleep(100 * time.Millisecond)
	}
	if !ready {
		t.Fatalf("the proxy did not come up:\n%s", output.String())
	}

	// Load: accepted, unknown, and over the key's quota.
	const workers, each = 8, 60
	capsules := make([]string, 0, workers*each)
	for range workers * each {
		capsules = append(capsules, capsule())
	}
	var mu sync.Mutex
	answers := map[int]int{}
	var wg sync.WaitGroup
	for w := range workers {
		wg.Go(func() {
			for i := range each {
				target := capsules[w*each+i]
				if i%10 == 0 {
					target += "A"
				}
				status := push(target)
				mu.Lock()
				answers[status]++
				mu.Unlock()
			}
		})
	}
	wg.Wait()
	for _, status := range []int{http.StatusCreated, http.StatusNotFound, http.StatusTooManyRequests} {
		if answers[status] == 0 {
			t.Errorf("the load produced no %d: %v", status, answers)
		}
	}

	// A handshake that is not one, and a client that hangs up in the middle.
	for _, port := range []string{httpPort, httpsPort} {
		for _, text := range []string{"garbage\r\n\r\n", "POST " + pathDelivery + capsules[0] + " HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2048\r\n\r\nshort"} {
			conn, err := net.Dial("tcp", "localhost:"+port)
			if err != nil {
				t.Error(err)
				continue
			}
			_, _ = io.WriteString(conn, text)
			_ = conn.Close()
		}
	}
	if raw, err := tls.Dial("tcp", "localhost:"+httpsPort, &tls.Config{InsecureSkipVerify: true}); err == nil { //nolint:gosec // as above
		_, _ = fmt.Fprintf(raw, "POST %s%s HTTP/1.1\r\nHost: localhost\r\nContent-Length: 2048\r\n\r\nshort", pathDelivery, capsules[0])
		_ = raw.Close()
	}

	// The relay is gone: this is when an ordinary Caddy writes the whole
	// request to its error log.
	stopRelay()
	if err := <-relayDone; err != nil {
		t.Error(err)
	}
	for range 5 {
		if status := push(capsules[1]); status != http.StatusBadGateway {
			t.Errorf("with the relay down: %d, want 502", status)
		}
	}

	_ = proxy.Process.Signal(os.Interrupt)
	select {
	case <-proxyDone:
	case <-time.After(20 * time.Second):
		_ = proxy.Process.Kill()
		t.Error("the proxy did not stop")
	}

	text := output.String()
	if !strings.Contains(text, "push.accepted") {
		t.Error("the relay's own summary is missing, so its output was not captured")
	}
	forbidden := map[string]string{
		"a delivery path": "/p/v1", "the device token": testDevice, "the server's key": r.signer.PublicKey(),
		"the source address": "127.0.0.1", "the source address (IPv6)": "::1",
	}
	for i, c := range []string{capsules[0], capsules[1], capsules[len(capsules)-1]} {
		forbidden[fmt.Sprintf("capsule %d", i)] = c
	}
	searchForRequests(t, "the output of the relay and its proxy", text, forbidden)
	if t.Failed() {
		t.Logf("%d bytes of output:\n%.6000s", len(text), text)
	}
}

func freePort(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = ln.Close() }()
	_, port, err := net.SplitHostPort(ln.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	return port
}
