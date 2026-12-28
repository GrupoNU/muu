package jmaphttp

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Server push as the HTTP layer sees it (docs/specs/L2-push.md §5.1): who may
// know about it and who may call it. The methods themselves are internal/push's.

type fakePush struct{ key string }

func (f *fakePush) SessionCapabilities() map[string]any {
	return map[string]any{jmap.CapPush: map[string]any{"bodyBytes": 2048},
		jmap.CapWebPushVAPID: map[string]any{"applicationServerKey": f.key}}
}
func (f *fakePush) AccountCapability() map[string]any { return map[string]any{"maxFilterDepth": 1} }
func (f *fakePush) ApplicationServerKey() string      { return f.key }

// pushServers is a server with push and the same one without it.
func pushServers(t *testing.T) (with, without *Server, push *fakePush) {
	t.Helper()
	push = &fakePush{key: "first"}
	with, _, _, _ = newTestServer(t, func(c *Config) { c.Push = push })
	for _, m := range []string{"PushSubscription/get", "PushSubscription/set"} {
		with.Registry().Register(m, jmap.CapCore, func(context.Context, json.RawMessage) (any, *jmap.MethodError) {
			return map[string]any{"list": []any{}}, nil
		})
	}
	without, _, _, _ = newTestServer(t, nil)
	return with, without, push
}

func TestOnlyADeviceWithTheScopeSeesPush(t *testing.T) {
	t.Parallel()
	with, without, push := pushServers(t)
	const base = "https://mail.example.test"
	text := func(s *Server, id *Identity) string {
		b, err := json.Marshal(s.sessionObject(t.Context(), base, id))
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	using := []string{jmap.CapCore, jmap.CapPush}
	for name, id := range map[string]*Identity{
		"a password":               caller(basicScopes(grantFull)...),
		"an app password":          caller(basicScopes(grantMail)...),
		"a portal":                 caller(grantableScopes(session.KindDelegated, store.AuthnDelegated)...),
		"a phone without the push": phone(store.AuthnMailboxPassword, session.ScopeMail, session.ScopeDevices),
	} {
		// For them nothing at all has changed, not even the state string.
		if got, want := text(with, id), text(without, id); got != want {
			t.Errorf("%s sees another session object with push on:\n%s\n%s", name, got, want)
		}
		if _, errType := call(t, with, id, using, "PushSubscription/get", "{}"); errType != string(jmap.ProblemUnknownCapability) {
			t.Errorf("%s may name the capability: %q", name, errType)
		}
		for _, m := range []string{"PushSubscription/get", "PushSubscription/set"} {
			if _, errType := call(t, with, id, []string{jmap.CapCore}, m, "{}"); errType != "forbidden" {
				t.Errorf("%s calling %s: %q, want forbidden", name, m, errType)
			}
		}
	}

	id := phone(store.AuthnAppPassword, session.ScopeMail, session.ScopePush)
	var doc struct {
		Capabilities    map[string]map[string]any
		PrimaryAccounts map[string]string
		Accounts        map[string]struct {
			AccountCapabilities map[string]map[string]any
		}
	}
	if err := json.Unmarshal([]byte(text(with, id)), &doc); err != nil {
		t.Fatal(err)
	}
	if doc.Capabilities[jmap.CapWebPushVAPID]["applicationServerKey"] != "first" ||
		doc.Capabilities[jmap.CapPush]["bodyBytes"] != float64(2048) || doc.PrimaryAccounts[jmap.CapPush] != id.AccountID ||
		doc.Accounts[id.AccountID].AccountCapabilities[jmap.CapPush]["maxFilterDepth"] != float64(1) {
		t.Errorf("the phone sees %+v", doc)
	}
	if name, errType := call(t, with, id, using, "PushSubscription/get", "{}"); name != "PushSubscription/get" {
		t.Errorf("the phone cannot call the method: %q %q", name, errType)
	}
	if strings.Contains(text(without, id), "push") {
		t.Error("a server without push mentions it")
	}
	if name, errType := call(t, without, id, []string{jmap.CapCore}, "PushSubscription/get", "{}"); errType != "unknownMethod" {
		t.Errorf("a server without push answers %q %q", name, errType)
	}

	// RFC 9749 §5: rotating the key is news to who uses it.
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	before, webBefore := with.sessionState(request, id), with.sessionState(request, caller(session.ScopeMail))
	push.key = "second"
	if with.sessionState(request, id) == before {
		t.Error("the session state did not change with the key")
	}
	if with.sessionState(request, caller(session.ScopeMail)) != webBefore {
		t.Error("the state changed for somebody who cannot see the key")
	}
}
