package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/relay"
	"github.com/GrupoNU/muu/internal/webpush"
)

// testEnviron writes a complete set of files with keys made for this test, and
// returns the variables that name them.
func testEnviron(t *testing.T) map[string]string {
	t.Helper()
	dir := t.TempDir()
	write := func(name, content string) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	random := func() string {
		b := make([]byte, 32)
		if _, err := rand.Read(b); err != nil {
			t.Fatal(err)
		}
		return base64.StdEncoding.EncodeToString(b) + "\n"
	}
	key, err := webpush.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return map[string]string{
		"RELAY_ADDR":             "127.0.0.1:0",
		"RELAY_PUBLIC_URL":       "https://relay.example.com",
		"RELAY_SEAL_KEYS_FILE":   write("seal", "k1:"+random()),
		"RELAY_MAC_KEY_FILE":     write("mac", random()),
		"RELAY_REVOCATIONS_FILE": filepath.Join(dir, "revocations"),
		"RELAY_APNS_TEAM_ID":     "TEAM000000",
		"RELAY_APNS_KEYS":        "KEYONE0000:" + write("apns.p8", string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))),
		"RELAY_APNS_TOPICS":      "com.example.muu, com.example.muu.dev",
		"PATH":                   "/usr/bin",
	}
}

func list(vars map[string]string) []string {
	out := make([]string, 0, len(vars))
	for k, v := range vars {
		out = append(out, k+"="+v)
	}
	return out
}

func TestRunServesAndStops(t *testing.T) {
	var logs bytes.Buffer
	ctx, stop := context.WithCancel(t.Context())
	defer stop()
	vars := testEnviron(t)
	vars["RELAY_METRICS_ADDR"], vars["RELAY_METRICS_TOKEN_FILE"] = "127.0.0.1:0", vars["RELAY_MAC_KEY_FILE"]
	bearer, err := os.ReadFile(vars["RELAY_METRICS_TOKEN_FILE"])
	if err != nil {
		t.Fatal(err)
	}
	address, done := make(chan [2]net.Addr, 1), make(chan error, 1)
	go func() {
		done <- run(ctx, list(vars), &logs, func(a, m net.Addr) { address <- [2]net.Addr{a, m} })
	}()
	var base, metrics string
	select {
	case a := <-address:
		base, metrics = "http://"+a[0].String(), "http://"+a[1].String()
		if err := probe(a[0].String()); err != nil {
			t.Errorf("probe: %v", err)
		}
	case err := <-done:
		t.Fatalf("run: %v", err)
	}

	resp, err := http.Get(base + "/v1/status")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), `"platforms":["apns","apns-sandbox"]`) {
		t.Errorf("status = %d %s", resp.StatusCode, body)
	}

	vapid, err := webpush.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	signer, err := webpush.NewSigner(vapid)
	if err != nil {
		t.Fatal(err)
	}
	request, _ := json.Marshal(map[string]any{
		"platform": "apns-sandbox", "app": "com.example.muu.dev",
		"token": strings.Repeat("ab", 32), "vapidKey": signer.PublicKey(), "slot": 0,
	})
	resp, err = http.Post(base+"/v1/registrations", "application/json", bytes.NewReader(request))
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK || !strings.Contains(string(body), "https://relay.example.com/p/v1/k1.") {
		t.Errorf("registration = %d %s", resp.StatusCode, body)
	}

	req, err := http.NewRequest(http.MethodGet, metrics+"/metrics", http.NoBody)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(bearer)))
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	body, _ = io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	if !strings.Contains(string(body), `relay_registrations_total{platform="apns-sandbox",result="ok"} 1`) {
		t.Errorf("metrics = %d %s", resp.StatusCode, body)
	}

	stop()
	if err := <-done; err != nil {
		t.Errorf("run: %v", err)
	}
	if err := probe(strings.TrimPrefix(base, "http://")); err == nil {
		t.Error("a stopped relay is healthy")
	}
	if !strings.Contains(logs.String(), "muu-relay is running") || strings.Contains(logs.String(), "127.0.0.1") {
		t.Errorf("logs = %s", logs.String())
	}
}

func TestLoadConfigRefusals(t *testing.T) {
	cases := map[string]struct {
		change func(map[string]string)
		want   []string
	}{
		"nothing set": {func(v map[string]string) { clear(v) }, []string{
			"RELAY_PUBLIC_URL is required", "RELAY_SEAL_KEYS_FILE is required", "RELAY_MAC_KEY_FILE is required",
			"RELAY_REVOCATIONS_FILE is required", "no push platform is configured",
		}},
		"missing file":      {func(v map[string]string) { v["RELAY_APNS_KEYS"] += ".gone" }, []string{"RELAY_APNS_KEYS"}},
		"half of APNs":      {func(v map[string]string) { delete(v, "RELAY_APNS_TEAM_ID") }, []string{"RELAY_APNS_TEAM_ID is required"}},
		"key without an id": {func(v map[string]string) { v["RELAY_APNS_KEYS"] = "/apns.p8" }, []string{"RELAY_APNS_KEYS"}},
		"five keys": {func(v map[string]string) {
			v["RELAY_APNS_KEYS"] = strings.Repeat(v["RELAY_APNS_KEYS"]+",", 4) + v["RELAY_APNS_KEYS"]
		}, []string{"at most 4"}},
		"half of FCM": {func(v map[string]string) { v["RELAY_FCM_PROJECT_ID"] = "muu-test-project" }, []string{
			"RELAY_FCM_CREDENTIALS_FILE is required", "RELAY_FCM_PACKAGES is required",
		}},
		"spare FCM credential alone": {func(v map[string]string) { v["RELAY_FCM_SECONDARY_CREDENTIALS_FILE"] = "/x" }, []string{"FCM itself"}},
		"sunset":                     {func(v map[string]string) { v["RELAY_SUNSET"] = "soon" }, []string{"RELAY_SUNSET"}},
		"metrics without a token":    {func(v map[string]string) { v["RELAY_METRICS_ADDR"] = ":9090" }, []string{"go together"}},
		"misspelled":                 {func(v map[string]string) { v["RELAY_PUBLIC_ULR"] = "x" }, []string{"RELAY_PUBLIC_ULR is not a setting"}},
		"not built yet":              {func(v map[string]string) { v["RELAY_LIMIT_X"] = "1" }, []string{"RELAY_LIMIT_X is not a setting"}},
		"body too large":             {func(v map[string]string) { v["RELAY_MAX_BODY"] = "4096" }, []string{"RELAY_MAX_BODY"}},
		"body too small":             {func(v map[string]string) { v["RELAY_MAX_BODY"] = "100" }, []string{"RELAY_MAX_BODY"}},
		"lifetime":                   {func(v map[string]string) { v["RELAY_ENDPOINT_LIFETIME"] = "90" }, []string{"RELAY_ENDPOINT_LIFETIME"}},
		"proxies":                    {func(v map[string]string) { v["RELAY_TRUSTED_PROXIES"] = "proxy" }, []string{"RELAY_TRUSTED_PROXIES"}},
		"header dump":                {func(v map[string]string) { v["GODEBUG"] = "x=1,http2debug=2" }, []string{"http2debug"}},
	}
	for name, tc := range cases {
		vars := testEnviron(t)
		tc.change(vars)
		_, err := loadConfig(list(vars))
		if err == nil {
			t.Errorf("%s: accepted", name)
			continue
		}
		for _, want := range tc.want {
			if !strings.Contains(err.Error(), want) {
				t.Errorf("%s: the error does not mention %q: %v", name, want, err)
			}
		}
	}
	// A file with a bare key, no kid: the error must not show the key.
	vars := testEnviron(t)
	raw, err := os.ReadFile(vars["RELAY_MAC_KEY_FILE"])
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(vars["RELAY_SEAL_KEYS_FILE"], raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := loadConfig(list(vars)); err == nil || strings.Contains(err.Error(), strings.TrimSpace(string(raw))) {
		t.Errorf("err = %v; want one that does not show the key", err)
	}
}

func TestSeveralAPNsKeys(t *testing.T) {
	vars, other := testEnviron(t), testEnviron(t)
	vars["RELAY_APNS_KEYS"] += ", KEYTWO0000:" + strings.TrimPrefix(other["RELAY_APNS_KEYS"], "KEYONE0000:")
	cfg, err := loadConfig(list(vars))
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.apnsKeys) != 2 || cfg.apnsKeys[0].ID != "KEYONE0000" || cfg.apnsKeys[1].ID != "KEYTWO0000" {
		t.Errorf("%d keys loaded", len(cfg.apnsKeys))
	}
}

// A relay for Android alone is a relay.
func TestFCMOnly(t *testing.T) {
	vars := testEnviron(t)
	for _, name := range []string{"RELAY_APNS_TEAM_ID", "RELAY_APNS_KEYS", "RELAY_APNS_TOPICS"} {
		delete(vars, name)
	}
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	account, err := json.Marshal(map[string]string{
		"type": "service_account", "client_email": "relay@example.com",
		"private_key": string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})),
	})
	if err != nil {
		t.Fatal(err)
	}
	file := filepath.Join(t.TempDir(), "fcm.json")
	if err := os.WriteFile(file, account, 0o600); err != nil {
		t.Fatal(err)
	}
	vars["RELAY_FCM_PROJECT_ID"], vars["RELAY_FCM_CREDENTIALS_FILE"], vars["RELAY_FCM_PACKAGES"] = "muu-test-project", file, "com.example.muu"
	cfg, err := loadConfig(list(vars))
	if err != nil {
		t.Fatal(err)
	}
	providers, _, err := platforms(cfg, slog.New(slog.DiscardHandler))
	if err != nil || len(providers) != 1 || providers[relay.PlatformFCM] == nil {
		t.Errorf("providers = %v, %v", providers, err)
	}
}
