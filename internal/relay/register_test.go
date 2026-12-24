package relay

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func (r *rig) unregister(endpoint, revokeToken string) *httptest.ResponseRecorder {
	body, err := json.Marshal(map[string]string{"endpoint": endpoint, "revokeToken": revokeToken})
	if err != nil {
		r.t.Fatal(err)
	}
	return r.do(httptest.NewRequest(http.MethodDelete, pathRegistrations, bytes.NewReader(body)))
}

func TestRegistrationRefusals(t *testing.T) {
	r := newRig(t, func(o *Options) { delete(o.Providers, PlatformFCM) })
	key := r.signer.PublicKey()
	cases := []struct {
		name     string
		req      registerRequest
		mentions string
	}{
		{"unserved platform", registerRequest{PlatformFCM, testApp, strings.Repeat("a", 40), key, new(int)}, "platform"},
		{"unknown platform", registerRequest{"pager", testApp, testDevice, key, new(int)}, "platform"},
		{"another app", registerRequest{PlatformAPNs, "com.example.other", testDevice, key, new(int)}, "app"},
		{"token not hex", registerRequest{PlatformAPNs, testApp, strings.Repeat("z", 64), key, new(int)}, "token"},
		{"no token", registerRequest{PlatformAPNs, testApp, "", key, new(int)}, "token"},
		{"token of odd length", registerRequest{PlatformAPNs, testApp, testDevice + "a", key, new(int)}, "token"},
		{"endpoint over 2048", registerRequest{PlatformAPNs, testApp, strings.Repeat("ab", 800), key, new(int)}, "token is too long"},
		{"token with a path", registerRequest{PlatformAPNs, testApp, testDevice + "/../x", key, new(int)}, "token"},
		{"no slot", registerRequest{PlatformAPNs, testApp, testDevice, key, nil}, "slot"},
		{"slot 4", registerRequest{PlatformAPNs, testApp, testDevice, key, new(4)}, "slot"},
		{"slot -1", registerRequest{PlatformAPNs, testApp, testDevice, key, new(-1)}, "slot"},
		{"no key", registerRequest{PlatformAPNs, testApp, testDevice, "", new(int)}, "vapidKey"},
	}
	for i, tc := range cases {
		body, err := json.Marshal(tc.req)
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(http.MethodPost, pathRegistrations, bytes.NewReader(body))
		req.RemoteAddr = fmt.Sprintf("198.51.100.%d:1", i+1) // each with its own quota
		w := r.do(req)
		expect(t, tc.name, w, http.StatusBadRequest, codeBadRequest)
		if !strings.Contains(w.Body.String(), tc.mentions) {
			t.Errorf("%s: the answer does not name %s: %s", tc.name, tc.mentions, w.Body)
		}
	}
	for name, body := range map[string]string{"not JSON": "{", "too large": `{"app":"` + strings.Repeat("a", maxRegistrationBody) + `"}`} {
		req := httptest.NewRequest(http.MethodPost, pathRegistrations, strings.NewReader(body))
		expect(t, name, r.do(req), http.StatusBadRequest, codeBadRequest)
	}
}

// "Don't make assumptions about device token size."
func TestAPNsTokensOfAnySizeRegisterAndDeliver(t *testing.T) {
	r := newRig(t)
	for _, bytes := range []int{1, 16, 32, 100, 300, 600} {
		token := strings.Repeat("a7", bytes)
		reg := r.registered(PlatformAPNs, token)
		if len(reg.Endpoint) > 2048 {
			t.Errorf("a %d-byte token made an endpoint of %d", bytes, len(reg.Endpoint))
		}
		expect(t, fmt.Sprint(bytes), r.push(reg.Endpoint), http.StatusCreated, "")
		if got := r.provider.got[len(r.provider.got)-1].Token; got != token {
			t.Errorf("a %d-byte token arrived changed", bytes)
		}
	}
}

func TestFCMTokenForm(t *testing.T) {
	for token, want := range map[string]bool{
		strings.Repeat("a", 31):                   false,
		"dQw4_w9-WgX:" + strings.Repeat("A", 140): true,
		strings.Repeat("a", 40) + " ":             false,
		strings.Repeat("a", 40) + "/x":            false,
		strings.Repeat("a", 4097):                 false,
	} {
		if _, ok := canonicalToken(PlatformFCM, token); ok != want {
			t.Errorf("%.20q (%d characters): %v, want %v", token, len(token), ok, want)
		}
	}
	// A token whose endpoint no Muu server would accept is refused at the door.
	r := newRig(t)
	w := r.registerAs(testPeer, PlatformFCM, strings.Repeat("a", 2000), r.signer.PublicKey())
	expect(t, "endpoint over 2048", w, http.StatusBadRequest, codeBadRequest)
}

func TestRegistrationQuotas(t *testing.T) {
	r := newRig(t)
	key := r.signer.PublicKey()
	for i := range 10 {
		w := r.registerAs(testPeer, PlatformAPNs, fmt.Sprintf("%064x", i), key)
		expect(t, "within the address quota", w, http.StatusOK, "")
	}
	expect(t, "eleventh from one address", r.registerAs(testPeer, PlatformAPNs, fmt.Sprintf("%064x", 11), key),
		http.StatusTooManyRequests, codeRateLimited)

	// One account from many addresses, and the same token in another spelling.
	for i := range 4 {
		w := r.registerAs(fmt.Sprintf("198.51.100.%d:1", i+1), PlatformAPNs, testDevice, key)
		expect(t, "within the account quota", w, http.StatusOK, "")
	}
	expect(t, "fifth of one account", r.registerAs("198.51.100.99:1", PlatformAPNs, strings.ToUpper(testDevice), key),
		http.StatusTooManyRequests, codeRateLimited)
	r.now = r.now.Add(time.Hour)
	expect(t, "an hour later", r.registerAs(testPeer, PlatformAPNs, testDevice, key), http.StatusOK, "")
}

func TestRevocation(t *testing.T) {
	r := newRig(t)
	reg, other := r.registered(PlatformAPNs, testDevice), r.registered(PlatformAPNs, testDevice)
	expect(t, "before", r.push(reg.Endpoint), http.StatusCreated, "")

	for name, w := range map[string]*httptest.ResponseRecorder{
		"no token":                 r.unregister(reg.Endpoint, ""),
		"another endpoint's token": r.unregister(reg.Endpoint, other.RevokeToken),
		"another relay":            r.unregister(strings.Replace(reg.Endpoint, "relay.", "other.", 1), reg.RevokeToken),
		"not an endpoint":          r.unregister("x", reg.RevokeToken),
	} {
		expect(t, name, w, http.StatusNotFound, codeEndpointUnknown)
	}
	expect(t, "still alive", r.push(reg.Endpoint), http.StatusCreated, "")

	expect(t, "revoke", r.unregister(reg.Endpoint, reg.RevokeToken), http.StatusNoContent, "")
	expect(t, "revoke again", r.unregister(reg.Endpoint, reg.RevokeToken), http.StatusNoContent, "")
	calls := r.provider.calls()
	expect(t, "after", r.push(reg.Endpoint), http.StatusNotFound, codeEndpointUnknown)
	if r.provider.calls() != calls {
		t.Error("a revoked endpoint reached the platform")
	}
	expect(t, "the device's other endpoint", r.push(other.Endpoint), http.StatusCreated, "")
}

func TestRevocationThatCannotBeStoredIsNotConfirmed(t *testing.T) {
	r := newRig(t)
	reg := r.registered(PlatformAPNs, testDevice)
	_ = r.server.opts.Revocations.Close()
	expect(t, "disk failure", r.unregister(reg.Endpoint, reg.RevokeToken), http.StatusServiceUnavailable, codeUnavailable)
}

func TestRevocationListSurvivesARestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "revocations")
	list, err := OpenRevocations(path, testStart)
	if err != nil {
		t.Fatal(err)
	}
	long, short := registrationID{1}, registrationID{2}
	for id, expires := range map[registrationID]time.Time{long: testStart.Add(48 * time.Hour), short: testStart.Add(time.Hour)} {
		if err := list.revoke(id, expires); err != nil {
			t.Fatal(err)
		}
	}
	if err := list.Close(); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(raw, long[:]) || strings.Contains(string(raw), fmt.Sprintf("%x", long[:])) {
		t.Error("the file holds a registration id, not only its hash")
	}

	// The process died in the middle of a line: that one was never confirmed.
	torn := fmt.Sprintf("%x", sha256.Sum256([]byte("torn")))[:20]
	if err := os.WriteFile(path, append(raw, torn...), 0o600); err != nil {
		t.Fatal(err)
	}
	list, err = OpenRevocations(path, testStart.Add(2*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if !list.revoked(long) {
		t.Error("a revocation was lost in a restart")
	}
	if list.revoked(short) {
		t.Error("an expired revocation is kept")
	}
	if err := list.revoke(registrationID{3}, testStart.Add(72*time.Hour)); err != nil {
		t.Fatal(err)
	}
	_ = list.Close()
	list, err = OpenRevocations(path, testStart.Add(2*time.Hour))
	if err != nil {
		t.Fatalf("the list written after a torn line does not load: %v", err)
	}
	defer func() { _ = list.Close() }()
	if !list.revoked(registrationID{3}) || !list.revoked(long) {
		t.Error("entries around the torn line were lost")
	}
	list.sweep(testStart.Add(1000 * time.Hour))
	if len(list.entries) != 0 {
		t.Error("expired entries stay in memory")
	}
}

func TestDamagedRevocationListIsAnError(t *testing.T) {
	path := filepath.Join(t.TempDir(), "revocations")
	if err := os.WriteFile(path, []byte("garbage\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := OpenRevocations(path, testStart); err == nil {
		t.Fatal("a damaged list was accepted: whatever that line revoked is alive again")
	}
	if raw, _ := os.ReadFile(path); string(raw) != "garbage\n" {
		t.Error("the damaged list was overwritten")
	}
}
