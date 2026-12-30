package store

import (
	"context"
	"errors"
	"fmt"
	"math"
	"time"

	"github.com/jackc/pgx/v5"
)

// Exact changes (docs/specs/L2-exact-changes.md, migration 0021).
//
// Every change of an account has a number, given by the triggers of 0021 under a
// lock that lasts until the commit. So what is visible up to a number is all
// there will ever be up to it, and "after n" never misses anything.

// ChangeType is a JMAP type that announces /changes.
type ChangeType int

// The six of them.
const (
	EmailChanges ChangeType = iota
	MailboxChanges
	ThreadChanges
	SubmissionChanges
	IdentityChanges
	PrefsChanges
)

// ChangePosition is a place in the changes of an account: everything up to
// (Seq, ID) was told. One transaction has one number, so a page may end inside
// of it, and the id says where.
type ChangePosition struct {
	Seq int64
	ID  int64
}

// WholeChange is the ID of a position that is not inside of a number.
const WholeChange = math.MaxInt64

// Change is one object that changed, as it is now.
type Change struct {
	ID         int64
	CreatedSeq int64 // 0 when it is older than migration 0021
	ChangedSeq int64
	// RowSeq is the last change of something other than a folder's four counts
	// (RFC 8621 §2.2). For every other type it is ChangedSeq.
	RowSeq    int64
	Destroyed bool
}

// ChangeFeed is a page of changes and, from the same snapshot, the state of the
// account they are of.
type ChangeFeed struct {
	Epoch   string
	Now     int64 // the last number given
	Changes []Change
}

// changeFeeds is, for each type, its counter and the query of its changes:
// $1 the account, $2 and $3 the position, $4 how many.
//
// "changed_seq > 0" is always true after a position. It is there because the
// indexes are partial, and PostgreSQL uses one only if the query says so itself.
var changeFeeds = map[ChangeType]struct{ kind, query string }{
	EmailChanges: {"mail", `
		SELECT message_id AS id, created_seq, changed_seq, changed_seq AS row_seq, deleted_at IS NOT NULL AS destroyed
		  FROM message_state
		 WHERE account_id = $1 AND changed_seq > 0 AND (changed_seq, message_id) > ($2, $3)
		 ORDER BY changed_seq, message_id LIMIT $4`},
	MailboxChanges: {"mail", `
		SELECT mailbox_id AS id, created_seq, changed_seq, row_seq, destroyed
		  FROM mailbox_changes
		 WHERE account_id = $1 AND (changed_seq, mailbox_id) > ($2, $3)
		 ORDER BY changed_seq, mailbox_id LIMIT $4`},
	// A conversation is its live messages. That is asked here, and not kept,
	// because keeping it would mean counting on every delete.
	ThreadChanges: {"mail", `
		SELECT t.id, t.created_seq, t.changed_seq, t.changed_seq AS row_seq,
		       NOT EXISTS (SELECT 1 FROM messages m JOIN message_state ms ON ms.message_id = m.id
		                    WHERE m.thread_id IS NOT NULL AND m.account_id = $1 AND m.thread_id = t.id
		                      AND ms.deleted_at IS NULL) AS destroyed
		  FROM (SELECT thread_id AS id, created_seq, changed_seq
		          FROM thread_changes
		         WHERE account_id = $1 AND (changed_seq, thread_id) > ($2, $3)
		         ORDER BY changed_seq, thread_id LIMIT $4) t`},
	SubmissionChanges: {"submission", `
		SELECT id, created_seq, changed_seq, changed_seq AS row_seq, destroyed_at IS NOT NULL AS destroyed
		  FROM intents
		 WHERE account_id = $1 AND kind = 'send' AND changed_seq > 0 AND (changed_seq, id) > ($2, $3)
		 ORDER BY changed_seq, id LIMIT $4`},
	IdentityChanges: {"identity", `
		SELECT id, created_seq, changed_seq, changed_seq AS row_seq, false AS destroyed
		  FROM identities
		 WHERE account_id = $1 AND (changed_seq, id) > ($2, $3)
		 ORDER BY changed_seq, id LIMIT $4`},
	PrefsChanges: {"prefs", `
		SELECT account_id AS id, created_seq, changed_seq, changed_seq AS row_seq, false AS destroyed
		  FROM account_prefs
		 WHERE account_id = $1 AND (changed_seq, account_id) > ($2, $3)
		 ORDER BY changed_seq LIMIT $4`},
}

// changesNow reads the epoch and a counter. An account that is not there has
// changed nothing.
const changesNow = `
	SELECT e.epoch, coalesce((SELECT c.seq FROM change_counters c WHERE c.account_id = $1 AND c.kind = '%s'), 0) AS seq
	  FROM store_epoch e`

// ChangeState returns the epoch of the store and the last number given to a
// change of this type.
func (s *Store) ChangeState(ctx context.Context, accountID int64, typ ChangeType) (epoch string, seq int64, err error) {
	err = s.pool.QueryRow(ctx, fmt.Sprintf(changesNow, changeFeeds[typ].kind), accountID).Scan(&epoch, &seq)
	if err != nil {
		return "", 0, fmt.Errorf("reading the change state of account %d: %w", accountID, err)
	}
	return epoch, seq, nil
}

// ChangesSince returns what changed after a position, oldest change first, at
// most limit of them, and the state they lead to. It is one statement, which is
// one snapshot: a change is in both or in neither.
func (s *Store) ChangesSince(ctx context.Context, accountID int64, typ ChangeType, after ChangePosition, limit int) (ChangeFeed, error) {
	feed := changeFeeds[typ]
	rows, err := s.pool.Query(ctx, `
		WITH now AS MATERIALIZED (`+fmt.Sprintf(changesNow, feed.kind)+`)
		SELECT now.epoch, now.seq, f.id, f.created_seq, f.changed_seq, f.row_seq, f.destroyed
		  FROM now LEFT JOIN (`+feed.query+`) f ON true
		 ORDER BY f.changed_seq, f.id`, accountID, after.Seq, after.ID, limit)
	if err != nil {
		return ChangeFeed{}, fmt.Errorf("reading the changes of account %d: %w", accountID, err)
	}
	var (
		out                 ChangeFeed
		id, born, last, row *int64
		destroyed           *bool
	)
	_, err = pgx.ForEachRow(rows, []any{&out.Epoch, &out.Now, &id, &born, &last, &row, &destroyed}, func() error {
		if id != nil {
			out.Changes = append(out.Changes, Change{ID: *id, CreatedSeq: *born, ChangedSeq: *last, RowSeq: *row, Destroyed: *destroyed})
		}
		return nil
	})
	if err != nil {
		return ChangeFeed{}, fmt.Errorf("reading the changes of account %d: %w", accountID, err)
	}
	return out, nil
}

// changeRows is how many rows one transaction changes at most. The lock of the
// account lasts as long as it does, and somebody marking a message waits for it.
const changeRows = 500

// changeMail runs one statement that writes the mail of a folder, with the
// account's lock taken first. It is one round trip: a batch is a transaction of
// its own.
//
// The lock goes before the rows because the triggers take it after them. Two
// writers that held a row each and waited for the number would wait for ever.
func (s *Store) changeMail(ctx context.Context, mailboxID int64, stmt string, args ...any) (int64, error) {
	batch := &pgx.Batch{}
	batch.Queue(`SELECT muu_lock_changes(account_id) FROM mailboxes WHERE id = $1`, mailboxID)
	batch.Queue(stmt, args...)
	results := s.pool.SendBatch(ctx, batch)
	defer func() { _ = results.Close() }()
	if _, err := results.Exec(); err != nil {
		return 0, err
	}
	tag, err := results.Exec()
	if err != nil {
		return 0, err
	}
	return tag.RowsAffected(), results.Close()
}

// lockMessages takes the lock of the accounts that some messages are of: one, or
// several in order, so that two such calls cannot wait for each other. It goes
// first in the batch, and its result has to be read first.
const lockMessages = `
	SELECT muu_lock_changes(id)
	  FROM (SELECT DISTINCT account_id AS id FROM message_state WHERE message_id = ANY($1) ORDER BY 1) accounts`

// lockAccountMail is lockMail inside of a transaction, for one account.
func lockAccountMail(ctx context.Context, tx pgx.Tx, accountID int64) error {
	if _, err := tx.Exec(ctx, `SELECT muu_lock_changes($1)`, accountID); err != nil {
		return fmt.Errorf("taking the turn of account %d: %w", accountID, err)
	}
	return nil
}

// ---------------------------------------------------------------------------
// The epoch (§6 of the spec)
// ---------------------------------------------------------------------------

// Epoch is what the store knows of its own epoch.
type Epoch struct {
	Epoch     string
	Renewals  int64
	RenewedAt time.Time
	// Moved is true when the database is not the one the epoch began in.
	Moved bool
	// AccountsCreated only grows, whatever is deleted.
	AccountsCreated int64
	// LastID is the highest number any id has reached.
	LastID int64
}

// Epoch reads the store's epoch.
func (s *Store) Epoch(ctx context.Context) (Epoch, error) {
	var e Epoch
	err := s.pool.QueryRow(ctx, `
		SELECT epoch, renewals, renewed_at, identity <> muu_store_identity(), accounts_created, muu_last_id() FROM store_epoch`).
		Scan(&e.Epoch, &e.Renewals, &e.RenewedAt, &e.Moved, &e.AccountsCreated, &e.LastID)
	if errors.Is(err, pgx.ErrNoRows) {
		return Epoch{}, errors.New("the store has no epoch: SELECT muu_renew_epoch() gives it one")
	}
	if err != nil {
		return Epoch{}, fmt.Errorf("reading the epoch of the store: %w", err)
	}
	return e, nil
}

// EpochID is the epoch alone, for the session.
func (s *Store) EpochID(ctx context.Context) (string, error) {
	var epoch string
	if err := s.pool.QueryRow(ctx, `SELECT epoch FROM store_epoch`).Scan(&epoch); err != nil {
		return "", fmt.Errorf("reading the epoch of the store: %w", err)
	}
	return epoch, nil
}

// Renewal is what whoever renews an epoch knows of the store.
type Renewal struct {
	// Was is the epoch that was seen. If another has taken its place already, that
	// one stays, and is the answer.
	Was string
	// Renewals is how many times the store is known to have been renewed.
	Renewals int64
	// LastID is the last id that is known to have been given.
	LastID int64
}

// RenewEpoch gives the store another epoch, and moves the counters of ids to
// where none was ever given.
func (s *Store) RenewEpoch(ctx context.Context, r Renewal) (string, error) {
	var epoch string
	if err := s.pool.QueryRow(ctx, `SELECT muu_renew_epoch($1, $2, $3)`, r.Renewals, r.Was, r.LastID).Scan(&epoch); err != nil {
		return "", fmt.Errorf("renewing the epoch of the store: %w", err)
	}
	return epoch, nil
}

// ChangeMarks returns the last number of every counter of every account, keyed
// "account/kind".
func (s *Store) ChangeMarks(ctx context.Context) (map[string]int64, error) {
	rows, err := s.pool.Query(ctx, `SELECT account_id || '/' || kind, seq FROM change_counters`)
	if err != nil {
		return nil, fmt.Errorf("reading the change marks: %w", err)
	}
	marks := map[string]int64{}
	var key string
	var seq int64
	if _, err := pgx.ForEachRow(rows, []any{&key, &seq}, func() error { marks[key] = seq; return nil }); err != nil {
		return nil, fmt.Errorf("reading the change marks: %w", err)
	}
	return marks, nil
}
