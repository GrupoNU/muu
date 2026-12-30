package store

import (
	"context"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// Folders that another program deleted or renamed (internal/sync, missing.go).

// FollowRename gives a folder the name that it has on the server now, and tells
// whether it did: not if the folder has another name than it was thought to have,
// or if there is one with the new name.
//
// Unlike RenameMailbox it changes no children. Whoever calls it saw each folder
// on the server, and tells of each.
func (s *Store) FollowRename(ctx context.Context, m Mailbox, name string) (done bool, err error) {
	err = s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockAccountMail(ctx, tx, m.AccountID); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `
			UPDATE mailboxes SET name = $3, missing_since = NULL, updated_at = now()
			 WHERE id = $1 AND name = $2 AND NOT EXISTS (
			       SELECT 1 FROM mailboxes WHERE account_id = $4 AND name = $3)`,
			m.ID, m.Name, name, m.AccountID)
		if done = tag.RowsAffected() > 0; err != nil || !done {
			return err
		}
		return followSnoozes(ctx, tx, m.AccountID, m.Name, name)
	})
	if err != nil {
		return false, fmt.Errorf("following the rename of %q to %q: %w", m.Name, name, err)
	}
	return done, nil
}

// followSnoozes keeps the way back of what sleeps: a snooze knows the folder that
// it returns to by its name (migration 0009).
func followSnoozes(ctx context.Context, tx pgx.Tx, accountID int64, was, is string) error {
	_, err := tx.Exec(ctx, `
		UPDATE snoozes SET origin_mailbox = $3, updated_at = now()
		 WHERE account_id = $1 AND origin_mailbox = $2`, accountID, was, is)
	return err
}

// NoteLIST writes down which folders of an account a whole LIST had, whose INBOX
// has this UIDVALIDITY, and which it had not. It returns those that are missing
// for longer than after, or than afterAnother if the INBOX was another one when
// they were last seen.
func (s *Store) NoteLIST(ctx context.Context, accountID, inbox int64, missing []int64, after, afterAnother time.Duration) ([]int64, error) {
	if _, err := s.pool.Exec(ctx, `
		UPDATE mailboxes SET seen_with = $2
		 WHERE account_id = $1 AND seen_with IS DISTINCT FROM $2 AND id <> ALL(coalesce($3, '{}'::bigint[]))`, accountID, inbox, missing); err != nil {
		return nil, fmt.Errorf("noting the folders that are there: %w", err)
	}
	if len(missing) == 0 {
		return nil, nil
	}
	rows, err := s.pool.Query(ctx, `
		WITH noted AS (
			UPDATE mailboxes SET missing_since = coalesce(missing_since, now())
			 WHERE account_id = $1 AND id = ANY($3) RETURNING id, missing_since, seen_with)
		SELECT id FROM noted
		 WHERE missing_since < now() - make_interval(secs => CASE WHEN seen_with = $2 THEN $4::float8 ELSE $5::float8 END)
		 ORDER BY id`,
		accountID, inbox, missing, after.Seconds(), afterAnother.Seconds())
	if err != nil {
		return nil, fmt.Errorf("noting the folders that are missing: %w", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("noting the folders that are missing: %w", err)
	}
	return out, nil
}

// NoteSeen writes down that these folders were in a LIST whose INBOX has this
// UIDVALIDITY, and says nothing about the others.
func (s *Store) NoteSeen(ctx context.Context, inbox int64, folders []int64) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE mailboxes SET seen_with = $1 WHERE id = ANY($2) AND seen_with IS DISTINCT FROM $1`, inbox, folders)
	if err != nil {
		return fmt.Errorf("noting the folders that were listed: %w", err)
	}
	return nil
}

// SampleOfMailbox returns the number and the hash of a few of the messages of a
// folder, the smallest: enough to know it again under another name.
func (s *Store) SampleOfMailbox(ctx context.Context, m Mailbox, n int) (map[int64][]byte, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT ms.uid, m.raw_sha256
		  FROM message_state ms JOIN messages m ON m.id = ms.message_id
		 WHERE ms.mailbox_id = $1 AND ms.uidvalidity = $2 AND ms.deleted_at IS NULL
		 ORDER BY m.raw_size, m.id LIMIT $3`, m.ID, m.UIDValidityOrZero(), n)
	if err != nil {
		return nil, fmt.Errorf("sampling mailbox %d: %w", m.ID, err)
	}
	out := map[int64][]byte{}
	var uid int64
	var hash []byte
	if _, err := pgx.ForEachRow(rows, []any{&uid, &hash}, func() error {
		out[uid] = append([]byte(nil), hash...)
		return nil
	}); err != nil {
		return nil, fmt.Errorf("sampling mailbox %d: %w", m.ID, err)
	}
	return out, nil
}
