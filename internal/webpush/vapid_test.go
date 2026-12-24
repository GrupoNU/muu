package webpush

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/url"
	"strings"
	"testing"
	"time"
)

// The example of RFC 8292 §2.4, as its Figure 1 prints the header.
const (
	rfc8292Authorization = "vapid t=eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiJ9.eyJhdWQiOiJodHRwczovL3" +
		"B1c2guZXhhbXBsZS5uZXQiLCJleHAiOjE0NTM1MjM3NjgsInN1YiI6Im1ha" +
		"Wx0bzpwdXNoQGV4YW1wbGUuY29tIn0.i3CYb7t4xfxCDquptFOepC9GAu_H" +
		"LGkMlMuCGSK2rpiUfnK9ojFwDXb1JrErtmysazNjjvW2L9OkSSHzvoD1oA, k=" + rfc8292Key
	rfc8292Key = "BA1Hxzyi1RUM1b5wjxsn7nGxAszw2u61m164i3MrAIxHF6YK5h4SDYic-dRuU_RCPCfA5aq9ojSwk5Y2EmClBPs"
	rfc8292Exp = 1453523768
	rfc8292Aud = "https://push.example.net"
)

func TestRFC8292Example(t *testing.T) {
	// ES256 signatures are randomized and the RFC does not publish the private
	// key, so what can be reproduced byte for byte is everything signed.
	input, err := signingInput(vapidClaims{Audience: rfc8292Aud, Expiry: rfc8292Exp, Subject: "mailto:push@example.com"})
	if err != nil {
		t.Fatal(err)
	}
	c, err := ParseAuthorization(rfc8292Authorization)
	if err != nil {
		t.Fatal(err)
	}
	if want := c.Token()[:strings.LastIndex(c.Token(), ".")]; input != want {
		t.Errorf("signing input:\n got %s\nwant %s", input, want)
	}
	if _, err := c.Verify(rfc8292Aud, time.Unix(rfc8292Exp-3600, 0)); err != nil {
		t.Errorf("the RFC's own signature does not verify: %v", err)
	}
	if _, err := c.Verify(rfc8292Aud, time.Unix(rfc8292Exp+3600, 0)); err == nil {
		t.Error("the RFC's token verifies after it expired")
	}
}

func testSigner(t *testing.T, at *time.Time) *Signer {
	t.Helper()
	key, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	s, err := NewSigner(key)
	if err != nil {
		t.Fatal(err)
	}
	s.now = func() time.Time { return *at }
	return s
}

func mustURL(t *testing.T, s string) *url.URL {
	t.Helper()
	u, err := url.Parse(s)
	if err != nil {
		t.Fatal(err)
	}
	return u
}

func TestSignerClaimsAndReuse(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	s := testSigner(t, &now)
	endpoint := mustURL(t, "https://Relay.example.com:443/p/v1/k1.abc")

	first, err := s.Authorization(endpoint)
	if err != nil {
		t.Fatal(err)
	}
	c, err := ParseAuthorization(first)
	if err != nil {
		t.Fatal(err)
	}
	if got := base64.RawURLEncoding.EncodeToString(c.Key()); got != s.PublicKey() {
		t.Errorf("k = %s, want the signer's key", got)
	}
	if _, err := c.Verify("https://relay.example.com", now); err != nil {
		t.Errorf("own token does not verify: %v", err)
	}

	raw, err := base64.RawURLEncoding.DecodeString(strings.Split(c.Token(), ".")[1])
	if err != nil {
		t.Fatal(err)
	}
	var claims map[string]any
	if err := json.Unmarshal(raw, &claims); err != nil {
		t.Fatal(err)
	}
	exp, _ := claims["exp"].(float64)
	// No "sub" (P-13), and no "iat" or "nbf" that a skewed clock could break.
	if len(claims) != 2 || claims["aud"] != "https://relay.example.com" {
		t.Errorf("claims = %v, want exactly aud and exp", claims)
	}
	lifetime := time.Duration(exp-float64(now.Unix())) * time.Second
	if lifetime > 24*time.Hour {
		t.Errorf("exp is %s away; RFC 8292 §2 allows 24h", lifetime)
	}
	if lifetime != 12*time.Hour {
		t.Errorf("exp is %s away, want 12h", lifetime)
	}

	now = now.Add(10 * time.Hour)
	if again, _ := s.Authorization(endpoint); again != first {
		t.Error("a token with two hours left was not reused")
	}
	other, _ := s.Authorization(mustURL(t, "https://other.example.com/x"))
	if other == first {
		t.Error("a token was reused for another origin")
	}
	now = now.Add(61 * time.Minute)
	renewed, _ := s.Authorization(endpoint)
	if renewed == first {
		t.Error("a token in its last hour was not renewed")
	}
	s.Forget(endpoint)
	if fresh, _ := s.Authorization(endpoint); fresh == renewed {
		t.Error("Forget kept the token")
	}
}

func TestVerifyRefusals(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	s := testSigner(t, &now)
	const aud = "https://relay.example.com"
	token := func(c vapidClaims) string {
		tok, err := signToken(s.key, c)
		if err != nil {
			t.Fatal(err)
		}
		return tok
	}
	resign := func(header, payload string) string {
		input := base64URL.EncodeToString([]byte(header)) + "." + base64URL.EncodeToString([]byte(payload))
		sig, err := SignES256(s.key, input)
		if err != nil {
			t.Fatal(err)
		}
		return input + "." + sig
	}
	at := func(d time.Duration) float64 { return float64(now.Add(d).Unix()) }
	good := token(vapidClaims{Audience: aud, Expiry: at(time.Hour)})
	parts := strings.Split(good, ".")
	otherPayload := strings.Split(token(vapidClaims{Audience: aud, Expiry: at(2 * time.Hour)}), ".")[1]

	cases := []struct {
		name, token string
		ok          bool
	}{
		{"good", good, true},
		{"exactly a day", token(vapidClaims{Audience: aud, Expiry: at(24 * time.Hour)}), true},
		{"expired within the clock tolerance", token(vapidClaims{Audience: aud, Expiry: at(-30 * time.Second)}), true},
		{"expired", token(vapidClaims{Audience: aud, Expiry: at(-2 * time.Minute)}), false},
		{"48 hours", token(vapidClaims{Audience: aud, Expiry: at(48 * time.Hour)}), false},
		{"exp beyond what a time can hold", token(vapidClaims{Audience: aud, Expiry: 1e300}), false},
		{"no exp", resign(jwtHeader, `{"aud":"`+aud+`"}`), false},
		{"another origin", token(vapidClaims{Audience: "https://push.example.net", Expiry: at(time.Hour)}), false},
		{"origin with a slash", token(vapidClaims{Audience: aud + "/", Expiry: at(time.Hour)}), false},
		{"a list of audiences", resign(jwtHeader, `{"aud":["`+aud+`"],"exp":1800003600}`), false},
		{"alg none", resign(`{"alg":"none"}`, `{"aud":"`+aud+`","exp":1800003600}`), false},
		{"critical extension", resign(`{"alg":"ES256","crit":["x"]}`, `{"aud":"`+aud+`","exp":1800003600}`), false},
		{"payload swapped", parts[0] + "." + otherPayload + "." + parts[2], false},
		{"no signature", parts[0] + "." + parts[1] + ".", false},
		{"two segments", parts[0] + "." + parts[1], false},
	}
	for _, tc := range cases {
		c, err := ParseAuthorization("vapid t=" + tc.token + ", k=" + s.PublicKey())
		if err != nil {
			t.Errorf("%s: parse: %v", tc.name, err)
			continue
		}
		if _, err := c.Verify(aud, now); (err == nil) != tc.ok {
			t.Errorf("%s: err = %v, want ok = %v", tc.name, err, tc.ok)
		}
	}

	// Signed by one key, presented under another.
	stranger := testSigner(t, &now)
	c, err := ParseAuthorization("vapid t=" + good + ",k=" + stranger.PublicKey())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := c.Verify(aud, now); err == nil {
		t.Error("a token verifies under a key that did not sign it")
	}
}

func TestParseAuthorization(t *testing.T) {
	for _, header := range []string{"", "Bearer abc", "Basic dTpw", "vapidx t=a"} {
		if _, err := ParseAuthorization(header); !errors.Is(err, ErrNoCredentials) {
			t.Errorf("%q: err = %v, want ErrNoCredentials", header, err)
		}
	}
	for _, header := range []string{
		"vapid", "vapid t=a.b.c", "vapid k=" + rfc8292Key, "vapid t=a, k=zzz",
		"vapid t=a, t=b, k=" + rfc8292Key,
		"vapid t=" + strings.Repeat("a", maxCredentialsSize) + ", k=" + rfc8292Key,
	} {
		if _, err := ParseAuthorization(header); err == nil || errors.Is(err, ErrNoCredentials) {
			t.Errorf("%.40q: err = %v, want a malformed-credentials error", header, err)
		}
	}
	for _, header := range []string{
		"VAPID k=" + rfc8292Key + ",t=a.b.c",
		`vapid t="a.b.c", k="` + rfc8292Key + `", extra=1`,
	} {
		if c, err := ParseAuthorization(header); err != nil || c.Token() != "a.b.c" {
			t.Errorf("%.40q: %v", header, err)
		}
	}
}

func TestOrigin(t *testing.T) {
	for in, want := range map[string]string{
		"https://relay.example.com/p/v1/x":     "https://relay.example.com",
		"HTTPS://Relay.Example.com:443/x":      "https://relay.example.com",
		"https://relay.example.com:8443/x":     "https://relay.example.com:8443",
		"http://127.0.0.1:80/":                 "http://127.0.0.1",
		"https://[2001:db8::1]:8443/p":         "https://[2001:db8::1]:8443",
		"https://u:p@relay.example.com/?q#top": "https://relay.example.com",
	} {
		if got := Origin(mustURL(t, in)); got != want {
			t.Errorf("Origin(%s) = %s, want %s", in, got, want)
		}
	}
}

func TestNewRequest(t *testing.T) {
	now := time.Unix(1_800_000_000, 0)
	s := testSigner(t, &now)
	req, err := NewRequest(t.Context(), "https://relay.example.com/p/v1/k1.abc", s,
		Message{Body: []byte("x"), TTL: 48 * time.Hour, Urgency: UrgencyHigh, Topic: "abc"})
	if err != nil {
		t.Fatal(err)
	}
	for name, want := range map[string]string{
		"TTL": "172800", "Urgency": "high", "Topic": "abc",
		"Content-Encoding": "aes128gcm", "Content-Type": "application/json",
	} {
		if got := req.Header.Get(name); got != want {
			t.Errorf("%s = %q, want %q", name, got, want)
		}
	}

	const capsule = "k1.sealed-bytes"
	for _, endpoint := range []string{"https://relay.example.com/%zz" + capsule, "/p/v1/" + capsule, "https:// bad/" + capsule} {
		if _, err := NewRequest(t.Context(), endpoint, s, Message{}); err == nil {
			t.Errorf("%q accepted", endpoint)
		} else if strings.Contains(err.Error(), capsule) {
			t.Errorf("the error quotes the endpoint: %v", err)
		}
	}
}
