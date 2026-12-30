package sync

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/store"
)

// What the sync engine reports as new mail (docs/specs/L2-push.md §7.1). The
// recorder here writes the real table; internal/push does the rest.

type storeArrivals struct {
	st       *store.Store
	unwanted bool
	broken   error
	failures []error
	passes   []int
}

func (a *storeArrivals) Wanted(int64) bool { return !a.unwanted }

func (a *storeArrivals) Hold(ctx context.Context, tx pgx.Tx, mailboxID int64, ids []int64, passSize int) error {
	a.passes = append(a.passes, passSize)
	if a.broken != nil {
		_, err := tx.Exec(ctx, `INSERT INTO push_table_that_does_not_exist VALUES (1)`)
		return errors.Join(a.broken, err)
	}
	return store.HoldPushCandidates(ctx, tx, mailboxID, ids, passSize)
}

func (a *storeArrivals) HoldFailed(_ int64, err error) { a.failures = append(a.failures, err) }

func (a *storeArrivals) Ready(ids []int64) {
	if err := a.st.ReadyPushCandidates(context.Background(), ids); err != nil {
		a.failures = append(a.failures, err)
	}
}

type arrivalsEnv struct {
	*testEnv
	srv      *fakeServer
	syncer   *Syncer
	opts     Options
	arrivals *storeArrivals
}

// newArrivalsEnv is an account that hears about its mail from the very
// beginning, with old messages in INBOX and in Projects.
func newArrivalsEnv(t *testing.T, old int) *arrivalsEnv {
	t.Helper()
	env := newTestEnv(t)
	env.mustSyncableAccount(t)
	srv := newFakeServer()
	seedMailbox(srv.addMailbox("INBOX", imap.RoleInbox, 100), old, referenceNow, "Old")
	seedMailbox(srv.addMailbox("Projects", imap.RoleNone, 200), 3, referenceNow, "Project")
	e := &arrivalsEnv{testEnv: env, srv: srv, arrivals: &storeArrivals{st: env.store}}
	t.Cleanup(func() {
		// No foreign key does this.
		_, _ = env.store.Pool().Exec(context.Background(), `DELETE FROM push_candidates WHERE account_id = $1`, env.account.ID)
	})
	e.opts = env.testOptions(referenceNow)
	e.opts.Arrivals = e.arrivals
	e.syncer = env.syncer(t, srv, e.opts)
	if _, err := e.syncer.Run(context.Background(), env.account); err != nil {
		t.Fatal(err)
	}
	return e
}

func (e *arrivalsEnv) pass(t *testing.T, mailbox string) IncrementalResult {
	t.Helper()
	return (&syncedEnv{testEnv: e.testEnv, srv: e.srv, syncer: e.syncer, opts: e.opts}).pass(t, mailbox)
}

// candidates lists the subjects recorded as news since the last call.
func (e *arrivalsEnv) candidates(t *testing.T) []string {
	t.Helper()
	rows, err := e.store.Pool().Query(context.Background(), `
		WITH c AS (DELETE FROM push_candidates WHERE account_id = $1 RETURNING message_id, state)
		SELECT m.subject || ' ' || c.state FROM c JOIN messages m ON m.id = c.message_id`, e.account.ID)
	if err != nil {
		t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		t.Fatal(err)
	}
	// Here, and not by the database: how it orders text depends on its locale.
	slices.Sort(out)
	return out
}

// age makes everything stored so far that much older.
func (e *arrivalsEnv) age(t *testing.T, d time.Duration) {
	t.Helper()
	if _, err := e.store.Pool().Exec(context.Background(),
		`UPDATE messages SET created_at = created_at - make_interval(secs => $2) WHERE account_id = $1`,
		e.account.ID, d.Seconds()); err != nil {
		t.Fatal(err)
	}
}

func expectCandidates(t *testing.T, what string, got []string, want ...string) {
	t.Helper()
	if !slices.Equal(got, want) {
		t.Errorf("%s: recorded %v, want %v", what, got, want)
	}
}

// S-1: what was already in the mailbox is not news, however it gets into the
// store. The size comes from the acceptance criterion when there is time for it.
func TestS1OnlyTheIncrementalPassReportsMail(t *testing.T) {
	old := 60
	if os.Getenv(throughputEnv) != "" {
		old = 10_000
	}
	e := newArrivalsEnv(t, old)
	expectCandidates(t, "initial sync", e.candidates(t))
	if n := e.countMessages(t); n != old+3 {
		t.Fatalf("stored %d messages, want %d", n, old+3)
	}

	e.srv.deliver("INBOX", buildMessage(900_001, "Fresh", referenceNow, "Hello."), nil, referenceNow)
	e.pass(t, "INBOX")
	expectCandidates(t, "a delivery", e.candidates(t), "Fresh ready")
	if !slices.Equal(e.arrivals.passes, []int{1}) {
		t.Errorf("pass sizes %v, want [1]", e.arrivals.passes)
	}
	e.pass(t, "INBOX")
	expectCandidates(t, "a pass with nothing new", e.candidates(t))

	// The mailbox is recreated: new UIDVALIDITY, everything fetched again.
	e.srv.mu.Lock()
	mb := e.srv.mailbox("INBOX")
	mb.uidValidity, mb.messages, mb.vanished, mb.highestModSeq = 999, nil, nil, 0
	e.srv.mu.Unlock()
	seedMailboxLocked(e.srv, "INBOX", 5, referenceNow, "Recreated")
	if res := e.pass(t, "INBOX"); !res.Resynced {
		t.Fatal("no resync, so this proves nothing")
	}
	expectCandidates(t, "resync", e.candidates(t))

	// A folder that appears later is backfilled like the first ones.
	seedMailbox(e.srv.addMailbox("Imported", imap.RoleNone, 300), 5, referenceNow, "Imported")
	if _, err := e.syncer.Run(context.Background(), e.account); err != nil {
		t.Fatal(err)
	}
	expectCandidates(t, "a new folder", e.candidates(t))
	if len(e.arrivals.failures) > 0 {
		t.Error(e.arrivals.failures)
	}
}

// The mail that no event announced is found by the reconciler through the same
// pass, so it is news; what the reconciler digs out by walking a mailbox is not.
func TestReconcilerReportsOnlyMissedMail(t *testing.T) {
	e := newArrivalsEnv(t, 20)
	w, err := NewPushWatcher(e.store, e.blobs, WatcherOptions{
		Options:           e.opts,
		Connector:         ConnectorFunc(func(context.Context, store.Account, int) ([]imap.Client, error) { return e.srv.clients(2), nil }),
		ReconcileInterval: -1,
	})
	if err != nil {
		t.Fatal(err)
	}
	reconcile := func() ReconcileResult {
		res, err := w.Reconcile(context.Background(), e.syncer, e.account, e.logger)
		if err != nil {
			t.Fatal(err)
		}
		return res
	}
	e.srv.setSilentNotify(true)
	e.srv.deliver("INBOX", buildMessage(900_002, "Nobody was told", referenceNow, "Hello."), nil, referenceNow)
	if res := reconcile(); res.Repaired != 1 {
		t.Fatalf("repaired %d", res.Repaired)
	}
	expectCandidates(t, "a missed delivery", e.candidates(t), "Nobody was told ready")

	// Rows that are missing from the store for whatever reason.
	if _, err := e.store.Pool().Exec(context.Background(), `
		DELETE FROM messages WHERE id IN (
		    SELECT message_id FROM message_state WHERE account_id = $1 AND uid BETWEEN 5 AND 9)`, e.account.ID); err != nil {
		t.Fatal(err)
	}
	if res := reconcile(); res.Diverged == 0 {
		t.Fatal("the reconciler saw nothing, so this proves nothing")
	}
	expectCandidates(t, "a walk of the mailbox", e.candidates(t))
	if n := len((&syncedEnv{testEnv: e.testEnv}).liveUIDs(t, "INBOX")); n != 21 {
		t.Errorf("INBOX holds %d messages, want 21", n)
	}
}

// S-8: a mail that changes folder is the same mail.
func TestS8MovedMailIsNotReported(t *testing.T) {
	e := newArrivalsEnv(t, 4)
	e.age(t, 3*time.Minute)

	// Another client moves an old mail to the inbox.
	raw := buildMessage(0, "Project 0", referenceNow.Add(-2*time.Hour), "Body of message 0 in Projects.")
	e.srv.mu.Lock()
	same := string(e.srv.mailbox("Projects").messages[0].raw) == string(raw)
	e.srv.mu.Unlock()
	if !same {
		t.Fatal("the bytes differ from the stored mail's, so this proves nothing")
	}
	e.srv.expunge("Projects", 1)
	e.srv.deliver("INBOX", raw, nil, referenceNow)
	e.pass(t, "INBOX")
	expectCandidates(t, "a mail moved in", e.candidates(t))
	e.pass(t, "Projects")

	// It leaves the inbox and comes back, as a snoozed one does: its only other
	// row is marked deleted by now.
	e.srv.expunge("INBOX", 5)
	e.pass(t, "INBOX")
	e.age(t, 3*time.Minute)
	e.srv.deliver("INBOX", raw, nil, referenceNow)
	e.pass(t, "INBOX")
	expectCandidates(t, "a mail that came back", e.candidates(t))

	// A rule files a copy, and the copy is seen first.
	raw = buildMessage(900_003, "Twice", referenceNow, "Hello.")
	e.srv.deliver("Projects", raw, nil, referenceNow)
	e.srv.deliver("INBOX", raw, nil, referenceNow)
	e.pass(t, "Projects")
	e.pass(t, "INBOX")
	expectCandidates(t, "one delivery in two folders", e.candidates(t), "Twice ready", "Twice ready")

	// Muu's own moves and appends do not go through a pass at all.
	exec, err := NewWriteExecutor(e.store, ConnectorFunc(func(_ context.Context, _ store.Account, n int) ([]imap.Client, error) {
		return e.srv.clients(n), nil
	}), WriteOptions{Logger: e.logger, Blobs: e.blobs})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(exec.Close)
	projects, err := e.store.GetMailboxByName(context.Background(), e.account.ID, "Projects")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := exec.ApplyAppend(context.Background(), e.account.ID, projects.ID,
		buildMessage(900_004, "Draft", referenceNow, "Hello."), nil); err != nil {
		t.Fatal(err)
	}
	e.pass(t, "Projects")
	expectCandidates(t, "an append of ours", e.candidates(t))
}

// P-21, through the whole pass: the tables of push are broken, the mail comes in.
func TestSyncGoesOnWithPushBroken(t *testing.T) {
	e := newArrivalsEnv(t, 4)
	e.arrivals.broken = errors.New("broken on purpose")
	for i := range 25 { // more than two batches
		e.srv.deliver("INBOX", buildMessage(910_000+i, fmt.Sprintf("Mail %d", i), referenceNow, "Hello."), nil, referenceNow)
	}
	if res := e.pass(t, "INBOX"); res.New != 25 {
		t.Errorf("the pass stored %d of 25 messages", res.New)
	}
	if n := e.countMessages(t); n != 4+3+25 {
		t.Errorf("the store holds %d messages, want 32", n)
	}
	if len(e.arrivals.failures) != 3 {
		t.Errorf("%d failures reported, want one per batch", len(e.arrivals.failures))
	}
	// Nobody interested: nothing is even tried.
	e.arrivals.broken, e.arrivals.unwanted, e.arrivals.passes = nil, true, nil
	e.srv.deliver("INBOX", buildMessage(920_000, "Unwanted", referenceNow, "Hello."), nil, referenceNow)
	e.pass(t, "INBOX")
	if len(e.arrivals.passes) != 0 {
		t.Error("a batch nobody wants to hear about was recorded")
	}
	expectCandidates(t, "nobody interested", e.candidates(t))
}

// A batch that has to be stored one message at a time still reports them.
func TestDegradedInsertStillReportsMail(t *testing.T) {
	e := newArrivalsEnv(t, 2)
	ctx := context.Background()
	if _, err := e.store.Pool().Exec(ctx, `
		ALTER TABLE messages ADD CONSTRAINT push_test_poison CHECK (subject <> 'Poison')`); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_, _ = e.store.Pool().Exec(context.Background(), `ALTER TABLE messages DROP CONSTRAINT IF EXISTS push_test_poison`)
	})
	for i, subject := range []string{"Before", "Poison", "Later"} {
		e.srv.deliver("INBOX", buildMessage(930_000+i, subject, referenceNow, "Hello."), nil, referenceNow)
	}
	e.pass(t, "INBOX")
	expectCandidates(t, "a degraded batch", e.candidates(t), " ready", "Before ready", "Later ready")
}

// What a batch of mail costs with and without somebody to tell. Run by hand:
//
//	MUU_SYNC_THROUGHPUT_TEST=1 go test ./internal/sync -run TestArrivalsCost -v
func TestArrivalsCost(t *testing.T) {
	if os.Getenv(throughputEnv) == "" {
		t.Skipf("set %s=1 to measure", throughputEnv)
	}
	e := newArrivalsEnv(t, 2000)
	mb, err := e.store.GetMailboxByName(context.Background(), e.account.ID, "INBOX")
	if err != nil {
		t.Fatal(err)
	}
	insert := func(n, size int, hooks []store.InsertHook) time.Duration {
		took := make([]time.Duration, 0, n)
		for i := range n {
			rows := make([]store.NewMessage, size)
			for j := range rows {
				raw := buildMessage(1_000_000+i*1000+j, "Cost", referenceNow, fmt.Sprint(time.Now().UnixNano(), throughputBody))
				hash, sz, err := e.blobs.Put(context.Background(), bytes.NewReader(raw))
				if err != nil {
					t.Fatal(err)
				}
				rows[j] = store.NewMessage{
					Message: store.Message{AccountID: e.account.ID, RawSHA256: hash.Bytes(), RawSize: sz, Subject: "Cost",
						BodyText: throughputBody, Date: referenceNow},
					State: store.MessageState{AccountID: e.account.ID, MailboxID: mb.ID,
						UID: time.Now().UnixNano()/1000%1_000_000_000 + int64(j), UIDValidity: 100},
				}
			}
			start := time.Now()
			if _, err := e.store.InsertMessages(context.Background(), rows, hooks...); err != nil {
				t.Fatal(err)
			}
			took = append(took, time.Since(start))
		}
		slices.Sort(took)
		return took[len(took)/2]
	}
	hooks := e.syncer.arrivalHooks(PhaseIncremental, e.account.ID, mb.ID, 1)
	for _, size := range []int{1, 100} {
		insert(20, size, nil) // warm
		without := insert(100, size, nil)
		with := insert(100, size, hooks)
		t.Logf("%d per batch: median %s without, %s with", size, without, with)
	}
}
