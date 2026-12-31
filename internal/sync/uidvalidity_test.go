package sync

import (
	"context"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/store"
)

// A folder whose UIDVALIDITY changes while muud is running: the mailbox was
// restored from a copy, or migrated, or a client deleted and made it again.
//
// What broke it was not the rebuild but where it ran. The watcher has one
// connection for its passes; the pass that noticed the change held it, and the
// rebuild waited for another one. For ever: the folder stayed empty, and nothing
// else of the account moved either, until muud was restarted. So these tests go
// through the watcher, with the connections it has in production.

// renumber gives a folder a new UIDVALIDITY and numbers its mail again, as a
// restore does: same bytes, other UIDs. The caller may change the messages.
func (s *fakeServer) renumber(mailbox string, uidValidity uint32, change func([]fakeMessage) []fakeMessage) {
	s.mu.Lock()
	mb := s.mailbox(mailbox)
	mb.uidValidity = uidValidity
	msgs := slices.Clone(mb.messages)
	if change != nil {
		msgs = change(msgs)
	}
	mb.vanished, mb.highestModSeq = nil, 1
	for i := range msgs {
		msgs[i].uid, msgs[i].modSeq = imap.UID(i+1), mb.nextModSeq()
	}
	mb.messages = msgs
	status := mb.statusFor()
	s.mu.Unlock()
	s.notify(mailbox, status)
}

// shown is what a person sees in a folder: subject and message id, by subject.
func (e *syncedEnv) shown(t *testing.T, mailbox string) map[string]int64 {
	t.Helper()
	rows, err := e.store.Pool().Query(context.Background(), `
		SELECT m.subject, m.id FROM message_state ms JOIN messages m ON m.id = ms.message_id
		  JOIN mailboxes mb ON mb.id = ms.mailbox_id
		 WHERE ms.account_id = $1 AND mb.name = $2 AND ms.deleted_at IS NULL`, e.account.ID, mailbox)
	if err != nil {
		t.Fatal(err)
	}
	out := map[string]int64{}
	var subject string
	var id int64
	if _, err := pgx.ForEachRow(rows, []any{&subject, &id}, func() error {
		if _, twice := out[subject]; twice {
			return fmt.Errorf("%q is shown twice", subject)
		}
		out[subject] = id
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	return out
}

// current reports whether the store holds exactly what the server does, by the
// server's numbers.
func (e *syncedEnv) current(t *testing.T, mailbox string) bool {
	t.Helper()
	e.srv.mu.Lock()
	mb := e.srv.mailbox(mailbox)
	want := make([]int64, 0, len(mb.messages))
	for _, m := range mb.messages {
		want = append(want, int64(m.uid))
	}
	validity := int64(mb.uidValidity)
	e.srv.mu.Unlock()
	row, err := e.store.GetMailboxByName(context.Background(), e.account.ID, mailbox)
	if err != nil {
		t.Fatal(err)
	}
	return row.UIDValidityOrZero() == validity && row.BackfillState == store.BackfillComplete && slices.Equal(e.liveUIDs(t, mailbox), want)
}

func (e *syncedEnv) waitCurrent(t *testing.T, mailbox, what string) {
	t.Helper()
	waitFor(t, 10*time.Second, func() bool { return e.current(t, mailbox) }, what)
}

func TestAFolderRenumberedWhileWatchingRefillsItself(t *testing.T) {
	env := newSyncedEnv(t, 120)
	seedMailbox(env.srv.addMailbox("Projects", imap.RoleNone, 200), 5, referenceNow, "Project")
	env.opts.Broker = NewBroker()
	startWatcher(t, env, nil)
	before := env.shown(t, "INBOX")
	open, closeTab := env.opts.Broker.StateEvents(env.account.ID)
	defer closeTab()

	env.srv.renumber("INBOX", 999, nil)
	env.waitCurrent(t, "INBOX", "the folder was not refilled")
	select {
	case <-open:
	case <-time.After(5 * time.Second):
		t.Error("an open browser was not told")
	}
	if after := env.shown(t, "INBOX"); len(after) != 120 || fmt.Sprint(after) != fmt.Sprint(before) {
		t.Errorf("%d mails with other ids than before", len(after))
	}

	// The rest of the account goes on, and so does this folder.
	env.srv.deliver("Projects", buildMessage(900_001, "Elsewhere", referenceNow, "Hello."), nil, referenceNow)
	env.waitCurrent(t, "Projects", "the other folders stopped")
	env.srv.deliver("INBOX", buildMessage(900_002, "Afterwards", referenceNow, "Hello."), nil, referenceNow)
	env.waitCurrent(t, "INBOX", "new mail does not reach the folder any more")
}

// What hangs from a message survives, because the message does: same id, same
// conversation. Nobody is told about mail that was there before. And clients
// hear only of what changed for them.
func TestRenumberingKeepsWhatHangsFromAMail(t *testing.T) {
	e := newArrivalsEnv(t, 60)
	env := &syncedEnv{testEnv: e.testEnv, srv: e.srv, syncer: e.syncer, opts: e.opts}
	ctx := context.Background()
	e.srv.setFlags("INBOX", 7, []string{"flagged"}, []string{"$MuuL3"})
	env.pass(t, "INBOX")
	e.age(t, time.Hour)
	before := env.shown(t, "INBOX")
	muted, err := env.store.GetMessage(ctx, before["Old 10"])
	if err != nil {
		t.Fatal(err)
	}
	row, err := env.store.EnsureThreadRowFor(ctx, env.account.ID, muted.ThreadID)
	if err != nil {
		t.Fatal(err)
	}
	if err := env.store.SetMute(ctx, env.account.ID, row.ID, true); err != nil {
		t.Fatal(err)
	}
	if _, err := env.store.PutSnooze(ctx, store.Snooze{AccountID: env.account.ID, MessageRFCID: "msg-11@fake.test", WakeAt: time.Now().Add(time.Hour)}); err != nil {
		t.Fatal(err)
	}
	var start time.Time
	if err := env.store.Pool().QueryRow(ctx, `SELECT clock_timestamp()`).Scan(&start); err != nil {
		t.Fatal(err)
	}

	e.srv.setSilentNotify(true)
	e.srv.renumber("INBOX", 999, func(msgs []fakeMessage) []fakeMessage {
		msgs = slices.Delete(msgs, 0, 5)      // five were not in the copy
		msgs[10].flags = []string{"answered"} // one is as it was before
		msgs[20].raw = append([]byte("X-Restored: yes\r\n"), msgs[20].raw...)
		return slices.Insert(msgs, 31, msgs[30]) // and one is there twice
	})
	if res := env.pass(t, "INBOX"); !res.Resynced {
		t.Fatal("no resync")
	}

	var live, changed, twice int
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT count(*) FILTER (WHERE deleted_at IS NULL), count(*) FILTER (WHERE updated_at > $2),
		       count(*) FILTER (WHERE deleted_at IS NOT NULL)
		  FROM message_state WHERE account_id = $1 AND mailbox_id = (SELECT id FROM mailboxes WHERE account_id = $1 AND name = 'INBOX')`,
		env.account.ID, start).Scan(&live, &changed, &twice); err != nil {
		t.Fatal(err)
	}
	// Six gone (the five, and the old bytes of the changed one), its new bytes,
	// the second copy, and the one with other flags.
	if live != 56 || twice != 6 || changed != 9 {
		t.Errorf("%d live, %d deleted, %d changed; want 56, 6, 9", live, twice, changed)
	}
	kept := 0
	for subject, id := range before {
		st, err := env.store.GetMessageState(ctx, id)
		if err != nil {
			t.Fatalf("%s: %v", subject, err)
		}
		if st.DeletedAt == nil {
			kept++
		}
	}
	if kept != 54 {
		t.Errorf("%d mails kept their id, want 54", kept)
	}
	var labeled int
	if err := env.store.Pool().QueryRow(ctx, `
		SELECT count(*) FROM message_state WHERE message_id = $1 AND keywords = '{$muul3}' AND deleted_at IS NULL`, before["Old 6"]).Scan(&labeled); err != nil || labeled != 1 {
		t.Errorf("the label was lost (%v)", err)
	}
	if again, err := env.store.GetMessage(ctx, before["Old 10"]); err != nil || again.ThreadID != muted.ThreadID {
		t.Errorf("the muted conversation is another: %v", err)
	}
	if on, err := env.store.IsThreadMuted(ctx, env.account.ID, muted.ThreadID); err != nil || !on {
		t.Errorf("not muted any more (%v)", err)
	}
	if snoozes, err := env.store.PendingSnoozes(ctx, env.account.ID, 10); err != nil || len(snoozes) != 1 {
		t.Errorf("%d snoozes, %v", len(snoozes), err)
	}
	expectCandidates(t, "a restored folder", e.candidates(t))
	if flags, _ := env.flagsOf(t, "INBOX", 11); flags != store.FlagAnswered {
		t.Errorf("flags = %v, want those of the copy", flags)
	}

	// Two copies of the same bytes are two mails, also the next time.
	e.srv.renumber("INBOX", 998, nil)
	env.pass(t, "INBOX")
	if n := len(env.liveUIDs(t, "INBOX")); n != 56 {
		t.Errorf("%d mails, want 56", n)
	}

	// The folder is made again empty, and the copy arrives afterwards, as mail.
	e.srv.renumber("INBOX", 1000, func([]fakeMessage) []fakeMessage { return nil })
	env.pass(t, "INBOX")
	if n := len(env.shown(t, "INBOX")); n != 0 {
		t.Errorf("%d mails in a folder that is empty", n)
	}
	for i := range 3 {
		e.srv.deliver("INBOX", buildMessage(i+40, fmt.Sprintf("Old %d", i+40), referenceNow.Add(-time.Duration(60-1-i-40)*time.Hour),
			fmt.Sprintf("Body of message %d in INBOX.", i+40)), nil, referenceNow)
	}
	e.srv.deliver("INBOX", buildMessage(900_003, "Really new", referenceNow, "Hello."), nil, referenceNow)
	env.pass(t, "INBOX")
	if n := len(env.shown(t, "INBOX")); n != 4 {
		t.Errorf("%d mails, want 4", n)
	}
	expectCandidates(t, "mail put back one by one", e.candidates(t), "Really new ready")
}

// The connection drops in the middle. The folder is never empty meanwhile, what
// arrives in between is not skipped, and it finishes without a restart.
func TestARebuildThatIsInterruptedGoesOn(t *testing.T) {
	for _, restart := range []bool{false, true} {
		t.Run(fmt.Sprint("restart=", restart), func(t *testing.T) {
			env := newSyncedEnv(t, 170)
			before := env.shown(t, "INBOX")
			env.srv.mu.Lock()
			env.srv.failAfterFetches = env.srv.fetchCount + 70
			env.srv.mu.Unlock()
			var h *watcherHarness
			if !restart {
				h = startWatcher(t, env, func(o *WatcherOptions) { o.BackoffMin, o.BackoffMax = 300*time.Millisecond, 300*time.Millisecond })
			}
			env.srv.renumber("INBOX", 999, nil)
			if restart {
				if _, err := env.syncer.Run(context.Background(), env.account); err == nil {
					t.Fatal("not interrupted")
				}
			} else {
				h.waitFor(t, ObsDisconnected, 1, "not interrupted")
			}
			if env.current(t, "INBOX") {
				t.Fatal("it had finished already, so this proves nothing")
			}
			if n := len(env.shown(t, "INBOX")); n != 170 {
				t.Errorf("%d mails are shown in the middle, want all 170", n)
			}
			env.srv.deliver("INBOX", buildMessage(900_004, "In between", referenceNow, "Hello."), nil, referenceNow)
			for _, uid := range []imap.UID{5, 165} { // whichever end the walk began at
				env.srv.setFlags("INBOX", uid, []string{"flagged"}, nil)
			}
			env.srv.mu.Lock()
			env.srv.failAfterFetches = 0
			env.srv.mu.Unlock()
			if restart {
				if _, err := env.syncer.Run(context.Background(), env.account); err != nil {
					t.Fatal(err)
				}
				startWatcher(t, env, nil)
			}
			env.waitCurrent(t, "INBOX", "it did not go on")
			after := env.shown(t, "INBOX")
			delete(after, "In between")
			if fmt.Sprint(after) != fmt.Sprint(before) {
				t.Error("the mails are not the same ones")
			}
			for _, uid := range []int64{5, 165} {
				waitFor(t, 5*time.Second, func() bool { f, _ := env.flagsOf(t, "INBOX", uid); return f == store.FlagFlagged },
					"flags changed in between are lost")
			}
		})
	}
}

// Several changes in a row, some of them before the last rebuild is over, and one
// that brings an old number back.
func TestSeveralRenumberingsInARow(t *testing.T) {
	env := newSyncedEnv(t, 121)
	env.srv.expunge("INBOX", 3) // a deleted one has a number too
	env.pass(t, "INBOX")
	before := env.shown(t, "INBOX")
	pass := func(fetches int) error {
		env.srv.mu.Lock()
		env.srv.failAfterFetches = 0
		if fetches > 0 {
			env.srv.failAfterFetches = env.srv.fetchCount + fetches
		}
		env.srv.mu.Unlock()
		row, err := env.store.GetMailboxByName(context.Background(), env.account.ID, "INBOX")
		if err != nil {
			t.Fatal(err)
		}
		return env.syncer.conns.withConn(context.Background(), func(c imap.Client) error {
			_, err := env.syncer.incrementalMailbox(context.Background(), c, env.account,
				syncMailbox{row: row, info: imap.MailboxInfo{Name: "INBOX"}}, env.logger)
			return err
		})
	}
	reverse := func(msgs []fakeMessage) []fakeMessage { slices.Reverse(msgs); return msgs }
	for i, validity := range []uint32{999, 100, 999, 100} {
		env.srv.renumber("INBOX", validity, reverse)
		if err := pass(60); err == nil {
			t.Fatalf("%d: not interrupted", i)
		}
	}
	// 100 was the first one of all, and its checkpoint said that it was complete.
	env.srv.renumber("INBOX", 100, nil)
	env.srv.mu.Lock()
	env.srv.failAfterFetches = 0
	env.srv.mu.Unlock()
	startWatcher(t, env, nil)
	env.waitCurrent(t, "INBOX", "it never settled")
	if after := env.shown(t, "INBOX"); fmt.Sprint(after) != fmt.Sprint(before) {
		t.Error("the mails are not the same ones")
	}
	// Each one under its own number.
	for uid, subject := range map[int64]string{1: "Inbox 0", 3: "Inbox 3", 120: "Inbox 120"} {
		row, _ := env.store.GetMailboxByName(context.Background(), env.account.ID, "INBOX")
		if st, err := env.store.GetMessageStateByUID(context.Background(), row.ID, 100, uid); err != nil || st.MessageID != before[subject] {
			t.Errorf("uid %d is not %q (%v)", uid, subject, err)
		}
	}
}

// A crash between detaching and the first window: the old checkpoint, which says
// "complete" for a number that has come back, must not be believed.
func TestAnOldCheckpointIsNotBelieved(t *testing.T) {
	env := newSyncedEnv(t, 30)
	row, err := env.store.GetMailboxByName(context.Background(), env.account.ID, "INBOX")
	if err != nil {
		t.Fatal(err)
	}
	if err := env.store.DetachMailbox(context.Background(), row.ID); err != nil {
		t.Fatal(err)
	}
	startWatcher(t, env, nil)
	env.waitCurrent(t, "INBOX", "the folder keeps its mail without a number")
}

// The write connection remembers the folder as it was. The first write after a
// renumbering must not fail, nor every one after it.
func TestWritesGoOnAfterARenumbering(t *testing.T) {
	env := newWriteEnv(t, 5)
	ctx := context.Background()
	id := env.stateByUID(t, "INBOX", 3).MessageID
	seen := FlagChange{Add: []string{"seen"}}
	if _, err := env.exec.ApplyFlagChange(ctx, env.account.ID, id, seen); err != nil {
		t.Fatal(err)
	}
	env.srv.renumber("INBOX", 999, func(msgs []fakeMessage) []fakeMessage { return slices.Delete(msgs, 0, 1) })
	if _, err := env.exec.ApplyFlagChange(ctx, env.account.ID, id, FlagChange{Add: []string{"flagged"}}); err != nil {
		t.Logf("before the pass: %v", err) // the row still has the old number
	}
	env.pass(t, "INBOX")
	res, err := env.exec.ApplyFlagChange(ctx, env.account.ID, id, FlagChange{Add: []string{"flagged"}})
	if err != nil || res.UID != 2 {
		t.Fatalf("uid %d, %v", res.UID, err)
	}
	if m := env.serverMessage("INBOX", 2); m == nil || !slices.Contains(m.flags, "flagged") {
		t.Error("the flag is not on the server's message")
	}
}

// The same against a real Dovecot, with the watcher's own connections: the
// folder is deleted and made again by another client, with the same mail.
func TestIntegrationAFolderMadeAgainRefillsItself(t *testing.T) {
	e := newE6Env(t, 30)
	env := &syncedEnv{testEnv: e.testEnv, syncer: e.syncer, opts: e.opts}
	startE6Watcher(t, e, 0)
	ctx := context.Background()
	if err := e.mutator.DeleteMailbox(ctx, e.folder); err != nil {
		t.Fatal(err)
	}
	if err := e.mutator.CreateMailbox(ctx, e.folder); err != nil {
		t.Fatal(err)
	}
	for i := range 30 {
		if _, err := e.mutator.Append(ctx, e.folder, realMessage(i, fmt.Sprintf("Seed %d", i)), nil, time.Now()); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := e.mutator.Append(ctx, e.folder, realMessage(99, "After"), nil, time.Now()); err != nil {
		t.Fatal(err)
	}
	start := time.Now()
	waitFor(t, time.Minute, func() bool { return len(env.shown(t, e.folder)) == 31 }, "the folder was not refilled")
	t.Logf("refilled in %s", time.Since(start).Round(time.Millisecond))
}

func startE6Watcher(t *testing.T, e *e6Env, heartbeat time.Duration) {
	t.Helper()
	cfg := integrationConfig(t)
	swept := make(chan struct{}, 1)
	w, err := NewPushWatcher(e.store, e.blobs, WatcherOptions{
		Options: e.opts, ReconcileInterval: -1, IdleHeartbeat: heartbeat,
		Connector: ConnectorFunc(func(ctx context.Context, _ store.Account, n int) ([]imap.Client, error) {
			out := make([]imap.Client, 0, n)
			for range n {
				c := imap.New(e.logger)
				if err := c.Connect(ctx, cfg); err != nil {
					for _, open := range out {
						_ = open.Close()
					}
					return nil, err
				}
				out = append(out, c)
			}
			return out, nil
		}),
		OnEvent: func(obs WatchObservation) {
			if obs.Kind == ObsSwept {
				select {
				case swept <- struct{}{}:
				default:
				}
			}
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { defer close(done); _ = w.Watch(ctx, e.account) }()
	t.Cleanup(func() { stop(); <-done })
	select {
	case <-swept:
	case <-time.After(time.Minute):
		t.Fatal("the watcher never finished its connection sweep")
	}
}
