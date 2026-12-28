package store_test

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// Migration 0020: of the submissions of one email, one is alive or was sent.

func onceAccount(t *testing.T) (*store.Store, *sql.DB, int64) {
	t.Helper()
	dsn := freshDatabase(t)
	migrateDSN(t, dsn)
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	s, err := store.Open(context.Background(), store.Config{DSN: dsn, MaxConns: 12, AnalyticMaxConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, db, oldAccount(t, db)
}

func enqueueAs(s *store.Store, accountID, emailID int64, messageID string) (store.SendIntent, error) {
	return s.EnqueueSendIntent(context.Background(), accountID, emailID, messageID, nil, time.Now().Add(time.Hour))
}

func enqueue(s *store.Store, accountID, emailID int64, at time.Time) (store.SendIntent, error) {
	return s.EnqueueSendIntent(context.Background(), accountID, emailID, fmt.Sprintf("%d@example.test", emailID), nil, at)
}

func TestAnEmailIsSubmittedOnceHoweverManyAskAtTheSameTime(t *testing.T) {
	s, _, accountID := onceAccount(t)
	const requests = 10
	var (
		start  = make(chan struct{})
		wg     sync.WaitGroup
		mu     sync.Mutex
		taken  []int64
		others []int64
	)
	for range requests {
		wg.Add(1)
		go func() {
			defer wg.Done()
			<-start
			in, err := enqueue(s, accountID, 7, time.Now().Add(time.Hour))
			mu.Lock()
			defer mu.Unlock()
			var already *store.AlreadySubmittedError
			switch {
			case err == nil:
				taken = append(taken, in.ID)
			case errors.As(err, &already):
				others = append(others, already.IntentID)
			default:
				t.Errorf("enqueue: %v", err)
			}
		}()
	}
	close(start)
	wg.Wait()
	if len(taken) != 1 || len(others) != requests-1 {
		t.Fatalf("%d taken and %d refused, want 1 and %d", len(taken), len(others), requests-1)
	}
	for _, id := range others {
		if id != taken[0] {
			t.Errorf("a refusal names submission %d, want %d", id, taken[0])
		}
	}
	// Another email, and the same number in another account, are other mail.
	if _, err := enqueue(s, accountID, 8, time.Now()); err != nil {
		t.Errorf("another email: %v", err)
	}
	other, err := s.CreateAccount(context.Background(), store.Account{Email: "other@example.test", IMAPHost: "dovecot.internal", IMAPPort: 143})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := enqueue(s, other.ID, 7, time.Now()); err != nil {
		t.Errorf("another account: %v", err)
	}
}

// The same message under another email id: made again by a client whose own memory
// went back to before it was sent.
func TestAMessageIsSubmittedOnceUnderAnyEmail(t *testing.T) {
	s, _, accountID := onceAccount(t)
	ctx := context.Background()
	first, err := enqueueAs(s, accountID, 1, "one@example.test")
	if err != nil {
		t.Fatal(err)
	}
	var already *store.AlreadySubmittedError
	if _, err := enqueueAs(s, accountID, 2, "one@example.test"); !errors.As(err, &already) || already.IntentID != first.ID {
		t.Fatalf("the same Message-ID under another email = %v, want a refusal that names %d", err, first.ID)
	}

	// The email's own one comes first in the answer, when each has another.
	second, err := enqueueAs(s, accountID, 2, "two@example.test")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := enqueueAs(s, accountID, 2, "one@example.test"); !errors.As(err, &already) || already.IntentID != second.ID {
		t.Errorf("both taken = %v, want a refusal that names %d", err, second.ID)
	}

	// None is not one that repeats.
	for email := int64(10); email < 13; email++ {
		if _, err := enqueueAs(s, accountID, email, ""); err != nil {
			t.Errorf("without a Message-ID: %v", err)
		}
	}

	// Called back, the message may be made and submitted again.
	if _, err := s.CancelSendIntent(ctx, accountID, first.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := enqueueAs(s, accountID, 3, "one@example.test"); err != nil {
		t.Errorf("after canceling the first: %v", err)
	}
	// Another person's mail is another person's.
	other, err := s.CreateAccount(ctx, store.Account{Email: "bea@example.test", IMAPHost: "dovecot.internal", IMAPPort: 143})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := enqueueAs(s, other.ID, 1, "one@example.test"); err != nil {
		t.Errorf("another account: %v", err)
	}
}

// The refusal names a submission always, also when the one that kept this out is
// canceled at the same moment: then there is nothing to refuse for.
func TestARefusalAlwaysNamesASubmission(t *testing.T) {
	s, _, accountID := onceAccount(t)
	ctx := context.Background()
	stop := make(chan struct{})
	var wg sync.WaitGroup
	for range 4 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-stop:
					return
				default:
				}
				in, err := enqueue(s, accountID, 7, time.Now().Add(time.Hour))
				var already *store.AlreadySubmittedError
				switch {
				case err == nil:
					if _, err := s.CancelSendIntent(ctx, accountID, in.ID); err != nil {
						t.Errorf("cancel: %v", err)
					}
				case errors.As(err, &already):
					if already.IntentID == 0 {
						t.Error("a refusal that names nothing")
					}
				default:
					t.Logf("enqueue: %v", err)
				}
			}
		}()
	}
	time.Sleep(2 * time.Second)
	close(stop)
	wg.Wait()
}

// What may be submitted again is what never left.
func TestWhatNeverLeftCanBeSubmittedAgain(t *testing.T) {
	s, db, accountID := onceAccount(t)
	ctx := context.Background()
	for name, c := range map[string]struct {
		end   func(id int64) error
		again bool
	}{
		"canceled":  {func(id int64) error { _, err := s.CancelSendIntent(ctx, accountID, id); return err }, true},
		"destroyed": {func(id int64) error { _, err := s.DestroySendIntent(ctx, accountID, id); return err }, true},
		"refused": {func(id int64) error {
			_, err := db.ExecContext(ctx, `UPDATE intents SET state = 'failed' WHERE id = $1`, id)
			return err
		}, true},
		"waiting": {func(int64) error { return nil }, false},
		"being sent": {func(int64) error {
			_, err := s.ClaimDueSendIntents(ctx, accountID, 10)
			return err
		}, false},
		"sent": {func(id int64) error {
			if err := s.MarkSendIntentAccepted(ctx, id, "250 ok"); err != nil {
				return err
			}
			return s.CompleteIntent(ctx, id)
		}, false},
		"sent, and its record thrown away": {func(id int64) error {
			if err := s.MarkSendIntentAccepted(ctx, id, "250 ok"); err != nil {
				return err
			}
			_, err := s.DestroySendIntent(ctx, accountID, id)
			return err
		}, false},
		// Whatever the state says, the mail server took it.
		"accepted and then failed": {func(id int64) error {
			_, err := db.ExecContext(ctx, `UPDATE intents SET state = 'failed', accepted_at = now() WHERE id = $1`, id)
			return err
		}, false},
	} {
		t.Run(name, func(t *testing.T) {
			email := time.Now().UnixNano()
			first, err := enqueue(s, accountID, email, time.Now().Add(-time.Second))
			if err != nil {
				t.Fatal(err)
			}
			if err := c.end(first.ID); err != nil {
				t.Fatal(err)
			}
			_, err = enqueue(s, accountID, email, time.Now().Add(time.Hour))
			var already *store.AlreadySubmittedError
			switch {
			case c.again && err != nil:
				t.Errorf("a second one was refused: %v", err)
			case !c.again && !errors.As(err, &already):
				t.Errorf("a second one: %v, want a refusal", err)
			case !c.again && already.IntentID != first.ID:
				t.Errorf("the refusal names %d, want %d", already.IntentID, first.ID)
			}
		})
	}
}

// An installation may hold emails that were submitted twice. The migration runs
// when the daemon starts: it cannot fail on them, nor change what they say.
func TestMigration20TakesADatabaseThatHasRepeatedOnes(t *testing.T) {
	s, db, accountID := onceAccount(t)
	ctx := context.Background()
	if err := store.MigrateDownTo(ctx, db, 19); err != nil {
		t.Fatal(err)
	}
	message := "m@example.test"
	old := func(email int64, state string, accepted bool) (id int64) {
		t.Helper()
		if err := db.QueryRowContext(ctx, `
			INSERT INTO intents (account_id, kind, email_id, message_rfc_id, state, accepted_at, not_before)
			VALUES ($1, 'send', $2, $5, $3, CASE WHEN $4 THEN now() END, now() + interval '1 day') RETURNING id`,
			accountID, email, state, accepted, message).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id
	}
	waiting := old(1, "queued", false)
	sent := old(1, "done", true)
	old(1, "done", true)
	old(2, "queued", false)
	old(2, "queued", false)
	old(3, "canceled", false)
	old(3, "failed", false)
	// One message under two emails, and one that says no Message-ID.
	message = "twice@example.test"
	twice := old(4, "done", true)
	old(5, "done", true)
	message = ""
	old(6, "done", true)
	old(7, "done", true)
	if _, err := db.ExecContext(ctx, `INSERT INTO intents (account_id, kind) VALUES ($1, 'flag'), ($1, 'flag')`, accountID); err != nil {
		t.Fatal(err)
	}
	states := func() (out string) {
		t.Helper()
		if err := db.QueryRowContext(ctx, `
			SELECT string_agg(id || ' ' || state || ' ' || not_before || ' ' || updated_at || ' ' || COALESCE(accepted_at::text, '-'), ',' ORDER BY id)
			  FROM intents`).Scan(&out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	before := states()
	if err := store.Migrate(ctx, db); err != nil {
		t.Fatalf("the migration does not take this database: %v", err)
	}
	if after := states(); after != before {
		t.Errorf("the migration changed the submissions:\n%s\n%s", before, after)
	}

	var already *store.AlreadySubmittedError
	if _, err := enqueue(s, accountID, 1, time.Now()); !errors.As(err, &already) || already.IntentID != sent {
		t.Errorf("a third one of a sent email = %v, want a refusal that names %d", err, sent)
	}
	// Calling back the extra one frees nothing: the email was sent.
	if _, err := s.CancelSendIntent(ctx, accountID, waiting); err != nil {
		t.Fatal(err)
	}
	if _, err := enqueue(s, accountID, 1, time.Now()); !errors.As(err, &already) {
		t.Errorf("after canceling the extra one = %v, want a refusal", err)
	}
	if _, err := enqueue(s, accountID, 2, time.Now()); !errors.As(err, &already) {
		t.Errorf("a third one of a waiting email = %v, want a refusal", err)
	}
	if _, err := enqueueAs(s, accountID, 9, "twice@example.test"); !errors.As(err, &already) || already.IntentID != twice {
		t.Errorf("a third one of a sent message = %v, want a refusal that names %d", err, twice)
	}
	// The second email is guarded by its id, although its message was the extra one.
	if _, err := enqueueAs(s, accountID, 5, "new@example.test"); !errors.As(err, &already) {
		t.Errorf("a second one of the other email = %v, want a refusal", err)
	}
	if _, err := enqueue(s, accountID, 3, time.Now()); err != nil {
		t.Errorf("an email that never left = %v", err)
	}
}

// Whether it has a date is written when it is made. A retry changes when it goes,
// and not that.
func TestASubmissionSaysWhetherItIsScheduled(t *testing.T) {
	s, db, accountID := onceAccount(t)
	ctx := context.Background()
	later := time.Now().Add(20 * time.Minute)
	for i, c := range []struct {
		after time.Duration
		want  bool
	}{{0, false}, {10 * time.Second, false}, {store.LongestUndoWindow, false}, {time.Minute, true}, {24 * time.Hour, true}} {
		in, err := enqueue(s, accountID, int64(i+1), time.Now().Add(c.after))
		if err != nil {
			t.Fatal(err)
		}
		if err := s.FailIntent(ctx, in.ID, "a 4xx", &later); err != nil {
			t.Fatal(err)
		}
		again, err := s.GetSendIntent(ctx, accountID, in.ID)
		if err != nil {
			t.Fatal(err)
		}
		if in.Scheduled != c.want || again.Scheduled != c.want {
			t.Errorf("released after %s: scheduled = %t, and %t after a retry; want %t", c.after, in.Scheduled, again.Scheduled, c.want)
		}
	}

	// What was waiting before the column existed is told apart by the old rule.
	if err := store.MigrateDownTo(ctx, db, 22); err != nil {
		t.Fatal(err)
	}
	var ids [3]int64
	for i, c := range []struct{ state, after string }{{"queued", "1 day"}, {"queued", "10 seconds"}, {"done", "1 day"}} {
		if err := db.QueryRowContext(ctx, `
			INSERT INTO intents (account_id, kind, email_id, state, not_before)
			VALUES ($1, 'send', $2, $3, now() + $4::text::interval) RETURNING id`,
			accountID, 100+i, c.state, c.after).Scan(&ids[i]); err != nil {
			t.Fatal(err)
		}
	}
	if err := store.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	for i, want := range []bool{true, false, false} {
		in, err := s.GetSendIntent(ctx, accountID, ids[i])
		if err != nil || in.Scheduled != want {
			t.Errorf("after the migration, number %d: scheduled = %t, %v; want %t", i, in.Scheduled, err, want)
		}
	}
}

func TestPendingSubmissionsAreFoundUnderAnyNumberOfSentOnes(t *testing.T) {
	s, db, accountID := onceAccount(t)
	ctx := context.Background()
	scheduled, err := enqueue(s, accountID, 1, time.Now().Add(24*time.Hour))
	if err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO intents (account_id, kind, email_id, state, accepted_at)
		SELECT $1, 'send', 100 + n, 'done', now() FROM generate_series(1, 600) n`, accountID); err != nil {
		t.Fatal(err)
	}
	pending, err := s.ListPendingSendIntents(ctx, accountID, 500)
	if err != nil || len(pending) != 1 || pending[0].ID != scheduled.ID {
		t.Fatalf("pending = %d rows, %v; want the scheduled one", len(pending), err)
	}
	if _, err := s.DestroySendIntent(ctx, accountID, scheduled.ID); err != nil {
		t.Fatal(err)
	}
	if pending, err := s.ListPendingSendIntents(ctx, accountID, 500); err != nil || len(pending) != 0 {
		t.Errorf("pending after destroying it = %d rows, %v", len(pending), err)
	}
}
