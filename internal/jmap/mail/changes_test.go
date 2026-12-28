package mail

import (
	"encoding/json"
	"fmt"
	"testing"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/store"
)

// Email/changes and Mailbox/changes over the fakes: the RFC 8620 §5.2
// rules, the maxChanges split, and which states are refused.

func changes(t *testing.T, f *fakeReaders, method, args string) map[string]any {
	t.Helper()
	h := f.deps().handleEmailChanges
	if method == "Mailbox/changes" {
		h = f.deps().handleMailboxChanges
	}
	result, merr := h(callerCtx(), json.RawMessage(args))
	if merr != nil {
		t.Fatalf("%s failed: %v", method, merr)
	}
	return reencode(t, result)
}

func changesError(t *testing.T, f *fakeReaders, method, args string) *jmap.MethodError {
	t.Helper()
	h := f.deps().handleEmailChanges
	if method == "Mailbox/changes" {
		h = f.deps().handleMailboxChanges
	}
	result, merr := h(callerCtx(), json.RawMessage(args))
	if merr == nil {
		t.Fatalf("%s unexpectedly succeeded: %+v", method, result)
	}
	return merr
}

func stringsOf(t *testing.T, resp map[string]any, key string) []string {
	t.Helper()
	raw, ok := resp[key].([]any)
	if !ok {
		t.Fatalf("%s is %T, want an array", key, resp[key])
	}
	out := make([]string, 0, len(raw))
	for _, v := range raw {
		s, ok := v.(string)
		if !ok {
			t.Fatalf("%s contains %T, want a string id", key, v)
		}
		out = append(out, s)
	}
	return out
}

// stateAt is the state of a client that was told everything up to a number.
func stateAt(seq int64) string { return settled(testEpoch, seq) }

// change is one row of the feed: born at a number, last changed at another.
func change(id, born, last int64) store.Change {
	return store.Change{ID: id, CreatedSeq: born, ChangedSeq: last, RowSeq: last}
}

func gone(c store.Change) store.Change { c.Destroyed = true; return c }

// ---------------------------------------------------------------------------
// the §5.2 coalescing rules
// ---------------------------------------------------------------------------

// Each of the three rules, implemented exactly as written, plus the plain
// created/updated/destroyed cases.
func TestEmailChangesAppliesTheCoalescingRules(t *testing.T) {
	cases := []struct {
		name string
		row  store.Change
		// which bucket the id must land in; "" means it must not appear at all
		want string
	}{{
		name: "created after the cursor is created",
		row:  change(1, 20, 20),
		want: "created",
	}, {
		// §5.2: "If a record has been created AND updated since the old state,
		// the server SHOULD just return the id in the 'created' list".
		name: "created then updated is reported as created only",
		row:  change(2, 20, 30),
		want: "created",
	}, {
		name: "an older message touched after the cursor is updated",
		row:  change(3, 1, 30),
		want: "updated",
	}, {
		// §5.2: "If a record has been updated AND destroyed since the old
		// state, the server SHOULD just return the id in the 'destroyed'
		// list".
		name: "an older message tombstoned is destroyed",
		row:  gone(change(4, 1, 30)),
		want: "destroyed",
	}, {
		// §5.2: "...the server SHOULD remove the id from the response entirely.
		// However, it MAY include it in just the 'destroyed' list". It does: a
		// client that found it in a list meanwhile would keep it for ever.
		name: "created and destroyed since is told as destroyed",
		row:  gone(change(5, 20, 30)),
		want: "destroyed",
	}}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			f := newFakeReaders()
			f.changes = []store.Change{tc.row}

			resp := changes(t, f, "Email/changes", fmt.Sprintf(
				`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), stateAt(10)))

			id := EncodeEmailID(tc.row.ID)
			for _, bucket := range []string{"created", "updated", "destroyed"} {
				got := stringsOf(t, resp, bucket)
				inBucket := len(got) == 1 && got[0] == id
				switch {
				case bucket == tc.want && !inBucket:
					t.Errorf("%s = %v, want it to contain %s", bucket, got, id)
				case bucket != tc.want && inBucket:
					t.Errorf("%s unexpectedly contains %s", bucket, id)
				}
			}
		})
	}
}

// A client that began when the account was empty has seen nothing, so everything
// it is told about is created.
func TestEmailChangesFromTheZeroStateReportsEverythingAsCreated(t *testing.T) {
	f := newFakeReaders()
	f.changes = []store.Change{
		change(1, 1, 1),
		change(2, 2, 9),
	}

	resp := changes(t, f, "Email/changes", fmt.Sprintf(
		`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), stateAt(0)))

	if got := stringsOf(t, resp, "created"); len(got) != 2 {
		t.Errorf("created = %v, want both messages", got)
	}
	if got := stringsOf(t, resp, "updated"); len(got) != 0 {
		t.Errorf("updated = %v, want empty", got)
	}
}

// ---------------------------------------------------------------------------
// maxChanges and intermediate states
// ---------------------------------------------------------------------------

// §5.2: "the server MUST ensure the number of ids returned across 'created',
// 'updated', and 'destroyed' does not exceed this limit" — and when there are
// more, it "SHOULD generate an update to take the client to an intermediate
// state, from which the client can continue to call 'Foo/changes' until it is
// fully up to date."
//
// The test walks the whole window through intermediate states and checks the
// client ends up having seen every change exactly once.
func TestEmailChangesSplitsOnMaxChangesAndResumesExactly(t *testing.T) {
	const total = 25
	f := newFakeReaders()
	for i := 1; i <= total; i++ {
		// Three transactions, and none ends where a page does.
		seq := int64(100 + i/10)
		f.changes = append(f.changes, change(int64(i), seq, seq))
	}

	for _, maxChanges := range []int{1, 4, 10, 25, 100} {
		t.Run(fmt.Sprintf("maxChanges=%d", maxChanges), func(t *testing.T) {
			seen := map[string]int{}
			state := stateAt(10)

			for round := 0; round < total+5; round++ {
				resp := changes(t, f, "Email/changes", fmt.Sprintf(
					`{"accountId":%q,"sinceState":%q,"maxChanges":%d}`,
					testAccountJMAPID(), state, maxChanges))

				ids := stringsOf(t, resp, "created")
				if len(ids) > maxChanges {
					t.Fatalf("returned %d ids, exceeding maxChanges=%d", len(ids), maxChanges)
				}
				for _, id := range ids {
					seen[id]++
				}

				// §5.2: oldState is "the 'sinceState' argument echoed back".
				if resp["oldState"] != state {
					t.Errorf("oldState = %v, want the echoed %q", resp["oldState"], state)
				}
				next, _ := resp["newState"].(string)
				if next == "" {
					t.Fatal("newState is empty")
				}
				more, ok := resp["hasMoreChanges"].(bool)
				if !ok {
					t.Fatalf("hasMoreChanges is %T, want a boolean", resp["hasMoreChanges"])
				}
				if !more {
					break
				}
				if next == state {
					t.Fatal("hasMoreChanges is true but newState did not advance; the client would loop forever")
				}
				state = next
			}

			if len(seen) != total {
				t.Errorf("saw %d distinct ids, want %d", len(seen), total)
			}
			for id, n := range seen {
				if n != 1 {
					t.Errorf("id %s was reported %d times; a split must not duplicate", id, n)
				}
			}
		})
	}
}

// §5.2: "If supplied by the client, the value MUST be a positive integer
// greater than 0. If a value outside of this range is given, the server MUST
// reject the call with an 'invalidArguments' error."
func TestEmailChangesRejectsZeroMaxChanges(t *testing.T) {
	f := newFakeReaders()
	merr := changesError(t, f, "Email/changes", fmt.Sprintf(
		`{"accountId":%q,"sinceState":%q,"maxChanges":0}`, testAccountJMAPID(), stateAt(0)))
	if merr.Code != jmap.CodeInvalidArguments {
		t.Errorf("code = %q, want invalidArguments", merr.Code)
	}
}

// What changed twice moves ahead of the page it was going to be in. A client
// that is between two pages hears of it there, and as what it is for this client:
// something it never saw.
func TestEmailChangesBetweenPagesRemembersWhereTheClientBegan(t *testing.T) {
	f := newFakeReaders()
	f.changes = []store.Change{change(1, 10, 10), change(2, 10, 10), change(3, 1, 11)}
	ask := func(state string) map[string]any {
		return changes(t, f, "Email/changes", fmt.Sprintf(
			`{"accountId":%q,"sinceState":%q,"maxChanges":1}`, testAccountJMAPID(), state))
	}

	first := ask(stateAt(9))
	if got := stringsOf(t, first, "created"); len(got) != 1 || got[0] != EncodeEmailID(1) {
		t.Fatalf("created = %v, want the first message", got)
	}
	f.changes[1] = change(2, 10, 12) // read, before the second page

	next, _ := first["newState"].(string)
	second := ask(next)
	if got := stringsOf(t, second, "updated"); len(got) != 1 || got[0] != EncodeEmailID(3) {
		t.Fatalf("updated = %v, want the third message", got)
	}
	next, _ = second["newState"].(string)
	third := ask(next)
	if got := stringsOf(t, third, "created"); len(got) != 1 || got[0] != EncodeEmailID(2) {
		t.Errorf("the message that moved ahead was told as %v, want created", third)
	}
	if third["newState"] != stateAt(12) || third["hasMoreChanges"] != false {
		t.Errorf("the last page leads to %v, want the state of the account", third["newState"])
	}
}

// ---------------------------------------------------------------------------
// cannotCalculateChanges
// ---------------------------------------------------------------------------

// A cursor AHEAD of everything the account has recorded was not issued for
// this account, so it cannot be enumerated from.
//
// §5.2: "'cannotCalculateChanges': The server cannot calculate the changes
// from the state string given by the client... The client MUST invalidate its
// Foo cache."
func TestEmailChangesRefusesACursorFromTheFuture(t *testing.T) {
	f := newFakeReaders()
	f.changes = []store.Change{change(1, 10, 10)}

	merr := changesError(t, f, "Email/changes", fmt.Sprintf(
		`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), stateAt(9999)))
	if merr.Code != jmap.CodeCannotCalculateChanges {
		t.Errorf("code = %q, want cannotCalculateChanges", merr.Code)
	}
}

// A valid state whose changes have all been changed again since is still valid.
func TestEmailChangesAcceptsACursorOlderThanEveryCurrentRow(t *testing.T) {
	f := newFakeReaders()
	f.changes = []store.Change{
		change(1, 1, 100),
		change(2, 2, 200),
	}

	resp := changes(t, f, "Email/changes", fmt.Sprintf(
		`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), stateAt(10)))

	if got := stringsOf(t, resp, "updated"); len(got) != 2 {
		t.Errorf("updated = %v, want both rewritten messages reported as updates", got)
	}
}

// A cursor exactly at the account's watermark is answerable and reports
// nothing further.
func TestEmailChangesAcceptsACursorAtTheWatermark(t *testing.T) {
	f := newFakeReaders()
	f.changes = []store.Change{change(1, 100, 100)}

	resp := changes(t, f, "Email/changes", fmt.Sprintf(
		`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), stateAt(100)))
	for _, bucket := range []string{"created", "updated", "destroyed"} {
		if got := stringsOf(t, resp, bucket); len(got) != 0 {
			t.Errorf("%s = %v, want empty at the watermark", bucket, got)
		}
	}
}

// A state that is not one of this epoch is refused, and not read as "from the
// beginning", which would tell the client of the whole mailbox as created and
// look like success. The states of the versions before are among them.
func TestEmailChangesRefusesAForeignStateString(t *testing.T) {
	f := newFakeReaders()
	f.changes = []store.Change{change(1, 10, 10)}
	for _, state := range []string{
		"garbage", "-1", "0-0", "1766600000000000000-26869", settled("another", 5), testEpoch, testEpoch + "-", testEpoch + "-x",
		testEpoch + "-1-1", testEpoch + "-1-1-1-1",
	} {
		t.Run(state, func(t *testing.T) {
			merr := changesError(t, f, "Email/changes", fmt.Sprintf(
				`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), state))
			if merr.Code != jmap.CodeCannotCalculateChanges {
				t.Errorf("code = %q, want cannotCalculateChanges", merr.Code)
			}
		})
	}
}

func TestChangesRequiresSinceState(t *testing.T) {
	f := newFakeReaders()
	merr := changesError(t, f, "Email/changes", fmt.Sprintf(
		`{"accountId":%q}`, testAccountJMAPID()))
	if merr.Code != jmap.CodeInvalidArguments {
		t.Errorf("code = %q, want invalidArguments", merr.Code)
	}
}

func TestChangesRefusesAnotherAccount(t *testing.T) {
	f := newFakeReaders()
	merr := changesError(t, f, "Email/changes", fmt.Sprintf(
		`{"accountId":%q,"sinceState":"0-0"}`, jmap.EncodeAccountID(otherAccountID)))
	if merr.Code != jmap.CodeAccountNotFound {
		t.Errorf("code = %q, want accountNotFound", merr.Code)
	}
}

// ---------------------------------------------------------------------------
// Mailbox/changes
// ---------------------------------------------------------------------------

// RFC 8621 §2.2: "If only the 'totalEmails', 'unreadEmails', 'totalThreads',
// and/or 'unreadThreads' Mailbox properties have changed since the old state,
// this will be the list of properties that may have changed. If the server is
// unable to tell if only counts have changed, it MUST just be null."
func TestMailboxChangesReportsUpdatedProperties(t *testing.T) {
	t.Run("only counts moved: the property list", func(t *testing.T) {
		f := newFakeReaders()
		// The first was renamed too, and that was told already.
		f.mailboxChanges = []store.Change{{ID: 1, ChangedSeq: 20, RowSeq: 10}, {ID: 2, ChangedSeq: 21}}

		resp := changes(t, f, "Mailbox/changes", fmt.Sprintf(
			`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), stateAt(10)))

		props := stringsOf(t, resp, "updatedProperties")
		want := map[string]bool{
			"totalEmails": true, "unreadEmails": true,
			"totalThreads": true, "unreadThreads": true,
		}
		if len(props) != len(want) {
			t.Fatalf("updatedProperties = %v, want the four count properties", props)
		}
		for _, p := range props {
			if !want[p] {
				t.Errorf("updatedProperties contains %q, which is not a count property", p)
			}
		}
		if got := stringsOf(t, resp, "updated"); len(got) != 2 {
			t.Errorf("updated = %v, want both mailboxes", got)
		}
	})

	t.Run("a mailbox row moved: null, because more than counts changed", func(t *testing.T) {
		f := newFakeReaders()
		f.mailboxChanges = []store.Change{{ID: 1, ChangedSeq: 20, RowSeq: 11}, {ID: 2, ChangedSeq: 21}}

		resp := changes(t, f, "Mailbox/changes", fmt.Sprintf(
			`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), stateAt(10)))

		if v, present := resp["updatedProperties"]; !present || v != nil {
			t.Errorf("updatedProperties = %v, want null when a mailbox row itself changed", v)
		}
	})

	t.Run("nothing changed: no updated ids", func(t *testing.T) {
		f := newFakeReaders()
		f.mailboxChanges = []store.Change{change(1, 0, 10)}

		resp := changes(t, f, "Mailbox/changes", fmt.Sprintf(
			`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), stateAt(10)))

		if got := stringsOf(t, resp, "updated"); len(got) != 0 {
			t.Errorf("updated = %v, want empty", got)
		}
	})
}

// A page of folders is as large as the client asked for, and a folder that is
// gone is told.
func TestMailboxChangesPagesAndTellsWhatIsGone(t *testing.T) {
	f := newFakeReaders()
	f.mailboxChanges = []store.Change{change(1, 0, 20), change(2, 20, 20), gone(change(3, 0, 21))}

	first := changes(t, f, "Mailbox/changes", fmt.Sprintf(
		`{"accountId":%q,"sinceState":%q,"maxChanges":2}`, testAccountJMAPID(), stateAt(10)))
	if len(stringsOf(t, first, "updated")) != 1 || len(stringsOf(t, first, "created")) != 1 || first["hasMoreChanges"] != true {
		t.Fatalf("the first page is %v, want two folders and more to come", first)
	}
	second := changes(t, f, "Mailbox/changes", fmt.Sprintf(
		`{"accountId":%q,"sinceState":%q}`, testAccountJMAPID(), first["newState"]))
	if got := stringsOf(t, second, "destroyed"); len(got) != 1 || got[0] != EncodeMailboxID(3) {
		t.Errorf("destroyed = %v, want the folder that is gone", got)
	}
}

// ---------------------------------------------------------------------------
// queryChanges
// ---------------------------------------------------------------------------

// Both /queryChanges methods exist and decline conformingly (ADR §2). The
// method must EXIST — unknownMethod would read to a client as a broken server.
func TestQueryChangesDeclinesConformingly(t *testing.T) {
	f := newFakeReaders()
	deps := f.deps()

	for name, h := range map[string]func(ctx contextType, args json.RawMessage) (any, *jmap.MethodError){
		"Email/queryChanges":   deps.handleEmailQueryChanges,
		"Mailbox/queryChanges": deps.handleMailboxQueryChanges,
	} {
		t.Run(name, func(t *testing.T) {
			_, merr := h(callerCtx(), json.RawMessage(fmt.Sprintf(
				`{"accountId":%q,"sinceQueryState":"q1"}`, testAccountJMAPID())))
			if merr == nil {
				t.Fatal("queryChanges succeeded; it must decline")
			}
			if merr.Code != jmap.CodeCannotCalculateChanges {
				t.Errorf("code = %q, want cannotCalculateChanges", merr.Code)
			}
		})
	}
}

// The refusal must not become an oracle: another account's id gets
// accountNotFound, which is what every other method answers.
func TestQueryChangesChecksTheAccountBeforeDeclining(t *testing.T) {
	f := newFakeReaders()
	_, merr := f.deps().handleEmailQueryChanges(callerCtx(), json.RawMessage(fmt.Sprintf(
		`{"accountId":%q}`, jmap.EncodeAccountID(otherAccountID))))
	if merr == nil || merr.Code != jmap.CodeAccountNotFound {
		t.Errorf("error = %v, want accountNotFound", merr)
	}
}

// Every method J3 registers must be present under the mail capability, so a
// missing registration fails here rather than at a client's first call.
func TestRegisterQueryMethodsRegistersTheWholeFamily(t *testing.T) {
	f := newFakeReaders()
	registry := jmap.NewRegistry()
	RegisterQueryMethods(registry, f.deps())

	want := []string{
		"Email/changes", "Email/query", "Email/queryChanges",
		"Mailbox/changes", "Mailbox/queryChanges",
	}
	got := map[string]bool{}
	for _, name := range registry.MethodNames() {
		got[name] = true
	}
	for _, name := range want {
		if !got[name] {
			t.Errorf("method %q was not registered", name)
		}
	}
}
