package jmaphttp

import (
	"testing"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/session/sessiontest"
)

// The device-session work plugs internal/session into this package. This keeps
// the import possible (no cycle) and today's requests session-less until it
// does: nothing here may start answering "yes, there is a session" by accident.
func TestSessionContractIsReachableAndInert(t *testing.T) {
	var _ session.Directory = (*sessiontest.Directory)(nil)
	if info, ok := session.FromContext(t.Context()); ok || info.HasScope(session.ScopePush) {
		t.Fatal("a request with no session was given one")
	}
}
