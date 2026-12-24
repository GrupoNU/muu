package oauth

import (
	"bytes"
	"errors"
	"net/url"
	"testing"

	"github.com/GrupoNU/muu/internal/session"
)

// The table of spec §5.8, without a server.
func TestRotationRules(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		name      string
		r         Rotation
		presented uint32
		want      Step
	}{
		{"the first token", Rotation{}, 0, StepAdvance},
		{"one never given", Rotation{}, 1, StepUnknown},
		{"the newest", Rotation{Generation: 5}, 5, StepAdvance},
		{"the newest, in use", Rotation{Generation: 5, Confirmed: true}, 5, StepAdvance},
		{"the one before, nobody has used the newest", Rotation{Generation: 5}, 4, StepRepeat},
		{"the one before, repeated already", Rotation{Generation: 5, Retried: true}, 4, StepRepeat},
		{"the one before, the newest in use", Rotation{Generation: 5, Confirmed: true}, 4, StepReuse},
		{"two before", Rotation{Generation: 5}, 3, StepReuse},
		{"the first of all", Rotation{Generation: 5}, 0, StepReuse},
		{"the future", Rotation{Generation: 5}, 6, StepUnknown},
		{"the largest", Rotation{Generation: 5}, ^uint32(0), StepUnknown},
	} {
		if got := tc.r.Judge(tc.presented); got != tc.want {
			t.Errorf("%s: %d, want %d", tc.name, got, tc.want)
		}
	}
}

func TestRotationCountsRetriesInARow(t *testing.T) {
	t.Parallel()
	r := Rotation{Confirmed: true}
	step := func(retried bool) bool {
		t.Helper()
		next, ok := r.Advance()
		if next.Generation != r.Generation+1 || next.Confirmed || next.Retried {
			t.Fatalf("after %+v comes %+v", r, next)
		}
		r = next
		if retried {
			r = r.Repeat().Repeat() // twice is still one answer lost
		}
		return ok
	}
	// Two in a row, one that arrived, and three in a row.
	for i, retried := range []bool{true, true, false, true, true, true} {
		if !step(retried) {
			t.Fatalf("ended at rotation %d: %+v", i, r)
		}
	}
	if step(false) {
		t.Errorf("three answers in a row were repeated and the session goes on: %+v", r)
	}
}

func TestParseRefreshToken(t *testing.T) {
	t.Parallel()
	key := bytes.Repeat([]byte{9}, 32)
	id := session.DeviceID("dv_" + b64.EncodeToString(bytes.Repeat([]byte{5}, 16)))
	token, err := RefreshToken(key, id, 7)
	if err != nil {
		t.Fatal(err)
	}
	got, ok := ParseRefreshToken(token)
	if !ok || got.Device != id || got.Generation != 7 || !got.VerifiedBy(key) || got.VerifiedBy(bytes.Repeat([]byte{8}, 32)) {
		t.Errorf("%+v %t", got, ok)
	}
	raw, _ := b64.DecodeString(token[5:])
	for i := range raw { // no byte of it can change
		forged := bytes.Clone(raw)
		forged[i] ^= 1
		if p, ok := ParseRefreshToken("mrt1_" + b64.EncodeToString(forged)); !ok || p.VerifiedBy(key) {
			t.Errorf("byte %d changed: parsed %t, verified %t", i, ok, p.VerifiedBy(key))
		}
	}
	for _, bad := range []string{"", token[5:], "mat1_" + token[5:], token + "A", token[:len(token)-4]} {
		if _, ok := ParseRefreshToken(bad); ok {
			t.Errorf("%q passes for a refresh token", bad)
		}
	}
}

func TestParseRefresh(t *testing.T) {
	t.Parallel()
	cs := newClients(t, 1)
	c, id := register(t, cs, nil)
	_, other := register(t, cs, map[string]any{"software_id": "another"})
	hash, _ := c.Hash()
	key := bytes.Repeat([]byte{9}, 32)
	token, _ := RefreshToken(key, session.DeviceID("dv_"+b64.EncodeToString(make([]byte, 16))), 0)
	granted := []string{session.ScopeMail, session.ScopePush}
	for name, tc := range map[string]struct {
		change url.Values
		// early is refused when parsed; the rest only when the token has been seen.
		early     bool
		code, muu string
	}{
		"complete":                 {nil, false, "", ""},
		"with its resource":        {url.Values{"resource": {Resource(testIssuer)}}, false, "", ""},
		"with a scope it has":      {url.Values{"scope": {session.ScopeMail}}, false, "", ""},
		"no token":                 {url.Values{"refresh_token": nil}, true, ErrInvalidRequest, CodeMalformed},            // secret-guard:allow
		"two tokens":               {url.Values{"refresh_token": {token, token}}, true, ErrInvalidRequest, CodeMalformed}, // secret-guard:allow
		"not a token":              {url.Values{"refresh_token": {"hello"}}, true, ErrInvalidGrant, CodeTokenInvalid},     // secret-guard:allow
		"no client":                {url.Values{"client_id": nil}, false, ErrInvalidRequest, CodeMalformed},
		"two clients":              {url.Values{"client_id": {id, id}}, false, ErrInvalidRequest, CodeMalformed},
		"a client nobody opens":    {url.Values{"client_id": {"mc1_AAAA"}}, false, ErrInvalidClient, CodeClientUnknown},
		"another registration":     {url.Values{"client_id": {other}}, false, ErrInvalidGrant, CodeTokenInvalid},
		"another resource":         {url.Values{"resource": {testIssuer}}, false, ErrInvalidTarget, CodeResourceNotHere},
		"a scope it was not given": {url.Values{"scope": {session.ScopeMail + " " + session.ScopeDevices}}, false, ErrInvalidScope, CodeScopeNotGranted},
	} {
		form := url.Values{"grant_type": {"refresh_token"}, "refresh_token": {token}, "client_id": {id}}
		for k, v := range tc.change {
			if v == nil {
				delete(form, k)
			} else {
				form[k] = v
			}
		}
		r, err := ParseRefresh(form, Resource(testIssuer))
		var early *TokenError
		errors.As(err, &early)
		if (early != nil) != tc.early {
			t.Errorf("%s: refused when parsed: %v", name, err)
			continue
		}
		problem := early
		if early == nil {
			problem = r.Problem(cs, hash, granted)
		}
		switch {
		case tc.code == "" && problem != nil:
			t.Errorf("%s: %v", name, problem)
		case tc.code != "" && (problem == nil || problem.Code != tc.code || problem.MuuCode != tc.muu):
			t.Errorf("%s: %v, want %s %s", name, problem, tc.code, tc.muu)
		}
	}
}
