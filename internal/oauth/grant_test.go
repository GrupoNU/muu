package oauth

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"errors"
	"net/url"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/session"
)

// The verifier of RFC 7636 appendix B, whose challenge is testChallenge.
const testVerifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"

func exchangeForm(clientID string, change url.Values) url.Values {
	form := url.Values{
		"grant_type": {"authorization_code"}, "code": {"a-code"}, "client_id": {clientID},
		"redirect_uri": {testRedirect}, "code_verifier": {testVerifier}, "resource": {Resource(testIssuer)},
	}
	for k, v := range change {
		if v == nil {
			delete(form, k)
		} else {
			form[k] = v
		}
	}
	return form
}

func TestParseExchange(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	_, id := register(t, cs, nil)
	for name, tc := range map[string]struct {
		change    url.Values
		code, muu string
	}{
		"complete":                 {nil, "", ""},
		"without resource":         {url.Values{"resource": nil}, "", ""},
		"resource twice, the same": {url.Values{"resource": {Resource(testIssuer), Resource(testIssuer)}}, "", ""},
		"something unknown":        {url.Values{"audience": {"x"}}, "", ""},
		"no grant type":            {url.Values{"grant_type": nil}, ErrInvalidRequest, CodeMalformed},
		"a refresh":                {url.Values{"grant_type": {"refresh_token"}}, ErrUnsupportedGrantType, ""},
		"a password":               {url.Values{"grant_type": {"password"}}, ErrUnsupportedGrantType, ""}, // secret-guard:allow
		"no code":                  {url.Values{"code": nil}, ErrInvalidRequest, CodeMalformed},
		"no redirect":              {url.Values{"redirect_uri": nil}, ErrInvalidRequest, CodeMalformed},
		"no client":                {url.Values{"client_id": nil}, ErrInvalidRequest, CodeMalformed},
		"no verifier":              {url.Values{"code_verifier": nil}, ErrInvalidRequest, CodeMalformed},
		"a short verifier":         {url.Values{"code_verifier": {testVerifier[1:]}}, ErrInvalidRequest, CodeMalformed},
		"a long verifier":          {url.Values{"code_verifier": {strings.Repeat("a", 129)}}, ErrInvalidRequest, CodeMalformed},
		"a verifier with spaces":   {url.Values{"code_verifier": {testVerifier + " "}}, ErrInvalidRequest, CodeMalformed},
		"code twice":               {url.Values{"code": {"a", "a"}}, ErrInvalidRequest, CodeMalformed},
		"an unknown one twice":     {url.Values{"x": {"a", "b"}}, ErrInvalidRequest, CodeMalformed},
		"another resource":         {url.Values{"resource": {testIssuer}}, ErrInvalidTarget, CodeResourceNotHere},
		"one resource too many":    {url.Values{"resource": {Resource(testIssuer), "https://evil.test/"}}, ErrInvalidTarget, CodeResourceNotHere},
		"a client of another key":  {url.Values{"client_id": {id[:len(id)-2] + "AA"}}, ErrInvalidClient, CodeClientUnknown},
	} {
		_, err := ParseExchange(exchangeForm(id, tc.change), Resource(testIssuer), cs)
		var refused *TokenError
		switch {
		case tc.code == "" && err != nil:
			t.Errorf("%s: %v", name, err)
		case tc.code != "" && (!errors.As(err, &refused) || refused.Code != tc.code || refused.MuuCode != tc.muu):
			t.Errorf("%s: %v, want %s %s", name, err, tc.code, tc.muu)
		}
	}
}

func TestOnlyWhoAskedCanRedeem(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	c, id := register(t, cs, nil)
	other, _ := register(t, cs, map[string]any{"software_id": "another"})
	hash, _ := c.Hash()
	otherHash, _ := other.Hash()
	e, err := ParseExchange(exchangeForm(id, nil), Resource(testIssuer), cs)
	if err != nil {
		t.Fatal(err)
	}
	if !e.Redeems(hash, testRedirect, testChallenge) {
		t.Fatal("the app itself cannot")
	}
	if e.Redeems(otherHash, testRedirect, testChallenge) || e.Redeems(hash, testRedirect+"/", testChallenge) ||
		e.Redeems(hash, testRedirect, testThumbprint) || e.Redeems(hash, testRedirect, "") || e.Redeems(nil, testRedirect, testChallenge) {
		t.Error("somebody else can")
	}
	// "plain" is not a method here: the challenge itself proves nothing.
	plain, err := ParseExchange(exchangeForm(id, url.Values{"code_verifier": {testChallenge}}), Resource(testIssuer), cs)
	if err != nil || plain.Redeems(hash, testRedirect, testChallenge) {
		t.Errorf("the challenge passed for its verifier (%v)", err)
	}
}

func TestAccessTokens(t *testing.T) {
	t.Parallel()
	a, hash, err := NewAccessToken()
	if err != nil {
		t.Fatal(err)
	}
	b, _, _ := NewAccessToken()
	if a == b || !IsAccessToken(a) || !bytes.Equal(hash, AccessTokenHash(a)) || len(hash) != 32 {
		t.Errorf("%d %d", len(a), len(hash))
	}
	for _, s := range []string{"", a[1:], a + "A", "mds1_" + a[5:], a[:len(a)-1], a[:len(a)-1] + "="} {
		if IsAccessToken(s) {
			t.Errorf("%q passes for an access token", s)
		}
	}
}

// Spec §5.8, "Forma": what S4 will have to recognize.
func TestRefreshTokenForm(t *testing.T) {
	t.Parallel()
	key := bytes.Repeat([]byte{9}, 32)
	id := session.DeviceID("dv_" + b64.EncodeToString(bytes.Repeat([]byte{5}, 16)))
	token, err := RefreshToken(key, id, 258)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := b64.DecodeString(strings.TrimPrefix(token, "mrt1_"))
	if err != nil || len(raw) != 16+4+32 || !bytes.Equal(raw[:16], bytes.Repeat([]byte{5}, 16)) || !bytes.Equal(raw[16:20], []byte{0, 0, 1, 2}) {
		t.Fatalf("%v %x", err, raw)
	}
	m := hmac.New(sha256.New, key)
	m.Write(append([]byte("rt"), raw[:20]...))
	if !hmac.Equal(raw[20:], m.Sum(nil)) {
		t.Error("the MAC is not over rt, the session and the generation")
	}
	if again, _ := RefreshToken(key, id, 258); again != token {
		t.Error("the same generation gave another token")
	}
	for _, bad := range []session.DeviceID{"", "dv_", "ss_AAAAAAAAAAAAAAAAAAAAAA", "dv_AAAA"} {
		if _, err := RefreshToken(key, bad, 0); err == nil {
			t.Errorf("a refresh token for %q", bad)
		}
	}
	if _, err := RefreshToken(key[:31], id, 0); err == nil {
		t.Error("a short key was accepted")
	}
}
