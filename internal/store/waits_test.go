package store_test

import (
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
