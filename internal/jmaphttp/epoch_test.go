package jmaphttp

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/mailhtml"
	"github.com/GrupoNU/muu/internal/session"
)

type fakeEpochs struct {
	epoch string
	err   error
}

func (f *fakeEpochs) EpochID(context.Context) (string, error) { return f.epoch, f.err }

// docs/specs/L2-exact-changes.md §6.1: the session tells the epoch, and its state,
// which is in every answer, changes with it.
func TestTheSessionTellsTheEpoch(t *testing.T) {
	t.Parallel()
	epochs := &fakeEpochs{epoch: "first"}
	s, _, _, _ := newTestServer(t, func(c *Config) { c.Epochs = epochs })
	id := caller(session.ScopeMail)
	request := httptest.NewRequest(http.MethodGet, "/", nil)
	read := func() (epoch, policy, state string) {
		t.Helper()
		raw, err := json.Marshal(s.sessionObject(t.Context(), "https://mail.example.test", id))
		if err != nil {
			t.Fatal(err)
		}
		var doc struct {
			State           string
			Capabilities    map[string]map[string]any
			PrimaryAccounts map[string]string
		}
		if err := json.Unmarshal(raw, &doc); err != nil {
			t.Fatal(err)
		}
		if doc.PrimaryAccounts[jmap.CapSync] != id.AccountID {
			t.Errorf("no primary account for %s", jmap.CapSync)
		}
		epoch, _ = doc.Capabilities[jmap.CapSync]["epoch"].(string)
		policy, _ = doc.Capabilities[jmap.CapSync]["htmlPolicy"].(string)
		return epoch, policy, doc.State
	}

	epoch, policy, state := read()
	if epoch != "first" || policy != mailhtml.PolicyVersion || policy == "" {
		t.Errorf("the session tells epoch %q and policy %q", epoch, policy)
	}
	inAnswers := s.sessionState(request, id)
	epochs.epoch = "second"
	if epoch, _, now := read(); epoch != "second" || now == state {
		t.Errorf("renewed, it tells %q and its state went from %q to %q", epoch, state, now)
	}
	if s.sessionState(request, id) == inAnswers {
		t.Error("the state in the answers did not change")
	}

	// A database that is away for a second is not another epoch.
	inAnswers = s.sessionState(request, id)
	epochs.err = errors.New("away")
	if epoch, _, _ := read(); epoch != "second" || s.sessionState(request, id) != inAnswers {
		t.Errorf("without a database it tells %q", epoch)
	}

	if _, errType := call(t, s, id, []string{jmap.CapCore, jmap.CapSync}, "Core/echo", "{}"); errType != "" {
		t.Errorf("naming the capability answers %q", errType)
	}
}
