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
	old := func(email int64, state string, accepted bool) (id int64) {
		t.Helper()
		if err := db.QueryRowContext(ctx, `
			INSERT INTO intents (account_id, kind, email_id, message_rfc_id, state, accepted_at, not_before)
			VALUES ($1, 'send', $2, 'm@example.test', $3, CASE WHEN $4 THEN now() END, now() + interval '1 day') RETURNING id`,
			accountID, email, state, accepted).Scan(&id); err != nil {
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
	if _, err := enqueue(s, accountID, 3, time.Now()); err != nil {
		t.Errorf("an email that never left = %v", err)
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
