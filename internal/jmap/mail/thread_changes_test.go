package mail

import (
	"encoding/json"
	"testing"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/store"
)

// Thread/changes — RFC 8621 §3.2 over RFC 8620 §5.2. It is the same code as
// Email/changes (changes_test.go) over another list; what is here is that it is
// wired to it, and what it refuses.

// TestE1MethodsAreRegistered is the whole point of registering methods that
// only ever refuse, plus the ones E1 and E4 genuinely added.
//
// A method absent from the registry answers `unknownMethod`, which RFC 8620
// §3.6.1 defines as the server not knowing the method name at all — a statement
// about the SERVER, which a client generalizes to the whole surface. A
// registered method makes a statement about the REQUEST, which a client does
// not generalize.
func TestE1MethodsAreRegistered(t *testing.T) {
	f := &fakeReaders{state: "1-1"}
	registry := jmap.NewRegistry()
	RegisterQueryMethods(registry, f.deps())

	registered := make(map[string]bool)
	for _, name := range registry.MethodNames() {
		registered[name] = true
	}

	for _, want := range []string{
		// Added by E1: real, and the reason Mailbox/queryChanges below is not
		// the only Mailbox list method a client can reach.
		"Mailbox/query",
		// Answered for real since E4; registered since E1.
		"Thread/changes",
		// Registered to decline. Each one's reasoning lives on its handler.
		"Email/queryChanges",
		"Mailbox/queryChanges",
	} {
		if !registered[want] {
			t.Errorf("%s is not registered, so a client calling it gets unknownMethod — "+
				"which reads as a partial server rather than as a method this one answers or declines", want)
		}
	}
}

func TestThreadChangesTellsOfThreads(t *testing.T) {
	f := &fakeReaders{state: "1-1"}
	f.threadChanges = []store.Change{change(11, 0, 5), change(12, 6, 6), gone(change(13, 0, 7)), change(10, 0, 3)}

	raw, merr := f.deps().handleThreadChanges(callerCtx(), json.RawMessage(
		`{"accountId":"`+testAccountJMAPID()+`","sinceState":"`+stateAt(4)+`"}`))
	if merr != nil {
		t.Fatalf("Thread/changes refused: %v", merr)
	}
	resp := mustBe[*changesResponse](t, raw)
	for what, got := range map[int64][]string{11: resp.Updated, 12: resp.Created, 13: resp.Destroyed} {
		if len(got) != 1 || got[0] != EncodeThreadID(what) {
			t.Errorf("got %v, want thread %d alone", got, what)
		}
	}
}

// TestThreadChangesValidatesBeforeAnswering keeps the method from becoming an
// oracle. A request naming somebody else's account must get accountNotFound —
// not an empty diff, which would confirm the account exists.
func TestThreadChangesValidatesBeforeAnswering(t *testing.T) {
	f := &fakeReaders{state: "1-1"}

	cases := []struct {
		name string
		args string
		want jmap.ErrorCode
	}{{
		name: "a foreign account is accountNotFound",
		args: `{"accountId":"` + jmap.EncodeAccountID(otherAccountID) + `","sinceState":"1-1"}`,
		want: jmap.CodeAccountNotFound,
	}, {
		name: "a missing accountId is invalidArguments",
		args: `{"sinceState":"1-1"}`,
		want: jmap.CodeInvalidArguments,
	}, {
		// §5.2 makes sinceState required.
		name: "a missing sinceState is invalidArguments",
		args: `{"accountId":"` + testAccountJMAPID() + `"}`,
		want: jmap.CodeInvalidArguments,
	}, {
		// A state string this server never issued cannot be a cursor, and §5.2
		// names cannotCalculateChanges for it.
		name: "a foreign state string is cannotCalculateChanges",
		args: `{"accountId":"` + testAccountJMAPID() + `","sinceState":"not-a-cursor"}`,
		want: jmap.CodeCannotCalculateChanges,
	}}

	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			_, merr := f.deps().handleThreadChanges(callerCtx(), json.RawMessage(c.args))
			if merr == nil {
				t.Fatal("the call succeeded")
			}
			if merr.Code != c.want {
				t.Errorf("got %s, want %s", merr.Code, c.want)
			}
		})
	}
}

// TestThreadChangesRefusesWithoutACaller is the same authentication guard every
// handler carries: no caller in context is forbidden, never a guess at whose
// mail is being asked about.
func TestThreadChangesRefusesWithoutACaller(t *testing.T) {
	f := &fakeReaders{state: "1-1"}

	_, merr := f.deps().handleThreadChanges(contextNoCaller{}, json.RawMessage(
		`{"accountId":"`+testAccountJMAPID()+`","sinceState":"1-1"}`))
	if merr == nil || merr.Code != jmap.CodeForbidden {
		t.Errorf("got %v, want forbidden", merr)
	}
}
