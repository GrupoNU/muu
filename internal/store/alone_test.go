package store_test

import (
	"context"
	"database/sql"
	"slices"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

// Filters without words over an account of 100,000 messages, and over one where they
// pass by the tens of thousands. The first asks for the few that pass without reading
// the account, the second for a page of the many without sorting them all: a plan that
// is right for one is twenty times slower than it should be for the other.
func TestFiltersAloneOverALargeAccount(t *testing.T) {
	if testing.Short() {
		t.Skip("it writes 200,000 messages")
	}
	ctx := context.Background()
	dsn := freshDatabase(t)
	migrateDSN(t, dsn)
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	s, err := store.Open(ctx, store.Config{DSN: dsn, MaxConns: 4, AnalyticMaxConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)

	few, many := newAccount(t, s), newAccount(t, s)
	fewBox, fewJunk := seedMailbox(t, s, few.ID, "INBOX", store.RoleInbox), seedMailbox(t, s, few.ID, "Junk", store.RoleJunk)
	manyBox := seedMailbox(t, s, many.ID, "INBOX", store.RoleInbox)
	seedBlob(t, s, "one body for all of them")
	conn, err := db.Conn(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = conn.Close() }()
	seed := func(query string, args ...any) {
		t.Helper()
		if _, err := conn.ExecContext(ctx, query, args...); err != nil {
			t.Fatal(err)
		}
	}
	// The triggers number each change for the clients, and nobody listens here.
	seed(`SET session_replication_role = replica`)
	// The two accounts receive at the same time, and their rows are beside each other. Of
	// the second nothing was ever read, except its newest 5,000.
	seed(`INSERT INTO messages (account_id, raw_sha256, raw_size, message_id, date, internal_date, has_attachments, body_text, thread_id)
	      SELECT CASE WHEN i % 2 = 0 THEN $1::bigint ELSE $2::bigint END, (SELECT sha256 FROM blobs LIMIT 1), 1000, 'm' || i,
	             d, d, CASE WHEN i % 2 = 0 THEN i % 14 = 0 ELSE i % 20001 = 1 END, repeat('texto ', 40), i / 6
	        FROM generate_series(0, 199999) i, LATERAL (SELECT '2026-12-30'::timestamptz - make_interval(mins => i) AS d) x
	       ORDER BY i DESC`, few.ID, many.ID)
	seed(`INSERT INTO message_state (message_id, account_id, mailbox_id, uid, uidvalidity, flags)
	      SELECT m.id, m.account_id,
	             CASE WHEN m.account_id = $1 THEN $4::bigint WHEN i % 10 = 0 THEN $3::bigint ELSE $2::bigint END, m.id, 1,
	             CASE WHEN m.account_id = $1 THEN (CASE WHEN i < 10000 THEN 5 ELSE 4 END)
	                  ELSE (CASE WHEN i % 300 = 2 THEN 0 ELSE 1 END) + (CASE WHEN i % 1000 = 4 THEN 4 ELSE 0 END) END
	        FROM messages m, LATERAL (SELECT substr(m.message_id, 2)::int AS i) x`, many.ID, fewBox.ID, fewJunk.ID, manyBox.ID)
	settleForThePlanner(t, s)

	yes, no := true, false
	june := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	filters := []struct {
		name  string
		query store.CollapsedQuery
		where string
	}{
		{"unread", store.CollapsedQuery{UnreadOnly: true}, `ms.flags & 1 = 0`},
		{"starred", store.CollapsedQuery{Narrow: store.Narrowing{FlagsAll: store.FlagFlagged}}, `ms.flags & 4 = 4`},
		{"attachment", store.CollapsedQuery{Narrow: store.Narrowing{HasAttachment: &yes}}, `m.has_attachments`},
		{"no attachment", store.CollapsedQuery{Narrow: store.Narrowing{HasAttachment: &no}}, `NOT m.has_attachments`},
		{"unread with an attachment", store.CollapsedQuery{UnreadOnly: true, Narrow: store.Narrowing{HasAttachment: &yes}}, `ms.flags & 1 = 0 AND m.has_attachments`},
		{"unread and starred", store.CollapsedQuery{UnreadOnly: true, Narrow: store.Narrowing{FlagsAll: store.FlagFlagged}}, `ms.flags & 5 = 4`},
		{"before June", store.CollapsedQuery{Until: &june}, `m.internal_date < '2026-06-01Z'`},
	}
	for _, account := range []struct {
		name string
		id   int64
	}{{"few pass", few.ID}, {"nearly all pass", many.ID}} {
		for _, f := range filters {
			t.Run(account.name+"/"+f.name, func(t *testing.T) {
				q := f.query
				q.AccountID, q.Limit = account.id, 50
				q.Narrow.ExcludeMailboxIDs = []int64{fewJunk.ID}
				var got []int64
				for page := range 3 {
					began := time.Now()
					result, err := s.ListCollapsedMessages(ctx, q)
					took := time.Since(began)
					if err != nil {
						t.Fatal(err)
					}
					t.Logf("page %d: %d conversations in %v", page+1, len(result.Rows), took)
					// A canary: the wrong way takes 0.7 to 2 s, and every time. A machine that
					// is busy with something else is slow once.
					for range 3 {
						if took <= 400*time.Millisecond {
							break
						}
						began := time.Now()
						if _, err := s.ListCollapsedMessages(ctx, q); err != nil {
							t.Fatal(err)
						}
						took = min(took, time.Since(began))
					}
					if took > 400*time.Millisecond {
						t.Errorf("page %d takes %v at best", page+1, took)
					}
					for _, r := range result.Rows {
						got = append(got, r.MessageID)
					}
					if result.NextCursor == nil {
						break
					}
					if page == 0 {
						// The page is cut at 50 and the window goes on: only the first is compared.
						q.After = result.NextCursor
						continue
					}
					q.After = result.NextCursor
				}

				rows, err := db.QueryContext(ctx, `
					SELECT id FROM (
					  SELECT DISTINCT ON (m.thread_id) m.id, m.internal_date AS d
					    FROM messages m JOIN message_state ms ON ms.message_id = m.id
					   WHERE m.account_id = $1 AND ms.mailbox_id <> $2 AND `+f.where+`
					   ORDER BY m.thread_id, m.internal_date DESC, m.id DESC) x
					 ORDER BY d DESC, id DESC LIMIT 50`, account.id, fewJunk.ID)
				if err != nil {
					t.Fatal(err)
				}
				defer func() { _ = rows.Close() }()
				var want []int64
				for rows.Next() {
					var id int64
					if err := rows.Scan(&id); err != nil {
						t.Fatal(err)
					}
					want = append(want, id)
				}
				if err := rows.Err(); err != nil {
					t.Fatal(err)
				}
				if first := got[:min(50, len(got))]; !slices.Equal(first, want) {
					t.Errorf("the first page has %d conversations and is not the %d newest", len(first), len(want))
				}
				seen := map[int64]bool{}
				for _, id := range got {
					if seen[id] {
						t.Errorf("message %d came twice", id)
					}
					seen[id] = true
				}

				list := store.AccountListQuery{AccountID: account.id, UnreadOnly: q.UnreadOnly, Until: q.Until, Narrow: q.Narrow, Limit: 50}
				plain, err := s.ListAccountMessages(ctx, list)
				if err != nil {
					t.Fatal(err)
				}
				if len(want) > 0 && (len(plain) == 0 || plain[0].MessageID != want[0]) {
					t.Errorf("without conversations the newest is not the same")
				}
			})
		}
	}
}
