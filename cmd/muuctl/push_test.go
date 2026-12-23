package main

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
	"github.com/GrupoNU/muu/internal/webpush/webpushtest"
)

// probeService is a push service that keeps the last request it received.
type probeService struct {
	*httptest.Server
	status int
	reply  string
	got    *http.Request
	body   []byte
}

func newProbeService(t *testing.T) *probeService {
	t.Helper()
	p := &probeService{status: http.StatusCreated}
	p.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p.got = r
		p.body, _ = io.ReadAll(r.Body)
		if p.status == http.StatusFound {
			w.Header().Set("Location", "/elsewhere")
		}
		w.WriteHeader(p.status)
		_, _ = io.WriteString(w, p.reply)
	}))
	t.Cleanup(p.Close)
	return p
}

func newProbeKey(t *testing.T) (file, public string) {
	t.Helper()
	file = filepath.Join(t.TempDir(), "vapid.pem")
	code, stdout, stderr := runCLI(t, "", "push", "probe", "-vapid-key-file", file, "-init")
	if code != exitOK {
		t.Fatalf("-init: exit %d: %s", code, stderr)
	}
	return file, strings.TrimSpace(stdout)
}

// subscription is what a test app would show, as stdin.
func subscription(t *testing.T, endpoint string, device *webpushtest.Receiver) string {
	t.Helper()
	b, err := json.Marshal(probeSubscription{endpoint, device.P256DH(), device.Auth()})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestPushProbeDeliversADecryptableNotification(t *testing.T) {
	service := newProbeService(t)
	keyFile, public := newProbeKey(t)
	device := webpushtest.NewReceiver()

	code, stdout, stderr := runCLI(t, subscription(t, service.URL+"/p/v1/k1.secret-capsule", device),
		"push", "probe", "-vapid-key-file", keyFile, "-subscription", "-",
		"-from", "Ana <ana@example.com>", "-subject", "Presupuesto revisado")
	if code != exitOK {
		t.Fatalf("exit %d: %s", code, stderr)
	}
	if len(service.body) != webpush.BodySize {
		t.Errorf("the body is %d bytes, want %d", len(service.body), webpush.BodySize)
	}
	if got := service.got.Header.Get("Urgency"); got != "high" {
		t.Errorf("Urgency = %q", got)
	}
	c, err := webpush.ParseAuthorization(service.got.Header.Get("Authorization"))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Verify(service.URL, time.Now()); err != nil {
		t.Errorf("the request is not signed for this service: %v", err)
	}
	if want, _ := webpush.ParsePublicKey(public); string(c.Key()) != string(want) {
		t.Error("the request is signed by a key other than the one -init printed")
	}

	plain, err := device.Decrypt(service.body)
	if err != nil {
		t.Fatal(err)
	}
	var push struct {
		Type   string `json:"@type"`
		Emails []struct {
			From    []struct{ Name, Email string }
			Subject string
		}
	}
	if err := json.Unmarshal(plain, &push); err != nil {
		t.Fatal(err)
	}
	if push.Type != "EmailPush" || len(push.Emails) != 1 || push.Emails[0].Subject != "Presupuesto revisado" ||
		push.Emails[0].From[0].Name != "Ana" {
		t.Errorf("decrypted %s", plain)
	}
	for _, secret := range []string{"secret-capsule", device.Auth()} {
		if strings.Contains(stdout+stderr, secret) {
			t.Errorf("the output repeats %q", secret)
		}
	}
}

func TestPushProbeSilentFromAFile(t *testing.T) {
	service := newProbeService(t)
	keyFile, _ := newProbeKey(t)
	device := webpushtest.NewReceiver()
	file := filepath.Join(t.TempDir(), "subscription.json")
	if err := os.WriteFile(file, []byte(subscription(t, service.URL+"/p", device)), 0o600); err != nil {
		t.Fatal(err)
	}

	code, _, stderr := runCLI(t, "", "push", "probe", "-vapid-key-file", keyFile, "-subscription", file, "-silent")
	if code != exitOK {
		t.Fatalf("exit %d: %s", code, stderr)
	}
	if got := service.got.Header.Get("Urgency"); got != "low" {
		t.Errorf("Urgency = %q, want low", got)
	}
	plain, err := device.Decrypt(service.body)
	if err != nil || !strings.Contains(string(plain), `"EmailCount"`) {
		t.Errorf("decrypted %s, %v", plain, err)
	}
}

func TestPushProbeFailures(t *testing.T) {
	service := newProbeService(t)
	keyFile, _ := newProbeKey(t)
	device := webpushtest.NewReceiver()
	send := func(endpoint string) (int, string) {
		code, _, stderr := runCLI(t, subscription(t, endpoint, device),
			"push", "probe", "-vapid-key-file", keyFile, "-subscription", "-")
		return code, stderr
	}

	service.status, service.reply = http.StatusForbidden, `{"code":"relay.key_mismatch"}`
	if code, stderr := send(service.URL + "/p/v1/capsule"); code != exitFailure || !strings.Contains(stderr, "relay.key_mismatch") {
		t.Errorf("refusal: exit %d: %s", code, stderr)
	}

	service.status, service.reply = http.StatusFound, ""
	if code, _ := send(service.URL + "/p/v1/capsule"); code != exitFailure || service.got.URL.Path == "/elsewhere" {
		t.Error("a redirect was followed or reported as success")
	}

	dead := service.URL
	service.Close()
	if code, stderr := send(dead + "/p/v1/capsule"); code != exitFailure || strings.Contains(stderr, "capsule") {
		t.Errorf("unreachable: exit %d: %s", code, stderr)
	}

	for _, endpoint := range []string{"http://relay.example.com/p", "ftp://relay.example.com/p", "nonsense"} {
		if code, _ := send(endpoint); code != exitUsage {
			t.Errorf("%s: exit %d, want a usage error", endpoint, code)
		}
	}
}

func TestPushProbeUsage(t *testing.T) {
	keyFile, _ := newProbeKey(t)
	cases := [][]string{
		{"push"},
		{"push", "frobnicate"},
		{"push", "probe"},
		{"push", "probe", "-vapid-key-file", keyFile},
		{"push", "probe", "-vapid-key-file", keyFile, "extra"},
		{"push", "probe", "-vapid-key-file", keyFile, "-subscription", "-"}, // empty stdin
		// The parts of a subscription are not flags: ps would show them.
		{"push", "probe", "-vapid-key-file", keyFile, "-endpoint", "https://relay.example.com/p"},
		{"push", "probe", "-vapid-key-file", keyFile, "-auth", "x"},
	}
	for _, args := range cases {
		if code, _, stderr := runCLI(t, "", args...); code != exitUsage {
			t.Errorf("%v: exit %d, want %d: %s", args, code, exitUsage, stderr)
		}
	}
}

func TestPushProbeInitNeverReplacesAKey(t *testing.T) {
	keyFile, _ := newProbeKey(t)
	before, err := os.ReadFile(keyFile)
	if err != nil {
		t.Fatal(err)
	}
	if code, _, _ := runCLI(t, "", "push", "probe", "-vapid-key-file", keyFile, "-init"); code != exitFailure {
		t.Errorf("a second -init exited %d", code)
	}
	if after, _ := os.ReadFile(keyFile); string(after) != string(before) {
		t.Error("the key was replaced")
	}
}
