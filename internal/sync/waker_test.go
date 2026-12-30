package sync

import (
	"context"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/store"
)

// A mail that comes back is reported once, by the id it has in the folder it
// came back to (docs/specs/L2-push.md §7.3).
func TestWakerReportsWhatReturned(t *testing.T) {
	env := newAppendEnv(t)
	ctx := context.Background()
	boxes := map[string]store.Mailbox{}
	for name, role := range map[string]store.MailboxRole{"INBOX": store.RoleInbox, SnoozeMailboxName: ""} {
		env.srv.addMailbox(name, imap.RoleNone, 3333)
		mb, err := env.store.UpsertMailbox(ctx, store.Mailbox{AccountID: env.account.ID, Name: name, Role: role, Selectable: true})
		if err != nil {
			t.Fatal(err)
		}
		boxes[name] = mb
	}
	asleep, err := env.exec.ApplyAppend(ctx, env.account.ID, boxes[SnoozeMailboxName].ID, draftBytes("asleep@example.test"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := env.store.PutSnooze(ctx, store.Snooze{AccountID: env.account.ID, MessageRFCID: "asleep@example.test",
		OriginMailbox: "INBOX", WakeAt: time.Now().Add(-time.Minute)}); err != nil {
		t.Fatal(err)
	}

	type returned struct{ account, message int64 }
	var told []returned
	w, err := NewWaker(env.store, env.exec, WakerOptions{Logger: env.logger,
		Returned: func(_ context.Context, accountID, messageID int64) {
			told = append(told, returned{accountID, messageID})
		}})
	if err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if err := w.RunOnce(ctx); err != nil {
			t.Fatal(err)
		}
	}
	id, err := env.store.MessageIDInMailbox(ctx, boxes["INBOX"].ID, "asleep@example.test")
	if err != nil {
		t.Fatal(err)
	}
	if len(told) != 1 || told[0] != (returned{env.account.ID, id}) || id == asleep.MessageID {
		t.Errorf("told %v, want once, about %d", told, id)
	}
}

// Snoozing what is snoozed gives it another hour, and does not forget the folder it
// came from. It is also what a phone asks when it lost the answer to the first.
func TestSnoozeAgainKeepsTheOrigin(t *testing.T) {
	env := newAppendEnv(t)
	ctx := context.Background()
	boxes := map[string]store.Mailbox{}
	for name, role := range map[string]store.MailboxRole{"INBOX": store.RoleInbox, "Works": "", SnoozeMailboxName: ""} {
		env.srv.addMailbox(name, imap.RoleNone, 3333)
		mb, err := env.store.UpsertMailbox(ctx, store.Mailbox{AccountID: env.account.ID, Name: name, Role: role, Selectable: true})
		if err != nil {
			t.Fatal(err)
		}
		boxes[name] = mb
	}
	made, err := env.exec.ApplyAppend(ctx, env.account.ID, boxes["Works"].ID, draftBytes("again@example.test"), nil)
	if err != nil {
		t.Fatal(err)
	}
	var last time.Time
	for _, after := range []time.Duration{time.Hour, time.Hour, 48 * time.Hour} {
		last = time.Now().Add(after).UTC().Truncate(time.Second)
		res, err := env.exec.ApplySnooze(ctx, env.account.ID, made.MessageID, last)
		if err != nil {
			t.Fatal(err)
		}
		if res.OriginMailbox != "Works" || !res.WakeAt.Equal(last) || res.MailboxID != boxes[SnoozeMailboxName].ID {
			t.Errorf("after %v: %+v", after, res)
		}
	}
	pending, err := env.store.PendingSnoozes(ctx, env.account.ID, 10)
	if err != nil || len(pending) != 1 || pending[0].OriginMailbox != "Works" || !pending[0].WakeAt.Equal(last) {
		t.Fatalf("pending = %+v, %v", pending, err)
	}
	// One that somebody dropped there with another client wakes in the inbox.
	dropped, err := env.exec.ApplyAppend(ctx, env.account.ID, boxes[SnoozeMailboxName].ID, draftBytes("dropped@example.test"), nil)
	if err != nil {
		t.Fatal(err)
	}
	if res, err := env.exec.ApplySnooze(ctx, env.account.ID, dropped.MessageID, last); err != nil || res.OriginMailbox != "" {
		t.Errorf("dropped: %+v, %v", res, err)
	}
}
