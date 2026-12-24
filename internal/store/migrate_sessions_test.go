package store_test

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// Migration 0018 (one table of sessions) runs once, at startup, on
// installations whose portals have people signed in. These tests take a
// database at 0017 with such sessions in it through the migration and back.

const beforeSessions = 17

// atMigration17 returns a database of the test's own at 0017, with one account.
func atMigration17(t *testing.T) (db *sql.DB, s *store.Store, accountID int64) {
	t.Helper()
	dsn := freshDatabase(t)
	migrateDSN(t, dsn)
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	s, err = store.Open(context.Background(), store.Config{DSN: dsn, MaxConns: 4, AnalyticMaxConns: 1})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	if err := store.MigrateDownTo(context.Background(), db, beforeSessions); err != nil {
		t.Fatalf("down to %d: %v", beforeSessions, err)
	}
	accountID = oldAccount(t, db)
	return db, s, accountID
}

func oldAccount(t *testing.T, db *sql.DB) (id int64) {
	t.Helper()
	email := fmt.Sprintf("m18-%d@example.test", time.Now().UnixNano())
	if err := db.QueryRowContext(context.Background(),
		`INSERT INTO accounts (email, imap_host) VALUES ($1, 'dovecot.internal') RETURNING id`, email).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

// oldSession writes a session as the released daemon does.
func oldSession(t *testing.T, db *sql.DB, accountID int64, expires time.Time, revoked *time.Time) (id int64, hash []byte) {
	t.Helper()
	hash = hashOf(t)
	if err := db.QueryRowContext(context.Background(), `
		INSERT INTO delegated_sessions (token_hash, account_id, issuer, created_at, expires_at, absolute_expires_at, revoked_at)
		VALUES ($1, $2, 'https://id.example.test', now(), $3, $3::timestamptz + interval '1 day', $4) RETURNING id`,
		hash, accountID, expires, revoked).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id, hash
}

// shapeOf describes a table as the catalog sees it: columns, constraints and
// indexes, names included.
func shapeOf(t *testing.T, db *sql.DB, table string) string {
	t.Helper()
	rows, err := db.QueryContext(context.Background(), `
		SELECT 'column ' || attname || ' ' || format_type(atttypid, atttypmod) || ' notnull=' || attnotnull
		       || ' identity=' || attidentity::text || ' default=' || COALESCE(pg_get_expr(adbin, adrelid), '')
		  FROM pg_attribute LEFT JOIN pg_attrdef ON adrelid = attrelid AND adnum = attnum
		 WHERE attrelid = $1::text::regclass AND attnum > 0 AND NOT attisdropped
		UNION ALL
		SELECT 'constraint ' || conname || ' ' || pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid = $1::text::regclass
		UNION ALL
		SELECT 'index ' || indexdef FROM pg_indexes WHERE tablename = $1::text
		UNION ALL
		SELECT 'sequence ' || pg_get_serial_sequence($1::text, 'id')
		ORDER BY 1`, table)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var line string
		if err := rows.Scan(&line); err != nil {
			t.Fatal(err)
		}
		out = append(out, line)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	return strings.Join(out, "\n")
}

func TestMigrationKeepsLiveDelegatedSessions(t *testing.T) {
	db, s, account := atMigration17(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	live, liveHash := oldSession(t, db, account, now.Add(time.Hour), nil)
	_, revokedHash := oldSession(t, db, account, now.Add(time.Hour), &now)
	_, expiredHash := oldSession(t, db, account, now.Add(-time.Hour), nil)

	if err := store.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	got, err := s.GetDelegatedSession(ctx, liveHash)
	if err != nil {
		t.Fatalf("the live session was lost: %v", err)
	}
	if got.ID != live || got.AccountID != account || got.Issuer != "https://id.example.test" || got.RevokedAt != nil ||
		!got.ExpiresAt.Equal(now.Add(time.Hour)) || !got.AbsoluteExpiresAt.Equal(now.Add(25*time.Hour)) {
		t.Errorf("the live session changed: %+v", got)
	}
	if got.Kind != session.KindDelegated || got.Authn != store.AuthnDelegated || got.Host != "" ||
		!slices.Equal(got.Scopes, []string{session.ScopeMail}) {
		t.Errorf("the live session was filled in wrong: %+v", got)
	}
	ids := map[string]bool{}
	for _, h := range [][]byte{liveHash, revokedHash, expiredHash} {
		sess, err := s.GetDelegatedSession(ctx, h)
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(sess.PublicID, "ss_") || len(sess.PublicID) != 25 || strings.ContainsAny(sess.PublicID, "+/=") {
			t.Errorf("public id %q is not ss_ + 22 base64url characters", sess.PublicID)
		}
		ids[sess.PublicID] = true
	}
	if len(ids) != 3 {
		t.Errorf("public ids repeat: %v", ids)
	}
	// It goes on as before: renewed, used and revoked by the code that will
	// serve it.
	if _, err := s.RenewDelegatedSession(ctx, live, renewalOf(t, got), now.Add(time.Minute)); err != nil {
		t.Error(err)
	}
	if n, err := s.RevokeSessions(ctx, store.SessionFilter{AccountID: account}, session.ReasonAccountSuspended, false, now); err != nil || n != 2 {
		t.Errorf("revoked %d, %v; want the live one and its renewal", n, err)
	}
}

// Rolling back signs phones out and leaves the portal's people in, on exactly
// the schema the previous release was built against.
func TestMigrationDownWithDeviceSessions(t *testing.T) {
	db, s, account := atMigration17(t)
	ctx := context.Background()
	now := time.Now().UTC().Truncate(time.Microsecond)
	before := shapeOf(t, db, "delegated_sessions")
	live, liveHash := oldSession(t, db, account, now.Add(time.Hour), nil)

	if err := store.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	doomed, err := s.CreateAccount(ctx, store.Account{Email: fmt.Sprintf("m18-gone-%d@example.test", now.UnixNano()), IMAPHost: "dovecot.internal"})
	if err != nil {
		t.Fatal(err)
	}
	insertDevice(t, s, account, now)
	insertDevice(t, s, doomed.ID, now)
	insertDelegated(t, s, doomed.ID, now)
	newer := insertDelegated(t, s, account, now)
	if err := s.DeleteAccount(ctx, doomed.ID, time.Now()); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ExecContext(ctx, `
		INSERT INTO oauth_codes (code_hash, account_id, host, client_hash, redirect_uri, code_challenge, dpop_jkt, scopes, authn, created_at, expires_at, session_id)
		SELECT token_hash, $1, 'mail.example.test', token_hash, 'com.example.test:/cb', 'c', 'j', '{}', 'mailbox_password', now(), now(), id
		  FROM sessions WHERE kind = 'device' AND account_id = $1`, account); err != nil {
		t.Fatal(err)
	}

	if err := store.MigrateDownTo(ctx, db, beforeSessions); err != nil {
		t.Fatalf("down with device rows present: %v", err)
	}
	if after := shapeOf(t, db, "delegated_sessions"); after != before {
		t.Errorf("the schema did not come back.\nbefore:\n%s\n\nafter:\n%s", before, after)
	}
	var rows []int64
	list, err := db.QueryContext(ctx, `SELECT id FROM delegated_sessions ORDER BY id`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = list.Close() }()
	for list.Next() {
		var id int64
		if err := list.Scan(&id); err != nil {
			t.Fatal(err)
		}
		rows = append(rows, id)
	}
	if err := list.Err(); err != nil || !slices.Equal(rows, []int64{live, newer.ID}) {
		t.Errorf("rows after the rollback = %v (%v), want the two delegated ones %v", rows, err, []int64{live, newer.ID})
	}

	// And forward again.
	if err := store.Migrate(ctx, db); err != nil {
		t.Fatalf("up again: %v", err)
	}
	if got, err := s.GetDelegatedSession(ctx, liveHash); err != nil || got.RevokedAt != nil {
		t.Errorf("the live session after down and up: %+v, %v", got, err)
	}
}

// What the migration costs on a table far larger than any installation's, and
// what it locks while it runs. Run by hand:
//
//	MUU_BENCH_SESSIONS=100000 go test ./internal/store -run TestMigrationSessionsTiming -v
func TestMigrationSessionsTiming(t *testing.T) {
	n, _ := strconv.Atoi(os.Getenv("MUU_BENCH_SESSIONS"))
	if n == 0 {
		t.Skip("set MUU_BENCH_SESSIONS to the number of rows to measure")
	}
	db, s, account := atMigration17(t)
	ctx := context.Background()
	if _, err := db.ExecContext(ctx, `
		INSERT INTO delegated_sessions (token_hash, account_id, issuer, expires_at, absolute_expires_at, revoked_at)
		SELECT sha256(i::text::bytea), $1, 'https://id.example.test', now() + interval '1 hour', now() + interval '7 days',
		       CASE WHEN i % 4 = 0 THEN now() END
		  FROM generate_series(1, $2::int) i`, account, n); err != nil {
		t.Fatal(err)
	}
	size := func(table string) (b int64) {
		if err := db.QueryRowContext(ctx, `SELECT pg_total_relation_size($1::regclass)`, table).Scan(&b); err != nil {
			t.Fatal(err)
		}
		return b
	}
	before := size("delegated_sessions")
	start := time.Now()
	if err := store.Migrate(ctx, db); err != nil {
		t.Fatal(err)
	}
	up := time.Since(start)
	t.Logf("up: %d rows in %s, %d KiB to %d KiB", n, up, before/1024, size("sessions")/1024)
	for _, what := range []string{"purging nothing", "purging everything"} {
		at := time.Now()
		if what == "purging everything" {
			at = at.Add(365 * 24 * time.Hour)
			if _, err := db.ExecContext(ctx, `UPDATE sessions SET hook_done_at = now() WHERE revoked_at IS NOT NULL`); err != nil {
				t.Fatal(err)
			}
		}
		start = time.Now()
		purged, err := s.PurgeSessions(ctx, at, retention)
		if err != nil {
			t.Fatal(err)
		}
		t.Logf("%s: %d rows in %s", what, purged, time.Since(start))
	}
	start = time.Now()
	if err := store.MigrateDownTo(ctx, db, beforeSessions); err != nil {
		t.Fatal(err)
	}
	t.Logf("down: %s", time.Since(start))
}
