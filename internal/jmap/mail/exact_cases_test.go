package mail_test

import (
	"context"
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

// A message that leaves a folder is taken for deleted until it is seen in another.
// A client that was told of the first has to be told that it is there.
func TestAMessageThatWasOnlyMovedIsNewAgain(t *testing.T) {
	f, c, ids := exactFixture(t, 1)
	wire := []string{mail.EncodeEmailID(ids[0])}
	state := c.now(t, "Email")
	f.must(t, f.store.MarkDeleted(f.ctx, f.inbox.ID, 1, []int64{1}))
	told, after := c.heard(t, "Email", state, 10)
	if !slices.Equal(told["destroyed"], wire) {
		t.Fatalf("an expunge told of %v", told)
	}
	other, err := f.store.UpsertMailbox(f.ctx, store.Mailbox{AccountID: f.account.ID, Name: "Other", Subscribed: true, Selectable: true})
	f.must(t, err)
	f.must(t, f.store.MoveMessages(f.ctx, ids, other.ID, 1, []int64{1}))
	if told, _ = c.heard(t, "Email", after, 10); !slices.Equal(told["created"], wire) {
		t.Errorf("found again, it told of %v", told)
	}
}

// The watcher may store a message where it was moved to before the move is
// written: then there are two of it, and the one that clients know stays.
func TestAMoveThatTheWatcherSawFirst(t *testing.T) {
	f, c, ids := exactFixture(t, 1)
	other, err := f.store.UpsertMailbox(f.ctx, store.Mailbox{AccountID: f.account.ID, Name: "Other", Subscribed: true, Selectable: true})
	f.must(t, err)
	_, err = f.store.EnqueueSendIntent(f.ctx, f.account.ID, ids[0], "x@example.com", nil, time.Now().Add(time.Hour))
	f.must(t, err)
	kept := mail.EncodeEmailID(ids[0])

	before, threads := c.now(t, "Email"), c.now(t, "Thread")
	f.must(t, f.store.MarkDeleted(f.ctx, f.inbox.ID, 1, []int64{1}))
	twin := f.arrive(t, other, 7, 1)
	f.must(t, f.store.UpdateFlags(f.ctx, seen(twin...)))
	between := c.now(t, "Email")
	f.must(t, f.store.MoveMessages(f.ctx, ids, other.ID, 1, []int64{7}))

	st, err := f.store.GetMessageState(f.ctx, ids[0])
	f.must(t, err)
	if st.DeletedAt != nil || st.UID != 7 || !st.Flags.Has(store.FlagSeen) {
		t.Errorf("the message is %+v, want it alive with the flags the server has there", st)
	}
	gone := mail.EncodeEmailID(twin[0])
	if told, _ := c.heard(t, "Email", between, 1); !slices.Equal(told["destroyed"], []string{gone}) || !slices.Equal(told["created"], []string{kept}) {
		t.Errorf("who saw both is told of %v", told)
	}
	if told, _ := c.heard(t, "Email", before, 10); !slices.Equal(told["created"], []string{kept}) || slices.Contains(told["created"], gone) || slices.Contains(told["updated"], gone) {
		t.Errorf("who saw neither is told of %v", told)
	}
	if told, _ := c.heard(t, "Thread", threads, 10); slices.Contains(told["destroyed"], mail.EncodeThreadID(ids[0])) {
		t.Errorf("its conversation is told as gone: %v", told)
	}
	var sent int
	f.must(t, f.store.Pool().QueryRow(f.ctx, `SELECT count(*) FROM intents WHERE email_id = $1`, ids[0]).Scan(&sent))
	if sent != 1 {
		t.Errorf("it has %d submissions, want 1", sent)
	}
	// Said twice, it is the same.
	after := c.now(t, "Email")
	f.must(t, f.store.MoveMessages(f.ctx, ids, other.ID, 1, []int64{7}))
	if told, _ := c.heard(t, "Email", after, 10); len(told["destroyed"]) != 0 {
		t.Errorf("a move written twice destroyed %v", told["destroyed"])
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

// Readers after which something changes, once: the moment between the two reads
// of a /get.
type (
	thenEmails struct {
		mail.EmailReader
		then func()
	}
	thenMailboxes struct {
		mail.MailboxReader
		then func()
	}
	thenThreads struct {
		mail.ThreadReader
		then func()
	}
	thenSubmissions struct {
		mail.SubmissionStore
		then func()
	}
	thenIdentities struct {
		mail.IdentityStore
		then func()
	}
	thenPrefs struct {
		mail.PrefsStore
		then func()
	}
)

func (r thenEmails) EmailsByID(ctx context.Context, account int64, ids []int64) ([]mail.EmailRow, error) {
	defer r.then()
	return r.EmailReader.EmailsByID(ctx, account, ids)
}

func (r thenMailboxes) MailboxesByID(ctx context.Context, account int64, ids []int64) ([]mail.MailboxRow, error) {
	defer r.then()
	return r.MailboxReader.MailboxesByID(ctx, account, ids)
}

func (r thenThreads) ThreadsByID(ctx context.Context, account int64, ids []string) ([]mail.ThreadRow, error) {
	defer r.then()
	return r.ThreadReader.ThreadsByID(ctx, account, ids)
}

func (r thenSubmissions) SubmissionsByID(ctx context.Context, account int64, ids []int64) ([]mail.SubmissionRow, error) {
	defer r.then()
	return r.SubmissionStore.SubmissionsByID(ctx, account, ids)
}

func (r thenIdentities) ListIdentities(ctx context.Context, account int64) ([]mail.IdentityRow, error) {
	defer r.then()
	return r.IdentityStore.ListIdentities(ctx, account)
}

func (r thenPrefs) GetPrefs(ctx context.Context, account int64) (mail.PrefsRecord, error) {
	defer r.then()
	return r.PrefsStore.GetPrefs(ctx, account)
}

// The state of a /get is never newer than its objects: whoever follows it hears of
// what the answer did not have yet.
func TestTheStateComesBeforeTheObjects(t *testing.T) {
	f, c, ids := exactFixture(t, 2)
	sent, err := f.store.EnqueueSendIntent(f.ctx, f.account.ID, ids[1], "x@example.com", nil, time.Now().Add(time.Hour))
	f.must(t, err)
	identity, err := f.store.EnsureDefaultIdentity(f.ctx, f.account.ID)
	f.must(t, err)

	wired := *f.deps
	name := "another"
	asks := map[string]struct {
		id     string
		hook   func(then func())
		change func() error
	}{
		"Email": {mail.EncodeEmailID(ids[0]), func(then func()) { f.deps.Emails = thenEmails{wired.Emails, then} },
			func() error { return f.store.UpdateFlags(f.ctx, seen(ids[0])) }},
		"Mailbox": {mail.EncodeMailboxID(f.inbox.ID), func(then func()) { f.deps.Mailboxes = thenMailboxes{wired.Mailboxes, then} },
			func() error { return f.store.UpdateFlags(f.ctx, seen(ids[1])) }},
		"Thread": {mail.EncodeThreadID(ids[1]), func(then func()) { f.deps.Threads = thenThreads{wired.Threads, then} },
			func() error { return f.store.MarkDeleted(f.ctx, f.inbox.ID, 1, []int64{2}) }},
		"EmailSubmission": {mail.EncodeSubmissionID(sent.ID), func(then func()) { f.deps.Submissions = thenSubmissions{wired.Submissions, then} },
			func() error { _, err := f.store.CancelSendIntent(f.ctx, f.account.ID, sent.ID); return err }},
		"Identity": {"primary", func(then func()) { f.deps.Identities = thenIdentities{wired.Identities, then} },
			func() error {
				_, err := f.store.UpdateIdentity(f.ctx, f.account.ID, identity.ID, store.IdentityUpdate{Name: &name})
				return err
			}},
		"Prefs": {"singleton", func(then func()) { f.deps.Prefs = thenPrefs{wired.Prefs, then} },
			func() error { _, err := f.store.PutPrefs(f.ctx, f.account.ID, store.DefaultPrefs()); return err }},
	}
	for _, typ := range followedTypes {
		ask := asks[typ]
		// The last read that counts is the one whose objects are answered.
		changed := false
		ask.hook(func() { changed = true; f.must(t, ask.change()) })
		got, err := c.call(typ+"/get", map[string]any{"ids": []string{ask.id}})
		f.must(t, err)
		*f.deps = wired
		if !changed {
			t.Fatalf("%s: nothing changed in the middle", typ)
		}
		told, _ := c.heard(t, typ, fmt.Sprint(got["state"]), 10)
		if all := slices.Concat(told["created"], told["updated"], told["destroyed"]); !slices.Contains(all, ask.id) {
			t.Errorf("%s changed after it was read, and its state tells of %v", typ, told)
		}
	}
}

// A renewal leaves the mail as it is: the same ids, and the same blobId, which is
// of the bytes and nothing else. What goes is every state.
func TestARenewalLeavesTheMailAndNoState(t *testing.T) {
	f, c, ids := exactFixture(t, 2) // the same bytes twice
	wire := []string{mail.EncodeEmailID(ids[0]), mail.EncodeEmailID(ids[1])}
	blobs := func() []string {
		t.Helper()
		got, err := c.call("Email/get", map[string]any{"ids": wire, "properties": []string{"blobId"}})
		f.must(t, err)
		var out []string
		for i := range array(t, got, "list") {
			out = append(out, fmt.Sprint(firstObject(t, got, i)["blobId"]))
		}
		return out
	}
	want := fmt.Sprintf("%x", f.sharedBlob)
	if got := blobs(); !slices.Equal(got, []string{want, want}) {
		t.Fatalf("blobIds are %v, want the digest of the bytes twice, %s", got, want)
	}
	states := map[string]string{}
	for _, typ := range followedTypes {
		states[typ] = c.now(t, typ)
	}

	was, err := f.store.EpochID(f.ctx)
	f.must(t, err)
	_, err = f.store.RenewEpoch(f.ctx, store.Renewal{Was: was})
	f.must(t, err)

	if got := blobs(); !slices.Equal(got, []string{want, want}) {
		t.Errorf("after a renewal the blobIds are %v", got)
	}
	for typ, state := range states {
		if _, err := c.call(typ+"/changes", map[string]any{"sinceState": state}); err == nil || !strings.Contains(err.Error(), "cannotCalculateChanges") {
			t.Errorf("%s: a state of before the renewal: %v, want cannotCalculateChanges", typ, err)
		}
		if _, err := c.call(typ+"/changes", map[string]any{"sinceState": c.now(t, typ)}); err != nil {
			t.Errorf("%s: a state of after it: %v", typ, err)
		}
	}
}
