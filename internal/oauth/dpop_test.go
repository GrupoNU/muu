package oauth

import (
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/oauth/oauthtest"
)

// The examples of RFC 9449: figures 2 (a token request) and 13 (a resource
// request), both by the key whose thumbprint is in figure 9.
const (
	rfcHeader = "eyJ0eXAiOiJkcG9wK2p3dCIsImFsZyI6IkVTMjU2IiwiandrIjp7Imt0eSI6Ik" +
		"VDIiwieCI6Imw4dEZyaHgtMzR0VjNoUklDUkRZOXpDa0RscEJoRjQyVVFVZldWQVdCR" +
		"nMiLCJ5IjoiOVZFNGpmX09rX282NHpiVFRsY3VOSmFqSG10NnY5VERWclUwQ2R2R1JE" +
		"QSIsImNydiI6IlAtMjU2In19"
	rfcTokenProof = rfcHeader + ".eyJqdGkiOiItQndDM0VTYzZhY2MybFRjIiwiaHRtIj" +
		"oiUE9TVCIsImh0dSI6Imh0dHBzOi8vc2VydmVyLmV4YW1wbGUuY29tL3Rva2VuIiwia" +
		"WF0IjoxNTYyMjYyNjE2fQ.2-GxA6T8lP4vfrg8v-FdWP0A0zdrj8igiMLvqRMUvwnQg" +
		"4PtFLbdLXiOSsX0x7NVY-FNyJK70nfbV37xRZT3Lg"
	rfcResourceProof = rfcHeader + ".eyJqdGkiOiJlMWozVl9iS2ljOC1MQUVCIiwiaHRtIj" +
		"oiR0VUIiwiaHR1IjoiaHR0cHM6Ly9yZXNvdXJjZS5leGFtcGxlLm9yZy9wcm90ZWN0Z" +
		"WRyZXNvdXJjZSIsImlhdCI6MTU2MjI2MjYxOCwiYXRoIjoiZlVIeU8ycjJaM0RaNTNF" +
		"c05yV0JiMHhXWG9hTnk1OUlpS0NBcWtzbVFFbyJ9.2oW9RP35yRqzhrtNP86L-Ey71E" +
		"OptxRimPPToA1plemAgR6pxHF8y6-yqyVnmcw6Fy1dqd-jfxSYoMxhAJpLjA"
	rfcThumbprint  = "0ZcOCORZNYy-DWpqq30jZyJGHTN0d2HglBV3uiguA4I"
	rfcAccessToken = "Kz~8mXK1EalYznwH-LC-1fBAo.4Ljp~zsPE_NeO.gxU" // #nosec G101 -- the RFC's example; secret-guard:allow
	rfcTokenHash   = "fUHyO2r2Z3DZ53EsNrWBb0xWXoaNy59IiKCAqksmQEo" // secret-guard:allow
)

func newNonces(t *testing.T) *Nonces {
	t.Helper()
	n, err := NewNonces()
	if err != nil {
		t.Fatal(err)
	}
	return n
}

// The RFC's proofs verify: they get as far as the nonce, which they do not have.
// Their key has the thumbprint the RFC gives it; the example of RFC 7638 itself
// is an RSA key, which no proof here may have.
func TestProofsOfTheRFC(t *testing.T) {
	t.Parallel()
	nonces := newNonces(t)
	now := time.Unix(1562262616, 0)
	for _, tc := range []struct {
		proof, method, uri string
		want               error
	}{
		{rfcTokenProof, "POST", "https://server.example.com/token", ErrProofNonce},
		{rfcResourceProof, "GET", "https://resource.example.org/protectedresource", ErrProofNonce},
		{rfcTokenProof, "GET", "https://server.example.com/token", ErrProof},
		{rfcTokenProof, "POST", "https://resource.example.org/protectedresource", ErrProof},
		{rfcTokenProof[:len(rfcTokenProof)-1] + "A", "POST", "https://server.example.com/token", ErrProof},
	} {
		if _, err := CheckProof([]string{tc.proof}, tc.method, tc.uri, nonces, now); !errors.Is(err, tc.want) {
			t.Errorf("%s %s: %v, want %v", tc.method, tc.uri, err, tc.want)
		}
	}
	var h proofHeader
	if !decodeSegment(rfcHeader, &h) {
		t.Fatal("the header does not decode")
	}
	if _, got, err := proofKey(h.JWK); err != nil || got != rfcThumbprint {
		t.Errorf("thumbprint %s (%v), want %s", got, err, rfcThumbprint)
	}
	if !(Proof{ath: rfcTokenHash}).ForToken(AccessTokenHash(rfcAccessToken)) {
		t.Error("the hash of the RFC's access token is not the RFC's")
	}
}

const proofURI = "https://mail.example.test/jmap/api"

// S3, AC 1: every way a proof can be wrong.
func TestProofIsCheckedPointByPoint(t *testing.T) {
	t.Parallel()
	nonces, others := newNonces(t), newNonces(t)
	now := time.Date(2026, 12, 24, 12, 1, 0, 0, time.UTC)
	key, thief := oauthtest.NewKey(t), oauthtest.NewKey(t)
	jwk := key.JWK()
	header := map[string]any{"typ": "dpop+jwt", "alg": "ES256", "jwk": jwk}
	claims := oauthtest.Claims("POST", proofURI, nonces.Current(now), "a token", now)
	with := oauthtest.With
	h := func(change map[string]any) string { return key.Sign(with(header, change), claims) }
	c := func(change map[string]any) string { return key.Sign(header, with(claims, change)) }
	j := func(change map[string]any) string { return h(map[string]any{"jwk": with(jwk, change)}) }
	good := key.Proof(claims)
	parts := strings.Split(good, ".")

	for _, tc := range []struct {
		name    string
		headers []string
		want    error
	}{
		{"good", []string{good}, nil},
		{"with members nobody knows", []string{key.Sign(with(header, map[string]any{"kid": "k"}), with(claims, map[string]any{"extra": 1}))}, nil},
		{"none", nil, ErrProof},
		{"two headers", []string{good, good}, ErrProof},
		{"two in one header", []string{good + ", " + good}, ErrProof},
		{"empty", []string{""}, ErrProof},
		{"two parts", []string{parts[0] + "." + parts[1]}, ErrProof},
		{"padded", []string{good + "="}, ErrProof},
		{"too long", []string{c(map[string]any{"extra": strings.Repeat("a", 4096)})}, ErrProof},

		{"another typ", []string{h(map[string]any{"typ": "JWT"})}, ErrProof},
		{"no typ", []string{h(map[string]any{"typ": nil})}, ErrProof},
		{"alg none", []string{h(map[string]any{"alg": "none"})}, ErrProof},
		{"alg none, unsigned", []string{strings.TrimSuffix(h(map[string]any{"alg": "none"}), parts[2])}, ErrProof},
		{"alg HS256", []string{h(map[string]any{"alg": "HS256"})}, ErrProof},
		{"alg RS256", []string{h(map[string]any{"alg": "RS256"})}, ErrProof},
		{"alg ES384", []string{h(map[string]any{"alg": "ES384"})}, ErrProof},
		{"a critical extension", []string{h(map[string]any{"crit": []string{"b64"}, "b64": false})}, ErrProof},

		{"no jwk", []string{h(map[string]any{"jwk": nil})}, ErrProof},
		{"a private jwk", []string{j(map[string]any{"d": jwk["x"]})}, ErrProof},
		{"a symmetric member", []string{j(map[string]any{"k": "AAAA"})}, ErrProof},
		{"another kty", []string{j(map[string]any{"kty": "RSA"})}, ErrProof},
		{"another curve", []string{j(map[string]any{"crv": "P-384"})}, ErrProof},
		{"no y", []string{j(map[string]any{"y": nil})}, ErrProof},
		{"y is a number", []string{j(map[string]any{"y": 7})}, ErrProof},
		{"a short x", []string{j(map[string]any{"x": "AAAA"})}, ErrProof},
		{"off the curve", []string{j(map[string]any{"x": jwk["y"], "y": jwk["x"]})}, ErrProof},
		{"the point at infinity", []string{j(map[string]any{"x": strings.Repeat("A", 43), "y": strings.Repeat("A", 43)})}, ErrProof},

		{"signed in ASN.1", []string{key.SignASN1(header, claims)}, ErrProof},
		{"signed by another key", []string{thief.Sign(header, claims)}, ErrProof},
		{"no signature", []string{parts[0] + "." + parts[1] + "."}, ErrProof},
		{"a signature of zeros", []string{parts[0] + "." + parts[1] + "." + strings.Repeat("A", 86)}, ErrProof},
		{"other claims under the signature", []string{parts[0] + "." + strings.Split(c(map[string]any{"htm": "GET"}), ".")[1] + "." + parts[2]}, ErrProof},

		{"another method", []string{c(map[string]any{"htm": "GET"})}, ErrProof},
		{"the method in lower case", []string{c(map[string]any{"htm": "post"})}, ErrProof},
		{"no htm", []string{c(map[string]any{"htm": nil})}, ErrProof},
		{"another path", []string{c(map[string]any{"htu": "https://mail.example.test/oauth/token"})}, ErrProof},
		{"another host", []string{c(map[string]any{"htu": "https://evil.test/jmap/api"})}, ErrProof},
		{"http", []string{c(map[string]any{"htu": "http://mail.example.test/jmap/api"})}, ErrProof},
		{"another port", []string{c(map[string]any{"htu": "https://mail.example.test:8443/jmap/api"})}, ErrProof},
		{"a user in the URI", []string{c(map[string]any{"htu": "https://a@mail.example.test/jmap/api"})}, ErrProof},
		{"only the path", []string{c(map[string]any{"htu": "/jmap/api"})}, ErrProof},
		{"no htu", []string{c(map[string]any{"htu": nil})}, ErrProof},
		{"with query and fragment", []string{c(map[string]any{"htu": proofURI + "?a=b#c"})}, nil},
		{"written another way", []string{c(map[string]any{"htu": "HTTPS://Mail.Example.test:443/jmap/./x/../%61pi"})}, nil},

		{"no nonce", []string{c(map[string]any{"nonce": nil})}, ErrProofNonce},
		{"a nonce of the other endpoint", []string{c(map[string]any{"nonce": others.Current(now)})}, ErrProofNonce},
		{"the nonce of the epoch before", []string{c(map[string]any{"nonce": nonces.Current(now.Add(-5 * time.Minute))})}, nil},
		{"an old nonce", []string{c(map[string]any{"nonce": nonces.Current(now.Add(-10 * time.Minute))})}, ErrProofNonce},
		{"a nonce of the future", []string{c(map[string]any{"nonce": nonces.Current(now.Add(5 * time.Minute))})}, ErrProofNonce},

		{"no iat", []string{c(map[string]any{"iat": nil})}, ErrProof},
		{"iat as text", []string{c(map[string]any{"iat": "now"})}, ErrProof},
		{"iat with a fraction", []string{c(map[string]any{"iat": float64(now.Unix()) + 0.25})}, nil},
		{"a clock 14 minutes fast", []string{c(map[string]any{"iat": now.Add(14 * time.Minute).Unix()})}, nil},
		{"a clock 16 minutes fast", []string{c(map[string]any{"iat": now.Add(16 * time.Minute).Unix()})}, ErrProofClock},
		{"a clock 16 minutes slow", []string{c(map[string]any{"iat": now.Add(-16 * time.Minute).Unix()})}, ErrProofClock},

		{"no jti", []string{c(map[string]any{"jti": nil})}, ErrProof},
		{"a jti of 15", []string{c(map[string]any{"jti": strings.Repeat("a", 15)})}, ErrProof},
		{"a jti of 64", []string{c(map[string]any{"jti": strings.Repeat("a", 64)})}, nil},
		{"a jti of 65", []string{c(map[string]any{"jti": strings.Repeat("a", 65)})}, ErrProof},
	} {
		p, err := CheckProof(tc.headers, "POST", proofURI, nonces, now)
		if !errors.Is(err, tc.want) || (tc.want == nil) != (err == nil) {
			t.Errorf("%s: %v, want %v", tc.name, err, tc.want)
		}
		switch {
		case err != nil:
			if p != (Proof{}) {
				t.Errorf("%s: refused, and still says %+v", tc.name, p)
			}
			if strings.Contains(err.Error(), "example") || strings.Contains(err.Error(), parts[1]) {
				t.Errorf("%s: the error repeats the proof: %v", tc.name, err)
			}
		case p.Thumbprint != key.Thumbprint() || !p.ForToken(AccessTokenHash("a token")) || p.ForToken(AccessTokenHash("another")):
			t.Errorf("%s: %+v", tc.name, p)
		}
	}
}

// The expected URI is normalized by the same rules, so a path with escapes
// matches however either side writes them.
func TestNormalizeURI(t *testing.T) {
	t.Parallel()
	const base = "https://mail.example.test"
	for _, tc := range [][2]string{
		{base, base + "/"},
		{base + ":/a", base + "/a"},
		{base + "/jmap/download/a/b/caf%c3%a9%20.pdf", base + "/jmap/download/a/b/caf%C3%A9%20.pdf"},
		{base + "/%7eana", base + "/~ana"},
		{base + "/a%2Fb", base + "/a%2Fb"}, // an escaped slash is not a slash
		{"http://127.0.0.1:80/x", "http://127.0.0.1/x"},
		{base + "/a/../b", base + "/b"},
		{"http://[::1]:8620/x", "http://[::1]:8620/x"},
	} {
		if got, ok := normalizeURI(tc[0]); !ok || got != tc[1] {
			t.Errorf("%s: %q %t, want %q", tc[0], got, ok, tc[1])
		}
	}
	for _, bad := range []string{"", "mail.example.test/x", "ftp://mail.example.test/", "https:///x", "https://%zz/", "https:x", "http://:", "https://:443/"} {
		if got, ok := normalizeURI(bad); ok {
			t.Errorf("%q became %q", bad, got)
		}
	}
}

// AC 10: the key of the nonces belongs to the process.
func TestARestartInvalidatesEveryProof(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 24, 12, 1, 0, 0, time.UTC)
	before, after := newNonces(t), newNonces(t)
	proof := oauthtest.NewKey(t).Proof(oauthtest.Claims("POST", proofURI, before.Current(now), "", now))
	if _, err := CheckProof([]string{proof}, "POST", proofURI, before, now); err != nil {
		t.Fatal(err)
	}
	if _, err := CheckProof([]string{proof}, "POST", proofURI, after, now); !errors.Is(err, ErrProofNonce) {
		t.Errorf("a proof from before the restart: %v", err)
	}
}

func checked(t *testing.T, key *oauthtest.Key, nonces *Nonces, change map[string]any, now time.Time) Proof {
	t.Helper()
	claims := oauthtest.With(oauthtest.Claims("POST", proofURI, nonces.Current(now), "", now), change)
	p, err := CheckProof([]string{key.Proof(claims)}, "POST", proofURI, nonces, now)
	if err != nil {
		t.Fatal(err)
	}
	return p
}

// A used proof stays used for as long as its nonce is good, and is forgotten
// after.
func TestReplays(t *testing.T) {
	t.Parallel()
	r, nonces, key := NewReplays(), newNonces(t), oauthtest.NewKey(t)
	now := time.Date(2026, 12, 24, 12, 4, 0, 0, time.UTC)
	p := checked(t, key, nonces, nil, now)
	if err := r.Use("one", p, now); err != nil {
		t.Fatal(err)
	}
	for _, later := range []time.Duration{0, 59 * time.Second, 5*time.Minute + 59*time.Second} {
		if err := r.Use("one", p, now.Add(later)); !errors.Is(err, ErrProofReplayed) || !errors.Is(err, ErrProof) {
			t.Errorf("%s later: %v", later, err)
		}
	}
	// The same jti under a fresh nonce is still the same jti.
	again := checked(t, key, nonces, nil, now.Add(2*time.Minute))
	again.jti = p.jti
	if err := r.Use("one", again, now.Add(2*time.Minute)); !errors.Is(err, ErrProofReplayed) {
		t.Errorf("the jti under another nonce: %v", err)
	}
	if err := r.Use("two", p, now); err != nil {
		t.Errorf("another owner: %v", err)
	}
	// Two epochs on, the nonce itself refuses the proof and nothing is kept.
	end := now.Add(6 * time.Minute)
	if _, ok := nonces.check(nonces.Current(now), end); ok {
		t.Fatal("the nonce outlives the memory of its proofs")
	}
	if err := r.Use("three", checked(t, key, nonces, nil, end), end); err != nil || len(r.seen) != 1 {
		t.Errorf("%d owners remembered, want 1 (%v)", len(r.seen), err)
	}
}

// Filling the memory stops whoever filled it and nobody else, until its oldest
// part is no longer needed.
func TestReplaysAreBoundedForEachOwner(t *testing.T) {
	t.Parallel()
	r, now := NewReplays(), time.Date(2026, 12, 24, 12, 1, 0, 0, time.UTC)
	use := func(owner string, i int, at time.Time) error {
		return r.Use(owner, Proof{jti: sha256.Sum256([]byte{byte(i), byte(i >> 8)}), epoch: epochOf(at)}, at)
	}
	for i := range maxProofsRemembered {
		if err := use("greedy", i, now); err != nil {
			t.Fatalf("proof %d: %v", i, err)
		}
	}
	var full *TooManyProofsError
	if err := use("greedy", maxProofsRemembered, now); !errors.As(err, &full) || full.Wait != 9*time.Minute {
		t.Errorf("one too many: %v %+v", err, full)
	}
	if err := use("somebody", 0, now); err != nil {
		t.Errorf("somebody else: %v", err)
	}
	if err := use("greedy", 0, now); !errors.Is(err, ErrProofReplayed) {
		t.Errorf("a replay while full: %v", err)
	}
	if err := use("greedy", maxProofsRemembered, now.Add(full.Wait)); err != nil {
		t.Errorf("after the wait: %v", err)
	}
	if n := len(r.seen["greedy"]); n != 1 || len(r.seen) != 1 {
		t.Errorf("%d epochs and %d owners kept", n, len(r.seen))
	}
}

// AC 2. No input gets through without the signature of the key it names, and
// none breaks the parser.
func FuzzCheckProof(f *testing.F) {
	nonces, err := NewNonces()
	if err != nil {
		f.Fatal(err)
	}
	now := time.Date(2026, 12, 24, 12, 1, 0, 0, time.UTC)
	f.Add(rfcTokenProof)
	f.Add(rfcResourceProof)
	f.Add("e30.e30.")
	f.Add(rfcHeader + ".bnVsbA." + strings.Repeat("A", 86))
	f.Add(b64.EncodeToString([]byte(`{"typ":"dpop+jwt","alg":"ES256","jwk":{"kty":null}}`)) + ".W10.AA")
	f.Fuzz(func(t *testing.T, s string) {
		p, err := CheckProof([]string{s}, "POST", proofURI, nonces, now)
		// The key of the nonces is not in the corpus, so nothing can be right.
		if err == nil || p != (Proof{}) {
			t.Errorf("%q was accepted: %+v", s, p)
		}
	})
}

func FuzzNormalizeURI(f *testing.F) {
	f.Add("https://mail.example.test/%7eana/../x?y#z")
	f.Add("http://[::1]:80/%2")
	f.Fuzz(func(t *testing.T, s string) {
		once, ok := normalizeURI(s)
		if !ok {
			return
		}
		// Normalizing what is normal changes nothing: two forms of one URI cannot
		// end in two.
		if twice, ok := normalizeURI(once); !ok || twice != once {
			t.Errorf("%q: %q, then %q %t", s, once, twice, ok)
		}
	})
}

func TestProofHeaderIsNeverPartOfAnError(t *testing.T) {
	t.Parallel()
	j, err := json.Marshal(map[string]string{"typ": "secret-looking"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = CheckProof([]string{b64.EncodeToString(j) + ".e30.AA"}, "POST", proofURI, newNonces(t), time.Now())
	if err == nil || strings.Contains(err.Error(), "secret") || bytes.Contains([]byte(err.Error()), j) {
		t.Errorf("%v", err)
	}
}
