package store_test

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"slices"
	"strconv"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// The push tables (migration 0019). The queue is one for the whole
// installation, so these tests have a database of their own.

type pushFixture struct {
	t       *testing.T
	s       *store.Store
	account store.Account
	inbox   store.Mailbox
	now     time.Time
	uid     int64
}

func newPushFixture(t *testing.T) *pushFixture {
	t.Helper()
	f := &pushFixture{t: t, s: freshStore(t), now: time.Now().UTC().Truncate(time.Microsecond)}
	f.account = newAccount(t, f.s)
	f.inbox = f.mailbox("INBOX", store.RoleInbox)
	f.exec(`INSERT INTO push_vapid_keys (public_key, private_key_sealed, active, created_at) VALUES ('first', 'sealed', true, now())`)
	return f
}

func (f *pushFixture) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.s.Pool().Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
}

func (f *pushFixture) count(sql string, args ...any) (n int) {
	f.t.Helper()
	if err := f.s.Pool().QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
	return n
}

func (f *pushFixture) mailbox(name string, role store.MailboxRole) store.Mailbox {
	f.t.Helper()
	mb, err := f.s.UpsertMailbox(context.Background(), store.Mailbox{
		AccountID: f.account.ID, Name: name, Role: role, Subscribed: true, Selectable: true})
	if err != nil {
		f.t.Fatal(err)
	}
	return mb
}

func (f *pushFixture) session() int64 {
	f.t.Helper()
	id, _ := insertDevice(f.t, f.s, f.account.ID, f.now)
	return id
}

func (f *pushFixture) everything() map[int64]json.RawMessage {
	return map[int64]json.RawMessage{f.account.ID: json.RawMessage(`{"urgency":"high"}`)}
}

var testPushLimits = store.PushLimits{PerSession: 2, PerAccount: 3}

func (f *pushFixture) create(sessionID int64) (store.PushSubscription, error) {
	return f.s.CreatePushSubscription(context.Background(), store.PushSubscription{
		SessionID: sessionID, DeviceClientID: "phone", Address: f.account.Email, Service: "relay",
		VerificationHash: []byte("hash"), EmailPush: f.everything(),
	}, testPushLimits, func(id int64) ([]byte, error) { return fmt.Appendf(nil, "sealed for %d", id), nil }, f.now)
}

func (f *pushFixture) active(sessionID int64) store.PushSubscription {
	f.t.Helper()
	p, err := f.create(sessionID)
	if err == nil {
		err = f.s.ActivatePushSubscription(context.Background(), p.ID)
	}
	if err != nil {
		f.t.Fatal(err)
	}
	return p
}

// deliver stores a message the way the incremental pass does.
func (f *pushFixture) deliver(mb store.Mailbox, content string) int64 {
	f.t.Helper()
	f.uid++
	id, failures := f.deliverWith(mb, content, func(ctx context.Context, tx pgx.Tx, ids []int64) error {
		return store.HoldPushCandidates(ctx, tx, mb.ID, ids, 1)
	})
	if len(failures) > 0 {
		f.t.Fatal(failures)
	}
	return id
}

func (f *pushFixture) deliverWith(mb store.Mailbox, content string, run func(context.Context, pgx.Tx, []int64) error) (int64, []error) {
	f.t.Helper()
	var failures []error
	received := f.now
	ids, err := f.s.InsertMessages(context.Background(), []store.NewMessage{{
		Message: store.Message{AccountID: f.account.ID, RawSHA256: seedBlob(f.t, f.s, content), RawSize: 1,
			Subject: content, Date: f.now, InternalDate: &received},
		State: store.MessageState{AccountID: f.account.ID, MailboxID: mb.ID, UID: f.uid, UIDValidity: 1},
	}}, store.InsertHook{Run: run, Failed: func(err error) { failures = append(failures, err) }})
	if err != nil {
		f.t.Fatalf("the mail was not stored: %v", err)
	}
	return ids[0], failures
}

func always(store.PushSubscription, store.PushCandidate) bool { return true }

func (f *pushFixture) evaluate() int {
	f.t.Helper()
	n, err := f.s.EvaluatePushCandidates(context.Background(), 100, f.now, always)
	if err != nil {
		f.t.Fatal(err)
	}
	return n
}

func (f *pushFixture) ready(ids ...int64) {
	f.t.Helper()
	if err := f.s.ReadyPushCandidates(context.Background(), ids); err != nil {
		f.t.Fatal(err)
	}
}

func TestPushSubscriptionBelongsToALiveSession(t *testing.T) {
	f := newPushFixture(t)
	ctx := t.Context()
	one, two := f.session(), f.session()
	p := f.active(one)
	if string(p.SecretSealed) != fmt.Sprintf("sealed for %d", p.ID) || p.VAPIDKeyID == 0 {
		t.Errorf("created %+v", p)
	}
	list, err := f.s.PushSubscriptionsOfSession(ctx, one)
	if err != nil || len(list) != 1 || list[0].ID != p.ID || list[0].State != store.PushActive ||
		string(list[0].EmailPush[f.account.ID]) == "" || !slices.Equal(list[0].Accounts(), []int64{f.account.ID}) {
		t.Fatalf("list = %+v, %v", list, err)
	}
	if list, _ := f.s.PushSubscriptionsOfSession(ctx, two); len(list) != 0 {
		t.Error("another session sees it")
	}
	if gone, _ := f.s.DestroyPushSubscription(ctx, p.ID, two, store.PushEndClient); len(gone) > 0 {
		t.Error("another session destroyed it")
	}
	stolen := p
	stolen.SessionID = two
	if err := f.s.UpdatePushSubscription(ctx, stolen); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("another session changed it: %v", err)
	}

	f.active(one)
	if _, err := f.create(one); !errors.Is(err, store.ErrPushLimit) {
		t.Errorf("a third one for the session: %v", err)
	}
	f.active(two)
	if _, err := f.create(two); !errors.Is(err, store.ErrPushLimit) {
		t.Errorf("a fourth one for the account: %v", err)
	}

	if _, gone, err := f.s.ClosePushSubscriptions(ctx, one, false, f.now); err != nil || len(gone) != 2 {
		t.Errorf("ending the session destroyed %v, %v", gone, err)
	}
	if _, err := f.s.RevokeSessions(ctx, store.SessionFilter{ID: one}, session.ReasonUserRevoked, false, f.now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.create(one); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a revoked session subscribed: %v", err)
	}
	if _, err := f.create(insertDelegated(t, f.s, f.account.ID, f.now).ID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("a portal's session subscribed: %v", err)
	}
}

func TestPushVerificationAttempts(t *testing.T) {
	f := newPushFixture(t)
	p, err := f.create(f.session())
	if err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 5; i++ {
		destroyed, err := f.s.CountPushVerifyFailure(t.Context(), p.ID, 5)
		if err != nil || destroyed != (i == 5) {
			t.Fatalf("attempt %d: destroyed %v, %v", i, destroyed, err)
		}
	}
	if n := f.count(`SELECT count(*) FROM push_subscriptions`); n != 0 {
		t.Error("the subscription is still there")
	}
}

func TestPushSweep(t *testing.T) {
	f := newPushFixture(t)
	sess := f.session()
	old, err := f.create(sess)
	if err != nil {
		t.Fatal(err)
	}
	expired := f.active(sess)
	at := f.now.Add(time.Minute)
	expired.ExpiresAt = &at
	if err := f.s.UpdatePushSubscription(t.Context(), expired); err != nil {
		t.Fatal(err)
	}
	sweep := func(now time.Time) int {
		if _, err := f.s.SweepPush(t.Context(), now, now.Add(-15*time.Minute), now.Add(-24*time.Hour), now.Add(-time.Hour)); err != nil {
			t.Fatal(err)
		}
		return f.count(`SELECT count(*) FROM push_subscriptions`)
	}
	if n := sweep(f.now.Add(59 * time.Second)); n != 2 {
		t.Fatalf("%d left, want both", n)
	}
	if n := sweep(at); n != 1 {
		t.Fatalf("%d left after the client's expiry, want the pending one", n)
	}
	if n := sweep(old.CreatedAt.Add(15*time.Minute + time.Second)); n != 0 {
		t.Errorf("a subscription nobody verified is still there")
	}
}

// P-18: only the first appearance of a content is news, except that copies of
// one delivery appear together.
func TestOnlyTheFirstAppearanceIsACandidate(t *testing.T) {
	f := newPushFixture(t)
	other := f.mailbox("Lists", store.RoleNone)
	aged := func(id int64, d time.Duration) {
		f.exec(`UPDATE messages SET created_at = created_at - make_interval(secs => $2) WHERE id = $1`, id, d.Seconds())
	}
	candidates := func() int { return f.count(`SELECT count(*) FROM push_candidates`) }

	first := f.deliver(other, "one delivery")
	if f.deliver(f.inbox, "one delivery"); candidates() != 2 {
		t.Errorf("%d candidates for two copies delivered together, want 2", candidates())
	}
	f.exec(`DELETE FROM push_candidates`)
	aged(first, 121*time.Second)
	if f.deliver(f.inbox, "one delivery"); candidates() != 0 {
		t.Error("an old mail that was moved is news")
	}
	// What a move leaves behind is a row marked deleted.
	gone := f.deliver(other, "snoozed")
	f.exec(`DELETE FROM push_candidates`)
	aged(gone, time.Hour)
	f.exec(`UPDATE message_state SET deleted_at = now() WHERE message_id = $1`, gone)
	if f.deliver(f.inbox, "snoozed"); candidates() != 0 {
		t.Error("a mail whose source row is gone is news")
	}
	if f.deliver(f.inbox, "something else"); candidates() != 1 {
		t.Error("a new mail is not news")
	}
}

// P-21: nothing that goes wrong in the push tables may cost a mail or make it
// wait.
func TestBrokenPushTablesNeverStopTheMail(t *testing.T) {
	f := newPushFixture(t)
	hold := func(ctx context.Context, tx pgx.Tx, ids []int64) error {
		return store.HoldPushCandidates(ctx, tx, f.inbox.ID, ids, 1)
	}
	check := func(name string, failed bool) {
		t.Helper()
		f.uid++
		start := time.Now()
		id, failures := f.deliverWith(f.inbox, name, hold)
		if id == 0 || (len(failures) > 0) != failed {
			t.Errorf("%s: message %d, failures %v", name, id, failures)
		}
		if took := time.Since(start); took > 700*time.Millisecond {
			t.Errorf("%s: the mail waited %s", name, took)
		}
		if n := f.count(`SELECT count(*) FROM message_state WHERE uid = $1`, f.uid); n != 1 {
			t.Errorf("%s: the mail is not in the store", name)
		}
	}
	check("healthy", false)

	lock, err := f.s.Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := lock.Exec(t.Context(), `LOCK TABLE push_candidates IN ACCESS EXCLUSIVE MODE`); err != nil {
		t.Fatal(err)
	}
	check("locked", true)
	if err := lock.Rollback(t.Context()); err != nil {
		t.Fatal(err)
	}

	f.exec(`ALTER TABLE push_candidates DROP COLUMN batch_size`)
	check("a column missing", true)
	f.exec(`DROP TABLE push_candidates`)
	check("the table missing", true)
}

func TestPushQueue(t *testing.T) {
	f := newPushFixture(t)
	ctx := t.Context()
	const lease = 15 * time.Second
	sub := f.active(f.session())
	accounts, err := f.s.PushInterests(ctx)
	if err != nil || len(accounts) != 1 || accounts[f.account.ID] != (store.PushInterest{Mail: true}) {
		t.Fatalf("accounts with push = %v, %v", accounts, err)
	}

	// Held until released, or until it is clear that nobody will.
	held := f.deliver(f.inbox, "a")
	if n := f.evaluate(); n != 0 {
		t.Errorf("%d candidates evaluated before they were ready", n)
	}
	f.ready(held)
	f.deliver(f.inbox, "b")
	f.exec(`UPDATE push_candidates SET created_at = now() - interval '1 minute' WHERE state = 'held'`)
	if n := f.evaluate(); n != 2 {
		t.Errorf("%d candidates evaluated, want the ready one and the abandoned one", n)
	}
	// The same content again is the same notification.
	f.ready(f.deliver(f.inbox, "a"))
	if f.evaluate(); f.count(`SELECT count(*) FROM push_pending`) != 2 || f.count(`SELECT count(*) FROM push_candidates`) != 0 {
		t.Error("a copy was queued twice, or candidates were left behind")
	}

	claim, err := f.s.ClaimPush(ctx, f.now, lease)
	if err != nil || claim.ID != sub.ID {
		t.Fatalf("claim = %+v, %v", claim, err)
	}
	if _, err := f.s.ClaimPush(ctx, f.now.Add(lease-time.Second), lease); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("claimed twice: %v", err)
	}
	queued, err := f.s.QueuedPushes(ctx, sub.ID, 10, f.now)
	if err != nil || len(queued) != 2 || queued[0].Message.Subject != "b" || queued[0].Message.MailboxRole != store.RoleInbox ||
		queued[0].Message.Gone || !queued[0].Message.AccountLive || queued[0].Message.ThreadID != queued[0].Message.ID {
		t.Fatalf("queued = %+v, %v", queued, err)
	}
	ids := []int64{queued[0].ID, queued[1].ID}

	// An answer that never came keeps the number; a refusal frees it.
	stale := claim
	seq, err := f.s.ReservePush(ctx, &claim, ids, 0, f.now.Add(time.Millisecond), lease)
	if err != nil || seq != 1 {
		t.Fatalf("number %d, %v", seq, err)
	}
	if _, err := f.s.ReservePush(ctx, &stale, ids, 0, f.now, lease); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("an old claim reserved a notification: %v", err)
	}
	later := f.now.Add(5 * time.Second)
	if err := f.s.FailPush(ctx, &claim, seq, store.PushFailure{VisibleUntil: later}, f.now); err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.ClaimPush(ctx, later.Add(-time.Millisecond), lease); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("claimed before its time: %v", err)
	}
	claim, err = f.s.ClaimPush(ctx, later, lease)
	if err != nil || claim.FailureStreak != 1 {
		t.Fatalf("claim = %+v, %v", claim, err)
	}
	queued, _ = f.s.QueuedPushes(ctx, sub.ID, 10, f.now)
	if queued[0].Seq != 1 || queued[1].Seq != 1 {
		t.Fatalf("the unanswered notification lost its number: %+v", queued)
	}
	if seq, err = f.s.ReservePush(ctx, &claim, ids, 1, later, lease); err != nil || seq != 1 {
		t.Fatalf("repeated as %d, %v", seq, err)
	}
	if err := f.s.FailPush(ctx, &claim, 1, store.PushFailure{FreeNumber: true, VisibleUntil: later}, later); err != nil {
		t.Fatal(err)
	}
	claim, err = f.s.ClaimPush(ctx, later, lease)
	if err != nil {
		t.Fatal(err)
	}
	if seq, err = f.s.ReservePush(ctx, &claim, ids, 0, later, lease); err != nil || seq != 1 {
		t.Fatalf("after a refusal the number is %d, %v; want 1 again", seq, err)
	}
	if err := f.s.AcceptPush(ctx, sub.ID, ids, nil, later); err != nil {
		t.Fatal(err)
	}
	if err := f.s.ReleasePush(ctx, &claim, time.Time{}); err != nil {
		t.Fatal(err)
	}
	if f.count(`SELECT count(*) FROM push_pending`) != 0 || f.count(`SELECT count(*) FROM push_alerted`) != 2 {
		t.Error("the queue and its memory do not match what was accepted")
	}
	// Told once is told: the same content coming in again stays quiet.
	f.ready(f.deliver(f.inbox, "a"))
	if f.evaluate(); f.count(`SELECT count(*) FROM push_pending`) != 0 {
		t.Error("something already told was queued again")
	}

	// The budget: a burst of ten, three of which are spent above.
	at := later
	sent := 0
	for i := range 40 {
		f.ready(f.deliver(f.inbox, fmt.Sprintf("noise %d", i)))
		f.evaluate()
		claim, err = f.s.ClaimPush(ctx, at, lease)
		if errors.Is(err, store.ErrNotFound) {
			break
		}
		queued, _ = f.s.QueuedPushes(ctx, sub.ID, 10, f.now)
		if _, err := f.s.ReservePush(ctx, &claim, []int64{queued[0].ID}, 0, at, lease); err != nil {
			t.Fatal(err)
		}
		if err := errors.Join(f.s.AcceptPush(ctx, sub.ID, []int64{queued[0].ID}, nil, at), f.s.ReleasePush(ctx, &claim, time.Time{})); err != nil {
			t.Fatal(err)
		}
		sent++
	}
	if sent != 7 {
		t.Errorf("%d notifications after the first three, want 7", sent)
	}
	if _, err := f.s.ClaimPush(ctx, at.Add(90*time.Second), lease); err != nil {
		t.Errorf("the budget does not refill: %v", err)
	}

	// An account the session lost is forgotten with its queue.
	if err := f.s.DetachPushAccount(ctx, sub.ID, f.account.ID); err != nil {
		t.Fatal(err)
	}
	if accounts, _ := f.s.PushInterests(ctx); len(accounts) != 0 || f.count(`SELECT count(*) FROM push_pending`) != 0 {
		t.Error("a detached account is still followed")
	}
}

func TestRotateVAPIDKeyDestroysEverySubscription(t *testing.T) {
	f := newPushFixture(t)
	ctx := t.Context()
	f.active(f.session())
	before, err := f.s.ActiveVAPIDKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if err := f.s.CreateFirstVAPIDKey(ctx, store.VAPIDKey{PublicKey: "late", PrivateSealed: []byte("x")}, f.now); err != nil {
		t.Fatal(err)
	}
	if k, _ := f.s.ActiveVAPIDKey(ctx); k.ID != before.ID {
		t.Error("a second first key replaced the first")
	}
	n, err := f.s.RotateVAPIDKey(ctx, store.VAPIDKey{PublicKey: "second", PrivateSealed: []byte("y")}, f.now)
	if err != nil || n != 1 {
		t.Fatalf("destroyed %d, %v", n, err)
	}
	if k, err := f.s.ActiveVAPIDKey(ctx); err != nil || k.PublicKey != "second" {
		t.Errorf("active key = %+v, %v", k, err)
	}
	if _, err := f.s.VAPIDKeyByID(ctx, before.ID); !errors.Is(err, store.ErrNotFound) {
		t.Errorf("the old key is still there: %v", err)
	}
}

func TestResealPush(t *testing.T) {
	f := newPushFixture(t)
	p := f.active(f.session())
	seen := map[string]string{}
	err := f.s.ResealPush(t.Context(), func(kind, ref string, sealed []byte) ([]byte, error) {
		seen[kind+" "+ref] = string(sealed)
		if kind == "vapid" {
			return nil, nil
		}
		return []byte("resealed"), nil
	})
	if err != nil {
		t.Fatal(err)
	}
	id := fmt.Sprint(p.ID)
	if len(seen) != 2 || seen["vapid first"] != "sealed" || seen["subscription "+id] != "sealed for "+id {
		t.Errorf("offered %v", seen)
	}
	if n := f.count(`SELECT count(*) FROM push_subscriptions WHERE secret_sealed = 'resealed'`); n != 1 {
		t.Error("the new envelope was not stored")
	}
	if n := f.count(`SELECT count(*) FROM push_vapid_keys WHERE private_key_sealed = 'sealed'`); n != 1 {
		t.Error("an envelope left as it was changed")
	}
}

// Deleting the account takes the push rows with it and leaves nothing that
// could refuse the deletion.
func TestDeletingAnAccountTakesItsPushRows(t *testing.T) {
	f := newPushFixture(t)
	f.active(f.session())
	f.ready(f.deliver(f.inbox, "a"))
	f.evaluate()
	if err := f.s.DeleteAccount(t.Context(), f.account.ID, f.now); err != nil {
		t.Fatal(err)
	}
	for _, table := range []string{"push_subscription_accounts", "push_pending", "push_alerted"} {
		if n := f.count(`SELECT count(*) FROM ` + table); n != 0 {
			t.Errorf("%d rows left in %s", n, table)
		}
	}
}

// The account is deleted while a notification about it is being written down.
// Neither may fail the other.
func TestAcceptPushDoesNotDeadlockWithADeletion(t *testing.T) {
	f := newPushFixture(t)
	ctx := t.Context()
	sub := f.active(f.session())
	f.ready(f.deliver(f.inbox, "a"))
	f.evaluate()
	queued, err := f.s.QueuedPushes(ctx, sub.ID, 1, f.now)
	if err != nil || len(queued) != 1 {
		t.Fatalf("queued = %v, %v", queued, err)
	}
	deletion, err := f.s.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = deletion.Rollback(context.Background()) }()
	if _, err := deletion.Exec(ctx, `SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, f.account.ID); err != nil {
		t.Fatal(err)
	}
	accepted := make(chan error, 1)
	go func() { accepted <- f.s.AcceptPush(context.Background(), sub.ID, []int64{queued[0].ID}, nil, f.now) }()
	for f.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) == 0 {
		time.Sleep(time.Millisecond)
	}
	if _, err := deletion.Exec(ctx, `DELETE FROM push_pending WHERE account_id = $1`, f.account.ID); err != nil {
		t.Errorf("the deletion failed: %v", err)
	}
	if err := deletion.Commit(ctx); err != nil {
		t.Errorf("the deletion failed: %v", err)
	}
	if err := <-accepted; err != nil {
		t.Errorf("accepting failed: %v", err)
	}
}

// An account is deleted while every step of push is at work on it. Each side
// locks many rows, and in its own order.
func TestDeletingAnAccountWhilePushWorks(t *testing.T) {
	f := newPushFixture(t)
	ctx := t.Context()
	for round := range 12 {
		f.account = newAccount(t, f.s)
		f.inbox = f.mailbox("INBOX", store.RoleInbox)
		f.exec(`DELETE FROM push_subscriptions`)
		sub := f.active(f.session())
		for i := range 40 {
			f.ready(f.deliver(f.inbox, fmt.Sprint(round, " queued ", i)))
		}
		f.evaluate()
		for i := range 40 {
			f.ready(f.deliver(f.inbox, fmt.Sprint(round, " new ", i)))
		}
		claim, err := f.s.ClaimPush(ctx, f.now, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		queued, err := f.s.QueuedPushes(ctx, sub.ID, 100, f.now)
		if err != nil {
			t.Fatal(err)
		}
		var ids []int64
		for i := range queued { // not the order they were stored in
			ids = append(ids, queued[(i*17)%len(queued)].ID)
		}
		work := map[string]func() error{
			"delete":   func() error { return f.s.DeleteAccount(ctx, f.account.ID, f.now) },
			"evaluate": func() error { _, err := f.s.EvaluatePushCandidates(ctx, 100, f.now, always); return err },
			"drop":     func() error { return f.s.DropQueuedPushes(ctx, ids[:10]) },
			"accept":   func() error { return f.s.AcceptPush(ctx, sub.ID, ids[10:20], nil, f.now) },
			"detach":   func() error { return f.s.DetachPushAccount(ctx, sub.ID, f.account.ID) },
			"reject":   func() error { return f.s.RejectPush(ctx, &claim, ids[5:35], 1, f.now, f.now) },
		}
		var wg sync.WaitGroup
		for name, do := range work {
			wg.Go(func() {
				if err := do(); err != nil && !errors.Is(err, store.ErrNotFound) {
					t.Errorf("round %d, %s: %v", round, name, err)
				}
			})
		}
		wg.Wait()
	}
}

// A long deletion must not stop the notifications of everybody else.
func TestEvaluationDoesNotWaitForADeletion(t *testing.T) {
	f := newPushFixture(t)
	// One subscription about two accounts, of which one is going away.
	sub, staying := f.active(f.session()), f.account
	f.ready(f.deliver(f.inbox, "stays"))
	f.account = newAccount(t, f.s)
	f.inbox = f.mailbox("INBOX", store.RoleInbox)
	sub.EmailPush[f.account.ID] = json.RawMessage(`{}`)
	if err := f.s.UpdatePushSubscription(t.Context(), sub); err != nil {
		t.Fatal(err)
	}
	f.ready(f.deliver(f.inbox, "goes"))
	deletion, err := f.s.Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = deletion.Rollback(context.Background()) }()
	if _, err := deletion.Exec(t.Context(), `SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, f.account.ID); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
	defer cancel()
	if n, err := f.s.EvaluatePushCandidates(ctx, 10, f.now, always); err != nil || n != 1 {
		t.Errorf("evaluated %d, %v", n, err)
	}
	if n := f.count(`SELECT count(*) FROM push_pending WHERE account_id = $1`, staying.ID); n != 1 ||
		f.count(`SELECT count(*) FROM push_pending`) != 1 {
		t.Error("the queue is not that of the account that stays")
	}
	// It was only a change of credential, which locks the row as well.
	if err := deletion.Rollback(ctx); err != nil {
		t.Fatal(err)
	}
	if n := f.evaluate(); n != 1 || f.count(`SELECT count(*) FROM push_pending`) != 2 {
		t.Errorf("%d evaluated afterwards: the mail that came in meanwhile is lost", n)
	}
	// And this one is a deletion.
	f.ready(f.deliver(f.inbox, "too late"))
	f.exec(`UPDATE accounts SET deleting_since = now() WHERE id = $1`, f.account.ID)
	if n := f.evaluate(); n != 0 || f.count(`SELECT count(*) FROM push_candidates`) != 0 {
		t.Errorf("%d evaluated for an account that is being deleted", n)
	}
}

// Subscribing takes the account before the session, as a deletion does.
func TestCreatePushSubscriptionDoesNotDeadlockWithADeletion(t *testing.T) {
	f := newPushFixture(t)
	ctx := t.Context()
	sess := f.session()
	deletion, err := f.s.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = deletion.Rollback(context.Background()) }()
	if _, err := deletion.Exec(ctx, `SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, f.account.ID); err != nil {
		t.Fatal(err)
	}
	created := make(chan error, 1)
	go func() { _, err := f.create(sess); created <- err }()
	for f.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) == 0 {
		time.Sleep(time.Millisecond)
	}
	if _, err := deletion.Exec(ctx, `UPDATE sessions SET revoked_at = now() WHERE id = $1`, sess); err != nil {
		t.Errorf("the deletion failed: %v", err)
	}
	if err := deletion.Commit(ctx); err != nil {
		t.Errorf("the deletion failed: %v", err)
	}
	if err := <-created; !errors.Is(err, store.ErrNotFound) {
		t.Errorf("subscribing with a session that ended meanwhile: %v", err)
	}
}

// What reading a full queue costs an account that has sent a lot of mail. Run by
// hand:
//
//	MUU_BENCH_PUSH_QUEUE=5000 go test ./internal/store -run TestFullPushQueueTiming -v
func TestFullPushQueueTiming(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("MUU_BENCH_PUSH_QUEUE"))
	if n == 0 {
		t.Skip("set MUU_BENCH_PUSH_QUEUE to the number of queued mails to measure")
	}
	f := newPushFixture(t)
	sub := f.active(f.session())
	rows := make([]store.NewMessage, n)
	received := f.now
	for i := range rows {
		rows[i] = store.NewMessage{
			Message: store.Message{AccountID: f.account.ID, RawSHA256: seedBlob(t, f.s, fmt.Sprint("queue ", i)), RawSize: 1,
				MessageID: fmt.Sprintf("m%d@example.test", i), Subject: "Queued", Date: f.now, InternalDate: &received},
			State: store.MessageState{AccountID: f.account.ID, MailboxID: f.inbox.ID, UID: int64(i + 1), UIDValidity: 1},
		}
	}
	for chunk := range slices.Chunk(rows, 500) {
		if _, err := f.s.InsertMessages(t.Context(), chunk); err != nil {
			t.Fatal(err)
		}
	}
	f.exec(`INSERT INTO intents (account_id, kind, payload, not_before, email_id, message_rfc_id, state, accepted_at)
	        SELECT $1, 'send', '{}', now(), (SELECT min(id) FROM messages), 's' || i || '@example.test', 'done', now() FROM generate_series(1, 20000) i`, f.account.ID)
	f.exec(`INSERT INTO push_pending (subscription_id, account_id, kind, message_id, raw_sha256, internal_date, created_at)
	        SELECT $1, account_id, 'delivery', id, raw_sha256, internal_date, now() FROM messages`, sub.ID)
	f.exec(`ANALYZE`)
	read := func(what string) {
		start := time.Now()
		got, err := f.s.QueuedPushes(t.Context(), sub.ID, 5000, f.now)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s: %d queued mails read in %s, with 20,000 sent", what, len(got), time.Since(start))
	}
	read("with the index")
	f.exec(`DROP INDEX intents_send_message`)
	read("without it")
}

// Detaching an account takes the account first, like everything else here.
func TestDetachPushAccountDoesNotDeadlockWithADeletion(t *testing.T) {
	f := newPushFixture(t)
	ctx := t.Context()
	sub := f.active(f.session())
	f.ready(f.deliver(f.inbox, "a"))
	f.evaluate()
	deletion, err := f.s.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = deletion.Rollback(context.Background()) }()
	if _, err := deletion.Exec(ctx, `SELECT 1 FROM accounts WHERE id = $1 FOR UPDATE`, f.account.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := deletion.Exec(ctx, `DELETE FROM push_pending WHERE account_id = $1`, f.account.ID); err != nil {
		t.Fatal(err)
	}
	detached := make(chan error, 1)
	go func() { detached <- f.s.DetachPushAccount(context.Background(), sub.ID, f.account.ID) }()
	for f.count(`SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`) == 0 {
		time.Sleep(time.Millisecond)
	}
	if _, err := deletion.Exec(ctx, `DELETE FROM push_subscription_accounts WHERE account_id = $1`, f.account.ID); err != nil {
		t.Errorf("the deletion failed: %v", err)
	}
	if err := deletion.Commit(ctx); err != nil {
		t.Errorf("the deletion failed: %v", err)
	}
	if err := <-detached; err != nil {
		t.Errorf("detaching failed: %v", err)
	}
}

func TestMigrationPushDownAndUp(t *testing.T) {
	db, _, _ := atMigration17(t)
	tables := func() (n int) {
		if err := db.QueryRowContext(t.Context(), `SELECT count(*) FROM pg_tables WHERE tablename LIKE 'push\_%'`).Scan(&n); err != nil {
			t.Fatal(err)
		}
		return n
	}
	if n := tables(); n != 0 {
		t.Errorf("%d push tables after going down", n)
	}
	if err := store.Migrate(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	if n := tables(); n != 6 {
		t.Errorf("%d push tables, want 6", n)
	}
}
