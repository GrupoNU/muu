package store_test

import (
	"context"
	"database/sql"
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// Migration 0027 gives every stored keyword one spelling, and touches nothing that
// had it already.
func TestMigrationFoldsKeywords(t *testing.T) {
	ctx := context.Background()
	dsn := freshDatabase(t)
	migrateDSN(t, dsn)
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = db.Close() }()
	if err := store.MigrateDownTo(ctx, db, 26); err != nil {
		t.Fatal(err)
	}
	s, err := store.Open(ctx, store.Config{DSN: dsn, MaxConns: 2, AnalyticMaxConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	account := oldAccount(t, db)
	var inbox int64
	if err := db.QueryRowContext(ctx, `INSERT INTO mailboxes (account_id, name, uidvalidity) VALUES ($1, 'INBOX', 1) RETURNING id`, account).Scan(&inbox); err != nil {
		t.Fatal(err)
	}
	cases := []struct{ before, after []string }{
		{[]string{"$label:Clients", "$label:clients"}, []string{"$label:clients"}},
		{[]string{"NonJunk", "$label:Ñandú"}, []string{"$label:ñandú", "nonjunk"}},
		{[]string{"$label:work"}, []string{"$label:work"}},
		{nil, nil},
	}
	ids := make([]int64, len(cases))
	seqs := make([]int64, len(cases))
	for i, c := range cases {
		inserted, err := s.InsertMessages(ctx, []store.NewMessage{{
			Message: store.Message{AccountID: account, RawSHA256: seedBlob(t, s, fmt.Sprintf("keywords %d", i)), RawSize: 1, Date: time.Now()},
			State:   store.MessageState{AccountID: account, MailboxID: inbox, UID: int64(i + 1), UIDValidity: 1, Keywords: c.before},
		}})
		if err != nil {
			t.Fatal(err)
		}
		id := inserted[0]
		ids[i] = id
		if err := db.QueryRowContext(ctx, `SELECT changed_seq FROM message_state WHERE message_id = $1`, id).Scan(&seqs[i]); err != nil {
			t.Fatal(err)
		}
	}
	migrateDSN(t, dsn)
	for i, c := range cases {
		st, err := s.GetMessageState(ctx, ids[i])
		if err != nil {
			t.Fatal(err)
		}
		slices.Sort(st.Keywords)
		if !slices.Equal(st.Keywords, c.after) {
			t.Errorf("%v became %v, want %v", c.before, st.Keywords, c.after)
		}
		var seq int64
		if err := db.QueryRowContext(ctx, `SELECT changed_seq FROM message_state WHERE message_id = $1`, ids[i]).Scan(&seq); err != nil {
			t.Fatal(err)
		}
		if changed := seq != seqs[i]; changed != !slices.Equal(c.before, c.after) {
			t.Errorf("%v: changed = %v", c.before, changed)
		}
	}
}
