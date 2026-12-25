package mail_test

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
)

// The faults of docs/specs/L2-exact-changes.md §2, one by one. Each was seen to
// lose a change with the cursor that was a date.

// heard follows a state to its end and returns everything it was told of, and
// where.
func (c *follower) heard(t *testing.T, typ, state string, most int) (told map[string][]string, last string) {
	t.Helper()
	told = map[string][]string{}
	for range 100 {
		got, err := c.call(typ+"/changes", map[string]any{"sinceState": state, "maxChanges": most})
		if err != nil {
			t.Fatal(err)
		}
		n := 0
		for _, kind := range []string{"created", "updated", "destroyed"} {
			for _, id := range array(t, got, kind) {
				told[kind] = append(told[kind], fmt.Sprint(id))
				n++
			}
		}
		if n > most {
			t.Fatalf("%s/changes told of %d, at most %d were asked for", typ, n, most)
		}
		state = fmt.Sprint(got["newState"])
		if got["hasMoreChanges"] != true {
			return told, state
		}
	}
	t.Fatalf("%s/changes never ends", typ)
	return nil, ""
}

func (c *follower) now(t *testing.T, typ string) string {
	t.Helper()
	var ids any = []string{}
	if typ == "Identity" || typ == "Prefs" {
		ids = nil
	}
	got, err := c.call(typ+"/get", map[string]any{"ids": ids})
	if err != nil {
		t.Fatal(err)
	}
	return fmt.Sprint(got["state"])
}

// exactFixture is an account with some messages in its inbox, UIDs from 1.
func exactFixture(t *testing.T, n int) (*fixture, *follower, []int64) {
	t.Helper()
	f := newFixture(t)
	f.seedShared(t)
	return f, newFollower(t, f), f.arrive(t, f.inbox, 1, n)
}

// arrive stores n messages that have no relatives.
func (f *fixture) arrive(t *testing.T, to store.Mailbox, uid int64, n int) []int64 {
	t.Helper()
	var msgs []store.NewMessage
	for i := range n {
		msgs = append(msgs, store.NewMessage{
			Message: store.Message{AccountID: f.account.ID, RawSHA256: f.sharedBlob, RawSize: 1, Date: time.Now(),
				MessageID: fmt.Sprintf("%d.%d.%d@example.com", f.account.ID, to.ID, uid+int64(i))},
			State: store.MessageState{AccountID: f.account.ID, MailboxID: to.ID, UID: uid + int64(i), UIDValidity: 1},
		})
	}
	ids, err := f.store.InsertMessages(f.ctx, msgs)
	if err != nil {
		t.Fatal(err)
	}
	return ids
}

func (f *fixture) must(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func seen(ids ...int64) []store.FlagUpdate {
	var up []store.FlagUpdate
	for _, id := range ids {
		up = append(up, store.FlagUpdate{MessageID: id, Flags: store.FlagSeen})
	}
	return up
}

// E-1. What one transaction changes has one number, and pages cut it.
func TestAPageCutsATransaction(t *testing.T) {
	f, c, ids := exactFixture(t, 10)
	for _, most := range []int{1, 3, 4, 10, 11} {
		before := c.now(t, "Email")
		f.must(t, f.store.UpdateFlags(f.ctx, seen(ids...)))
		told, last := c.heard(t, "Email", before, most)
		if len(told["updated"]) != 10 {
			t.Errorf("pages of %d: 10 changed, %d heard", most, len(told["updated"]))
		}
		if last != c.now(t, "Email") {
			t.Errorf("pages of %d: the last page leads to %s, and /get says %s", most, last, c.now(t, "Email"))
		}
	}
}

// E-2. A transaction that began first and ends last.
func TestATransactionThatEndsLate(t *testing.T) {
	f, c, ids := exactFixture(t, 2)
	before := c.now(t, "Email")

	slow, err := f.store.Pool().Begin(f.ctx)
	f.must(t, err)
	defer func() { _ = slow.Rollback(f.ctx) }()
	var began time.Time
	f.must(t, slow.QueryRow(f.ctx, `SELECT now()`).Scan(&began)) // its date, from here on

	f.must(t, f.store.UpdateFlags(f.ctx, seen(ids[1])))
	first, state := c.heard(t, "Email", before, 100)

	_, err = slow.Exec(f.ctx, `UPDATE message_state SET flags = 1, updated_at = now() WHERE message_id = $1`, ids[0])
	f.must(t, err)
	f.must(t, slow.Commit(f.ctx))
	second, _ := c.heard(t, "Email", state, 100)
	if len(first["updated"]) != 1 || len(second["updated"]) != 1 {
		t.Errorf("heard of %v and then of %v, want one and one", first, second)
	}
}

// E-2, from the other side. While a change waits for its commit, nobody is told
// of a later one: the numbers would have a hole that is filled behind the client.
func TestNumbersBecomeVisibleInOrder(t *testing.T) {
	f, c, ids := exactFixture(t, 2)
	before := c.now(t, "Email")

	slow, err := f.store.Pool().Begin(f.ctx)
	f.must(t, err)
	defer func() { _ = slow.Rollback(f.ctx) }()
	_, err = slow.Exec(f.ctx, `UPDATE message_state SET flags = 1 WHERE message_id = $1`, ids[0])
	f.must(t, err)

	done := make(chan error, 1)
	go func() { done <- f.store.UpdateFlags(f.ctx, seen(ids[1])) }()
	select {
	case err := <-done:
		t.Fatalf("a second change did not wait for the first (%v)", err)
	case <-time.After(200 * time.Millisecond):
	}
	if told, _ := c.heard(t, "Email", before, 100); len(told) != 0 {
		t.Errorf("told of %v before any commit", told)
	}
	f.must(t, slow.Commit(f.ctx))
	f.must(t, <-done)
	if told, _ := c.heard(t, "Email", before, 100); len(told["updated"]) != 2 {
		t.Errorf("told of %v, want both", told)
	}
}

// A savepoint that is undone gives its number back, and the next change of the
// same transaction takes one again.
func TestANumberUndoneWithItsSavepoint(t *testing.T) {
	f, c, ids := exactFixture(t, 2)
	before := c.now(t, "Email")
	tx, err := f.store.Pool().Begin(f.ctx)
	f.must(t, err)
	defer func() { _ = tx.Rollback(f.ctx) }()
	sp, err := tx.Begin(f.ctx)
	f.must(t, err)
	_, err = sp.Exec(f.ctx, `UPDATE message_state SET flags = 1 WHERE message_id = $1`, ids[0])
	f.must(t, err)
	f.must(t, sp.Rollback(f.ctx))

	f.must(t, f.store.UpdateFlags(f.ctx, seen(ids[1]))) // the lock went with the savepoint
	_, state := c.heard(t, "Email", before, 100)

	_, err = tx.Exec(f.ctx, `UPDATE message_state SET flags = 1 WHERE message_id = $1`, ids[0])
	f.must(t, err)
	f.must(t, tx.Commit(f.ctx))
	if told, _ := c.heard(t, "Email", state, 100); len(told["updated"]) != 1 {
		t.Errorf("told of %v, want the change after the savepoint", told)
	}
}

// E-4. The folder a message leaves, one that gets another name, and one that is
// deleted.
func TestFoldersAreToldOf(t *testing.T) {
	f, c, ids := exactFixture(t, 1)
	other, err := f.store.UpsertMailbox(f.ctx, store.Mailbox{AccountID: f.account.ID, Name: "Other", Subscribed: true, Selectable: true})
	f.must(t, err)
	inbox, folder := mail.EncodeMailboxID(f.inbox.ID), mail.EncodeMailboxID(other.ID)

	state := c.now(t, "Mailbox")
	f.must(t, f.store.MoveMessages(f.ctx, ids, other.ID, 1, []int64{1}))
	told, state := c.heard(t, "Mailbox", state, 1)
	if !slices.Contains(told["updated"], inbox) || !slices.Contains(told["updated"], folder) {
		t.Errorf("a move told of %v, want both folders", told)
	}

	_, err = f.store.RenameMailbox(f.ctx, f.account.ID, other.ID, "Another")
	f.must(t, err)
	if c.now(t, "Mailbox") == state {
		t.Error("the state did not move with a new name, so nobody would ask")
	}
	told, state = c.heard(t, "Mailbox", state, 10)
	if !slices.Equal(told["updated"], []string{folder}) {
		t.Errorf("a new name told of %v", told)
	}

	// The LIST of every connection writes the same again.
	_, err = f.store.UpsertMailbox(f.ctx, store.Mailbox{AccountID: f.account.ID, Name: "Another", Subscribed: true, Selectable: true})
	f.must(t, err)
	if c.now(t, "Mailbox") != state {
		t.Error("the state moved with nothing new")
	}

	emails := c.now(t, "Email")
	f.must(t, f.store.DeleteMailbox(f.ctx, other.ID))
	if told, _ = c.heard(t, "Mailbox", state, 10); !slices.Equal(told["destroyed"], []string{folder}) {
		t.Errorf("a folder deleted told of %v", told)
	}
	// E-5: and its messages, although nobody marked them first.
	if told, _ = c.heard(t, "Email", emails, 10); !slices.Equal(told["destroyed"], []string{mail.EncodeEmailID(ids[0])}) {
		t.Errorf("a folder deleted told of the messages %v", told)
	}
}

// E-6 and E-7. A message gets its conversation after it is stored, and a
// conversation loses one that is deleted.
func TestConversationsAreToldOf(t *testing.T) {
	f, c, ids := exactFixture(t, 1)
	root := fmt.Sprintf("%d.%d.%d@example.com", f.account.ID, f.inbox.ID, 1)
	_, err := f.store.AssignThreads(f.ctx, f.account.ID, ids, []store.ThreadCandidate{{MessageID: root}})
	f.must(t, err)
	thread := mail.EncodeThreadID(ids[0])

	reply := f.arrive(t, f.inbox, 2, 1)
	_, state := c.heard(t, "Email", c.now(t, "Email"), 10) // it is known, and alone
	threads := c.now(t, "Thread")
	_, err = f.store.AssignThreads(f.ctx, f.account.ID, reply, []store.ThreadCandidate{{MessageID: "reply@example.com", References: []string{root}}})
	f.must(t, err)
	if told, _ := c.heard(t, "Email", state, 10); !slices.Equal(told["updated"], []string{mail.EncodeEmailID(reply[0])}) {
		t.Errorf("another threadId told of %v", told)
	}
	told, threads := c.heard(t, "Thread", threads, 1)
	if !slices.Contains(told["updated"], thread) || !slices.Contains(told["destroyed"], mail.EncodeThreadID(reply[0])) {
		t.Errorf("a reply told of the threads %v", told)
	}

	f.must(t, f.store.MarkDeleted(f.ctx, f.inbox.ID, 1, []int64{2}))
	if told, threads = c.heard(t, "Thread", threads, 10); !slices.Equal(told["updated"], []string{thread}) {
		t.Errorf("one message less told of the threads %v", told)
	}
	f.must(t, f.store.UpdateFlags(f.ctx, seen(ids[0])))
	if told, threads = c.heard(t, "Thread", threads, 10); len(told) != 0 {
		t.Errorf("reading a message told of the threads %v: they are the same", told)
	}
	f.must(t, f.store.MarkDeleted(f.ctx, f.inbox.ID, 1, []int64{1}))
	if told, _ = c.heard(t, "Thread", threads, 10); !slices.Equal(told["destroyed"], []string{thread}) {
		t.Errorf("the last message gone told of the threads %v", told)
	}
}

// A submission says the conversation of its email, which changes without it.
func TestASubmissionIsToldOfWithItsEmail(t *testing.T) {
	f, c, ids := exactFixture(t, 2)
	_, err := f.store.EnqueueSendIntent(f.ctx, f.account.ID, ids[1], "x@example.com", nil, time.Now().Add(time.Hour))
	f.must(t, err)
	state := c.now(t, "EmailSubmission")
	root := fmt.Sprintf("%d.%d.%d@example.com", f.account.ID, f.inbox.ID, 1)
	_, err = f.store.AssignThreads(f.ctx, f.account.ID, ids[1:], []store.ThreadCandidate{{MessageID: "y@example.com", References: []string{root}}})
	f.must(t, err)
	told, state := c.heard(t, "EmailSubmission", state, 10)
	if len(told["updated"]) != 1 {
		t.Errorf("another threadId told of the submissions %v", told)
	}
	f.must(t, f.store.MarkDeleted(f.ctx, f.inbox.ID, 1, []int64{2}))
	if told, _ = c.heard(t, "EmailSubmission", state, 10); len(told["updated"]) != 1 {
		t.Errorf("its email gone told of the submissions %v", told)
	}
}

// What the sync engine writes for itself is not a change.
func TestBookkeepingIsNotAChange(t *testing.T) {
	f, c, _ := exactFixture(t, 3)
	before := map[string]string{}
	for _, typ := range followedTypes {
		before[typ] = c.now(t, typ)
	}
	f.must(t, f.store.SetMailboxSyncState(f.ctx, f.inbox.ID, 1, 4, 99))
	f.must(t, f.store.DetachMailbox(f.ctx, f.inbox.ID))
	for _, typ := range followedTypes {
		if now := c.now(t, typ); now != before[typ] {
			t.Errorf("%s went from %s to %s", typ, before[typ], now)
		}
	}
}

// A-3. The states of another epoch, and those of the versions before.
func TestAnotherEpochIsRefused(t *testing.T) {
	_, c, _ := exactFixture(t, 1)
	for _, typ := range followedTypes {
		now := c.now(t, typ)
		if _, err := c.call(typ+"/changes", map[string]any{"sinceState": now}); err != nil {
			t.Errorf("%s: the state of now: %v", typ, err)
		}
		for _, state := range []string{"0-0", "1766600000000000000-26869", "0123456789ab" + now[12:], "x" + now, now + "99999"} {
			if _, err := c.call(typ+"/changes", map[string]any{"sinceState": state}); err == nil || !strings.Contains(err.Error(), "cannotCalculateChanges") {
				t.Errorf("%s: the state %s: %v, want cannotCalculateChanges", typ, state, err)
			}
		}
	}
}
