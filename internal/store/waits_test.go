package store_test

import (
	"errors"
	"net/url"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/store"
)

// other is somebody else's transaction, that holds what it takes until it ends.
type other struct {
	t  *testing.T
	tx pgx.Tx
}

func somebodyElse(t *testing.T, s *store.Store) other {
	t.Helper()
	tx, err := s.Pool().Begin(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = tx.Rollback(t.Context()) })
	return other{t, tx}
}

func (o other) takes(sql string, args ...any) {
	o.t.Helper()
	if _, err := o.tx.Exec(o.t.Context(), sql, args...); err != nil {
		o.t.Fatal(err)
	}
}

// waiting returns once n sessions of this database wait for a lock.
func waiting(t *testing.T, s *store.Store, n int) {
	t.Helper()
	for range 200 {
		var got int
		if err := s.Pool().QueryRow(t.Context(), `
			SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&got); err != nil {
			t.Fatal(err)
		}
		if got >= n {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("nobody waits")
}

// A folder that gets other numbers is not held whole meanwhile.
func TestDetachingAFolderIsDoneInParts(t *testing.T) {
	s := freshStore(t)
	acct := newAccount(t, s)
	mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
	ids := insertN(t, s, acct.ID, mbox.ID, 1100, "many")

	o := somebodyElse(t, s)
	o.takes(`SELECT 1 FROM message_state WHERE message_id = $1 FOR UPDATE`, ids[len(ids)-1])
	done := make(chan error, 1)
	go func() { done <- s.DetachMailbox(t.Context(), mbox.ID) }()
	waiting(t, s, 1)
	var free int
	if err := s.Pool().QueryRow(t.Context(), `
		SELECT count(*) FROM (SELECT 1 FROM message_state WHERE mailbox_id = $1 FOR UPDATE SKIP LOCKED) x`, mbox.ID).Scan(&free); err != nil {
		t.Fatal(err)
	}
	if free < 1000 {
		t.Errorf("while one message is waited for, %d of the others can be written", free)
	}
	if err := o.tx.Commit(t.Context()); err != nil {
		t.Fatal(err)
	}
	if err := <-done; err != nil {
		t.Fatal(err)
	}
	var left int
	if err := s.Pool().QueryRow(t.Context(), `
		SELECT count(*) FROM message_state WHERE mailbox_id = $1 AND uidvalidity <> 0`, mbox.ID).Scan(&left); err != nil || left != 0 {
		t.Errorf("%d messages keep their number, %v", left, err)
	}
	if m, err := s.GetMailbox(t.Context(), mbox.ID); err != nil || m.UIDValidity != nil {
		t.Errorf("the folder is %+v, %v", m, err)
	}
}

// PostgreSQL breaks a cycle of waits by failing one of them. If that one is ours,
// it is done again: a conversation would stay in pieces, and nobody would try the
// deletion of an account a second time.
func TestAVictimOfADeadlockTriesAgain(t *testing.T) {
	// Who looks for a cycle and finds one is the victim, and each session looks
	// once, deadlock_timeout after it began to wait. Ours looks when the other one
	// has surely come, and the other one much later.
	patient := func(t *testing.T) *store.Store {
		t.Helper()
		dsn, err := url.Parse(freshDatabase(t))
		if err != nil {
			t.Fatal(err)
		}
		q := dsn.Query()
		q.Set("deadlock_timeout", "3s")
		dsn.RawQuery = q.Encode()
		return storeOn(t, dsn.String())
	}
	cycle := func(t *testing.T, s *store.Store, message int64, ours func() error) {
		t.Helper()
		o := somebodyElse(t, s)
		o.takes(`SET LOCAL deadlock_timeout = '1min'`)
		o.takes(`SELECT 1 FROM messages WHERE id = $1 FOR UPDATE`, message)
		done := make(chan error, 1)
		go func() { done <- ours() }()
		waiting(t, s, 1)
		// It returns when ours has lost. The table and not the row that ours has:
		// who waits for a row can find it taken again by ours, that comes back at
		// once, and for a table they stand in line.
		o.takes(`LOCK TABLE messages IN SHARE MODE`)
		if err := o.tx.Commit(t.Context()); err != nil {
			t.Fatal(err)
		}
		if err := <-done; err != nil {
			t.Fatal(err)
		}
	}
	t.Run("threading", func(t *testing.T) {
		s := patient(t)
		acct := newAccount(t, s)
		mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
		ids := insertN(t, s, acct.ID, mbox.ID, 3, "talk")
		if _, err := s.Pool().Exec(t.Context(), `UPDATE messages SET message_id = 'root@example.test' WHERE id = $1`, ids[0]); err != nil {
			t.Fatal(err)
		}
		reply := store.ThreadCandidate{References: []string{"root@example.test"}}
		cycle(t, s, ids[2], func() error {
			_, err := s.AssignThreads(t.Context(), acct.ID, ids[1:], []store.ThreadCandidate{reply, reply})
			return err
		})
		var threads int
		if err := s.Pool().QueryRow(t.Context(), `SELECT count(DISTINCT thread_id) FROM messages WHERE account_id = $1`, acct.ID).Scan(&threads); err != nil || threads != 1 {
			t.Errorf("the conversation is in %d, %v", threads, err)
		}
	})
	t.Run("deleting an account", func(t *testing.T) {
		s := patient(t)
		acct := newAccount(t, s)
		mbox := seedMailbox(t, s, acct.ID, "INBOX", store.RoleInbox)
		ids := insertN(t, s, acct.ID, mbox.ID, 1, "mail")
		cycle(t, s, ids[0], func() error {
			return s.DeleteAccount(t.Context(), acct.ID, time.Now())
		})
		if _, err := s.GetAccount(t.Context(), acct.ID); !errors.Is(err, store.ErrNotFound) {
			t.Errorf("the account is still there: %v", err)
		}
	})
}
