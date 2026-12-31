package store_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// A page of filters alone that does not end gives its connection back, and says that it
// was the time. Here it does not end because another session holds the table.
func TestAPageOfFiltersAloneHasATime(t *testing.T) {
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	dsn := freshDatabase(t)
	migrateDSN(t, dsn)
	s, err := store.Open(ctx, store.Config{DSN: dsn, MaxConns: 2, AnalyticMaxConns: 1, AnalyticStatementTimeout: 300 * time.Millisecond})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	account := newAccount(t, s)

	tx, err := s.Pool().Begin(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = tx.Rollback(context.Background()) }()
	if _, err := tx.Exec(ctx, `LOCK TABLE messages, message_state`); err != nil {
		t.Fatal(err)
	}
	yes := true
	for name, list := range map[string]func() error{
		"messages, counted": func() error {
			_, err := s.ListAccountMessages(ctx, store.AccountListQuery{AccountID: account.ID, UnreadOnly: true})
			return err
		},
		"messages, walked": func() error {
			_, err := s.ListAccountMessages(ctx, store.AccountListQuery{AccountID: account.ID, Narrow: store.Narrowing{HasAttachment: &yes}})
			return err
		},
		"conversations": func() error {
			_, err := s.ListCollapsedMessages(ctx, store.CollapsedQuery{AccountID: account.ID, UnreadOnly: true})
			return err
		},
		"conversations of a label": func() error {
			_, err := s.ListCollapsedMessages(ctx, store.CollapsedQuery{AccountID: account.ID, Keyword: "$label:work"})
			return err
		},
	} {
		start := time.Now()
		if err := list(); !errors.Is(err, context.DeadlineExceeded) {
			t.Errorf("%s: %v, want the time to be over", name, err)
		}
		if took := time.Since(start); took > 5*time.Second {
			t.Errorf("%s: it took %v", name, took)
		}
	}
	// PostgreSQL stopped as well: nobody is left waiting for the table.
	for {
		var waiting int
		if err := tx.QueryRow(ctx, `SELECT count(*) FROM pg_stat_activity
			WHERE datname = current_database() AND wait_event_type = 'Lock'`).Scan(&waiting); err != nil {
			t.Fatalf("somebody waits for the table still: %v", err)
		}
		if waiting == 0 {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
}
