package store

import (
	"context"
	"fmt"
	"slices"
	"strings"

	"github.com/jackc/pgx/v5"
)

const mailboxColumns = `id, account_id, name, delimiter, role, subscribed, selectable,
	uidvalidity, uidnext, highestmodseq,
	backfill_state, backfill_uid_low, backfill_updated_at,
	last_synced_at, created_at, updated_at`

// UpsertMailbox creates or updates a mailbox by (account_id, name), which is
// how IMAP identifies a folder.
//
// It deliberately does NOT touch the sync state — uidvalidity, highestmodseq
// and the backfill columns. A LIST refresh runs on every reconnect and must
// not reset the resume point of a mailbox it merely re-listed; those columns
// are owned by SetMailboxSyncState and SetBackfillProgress, which the sync
// engine calls when it actually knows something new about them.
func (s *Store) UpsertMailbox(ctx context.Context, m Mailbox) (Mailbox, error) {
	if m.Delimiter == "" {
		m.Delimiter = "/"
	}
	if m.BackfillState == "" {
		m.BackfillState = BackfillPending
	}

	// A NULL role, not an empty string: the CHECK constraint admits NULL for
	// an ordinary folder, and the partial unique index on (account_id, role)
	// depends on NULL meaning "no role".
	var role *string
	if m.Role != RoleNone {
		r := string(m.Role)
		role = &r
	}

	var out Mailbox
	err := s.InTx(ctx, func(tx pgx.Tx) (err error) {
		if err := lockAccountMail(ctx, tx, m.AccountID); err != nil {
			return err
		}
		// A role goes with what the server says now: the folder that had it was
		// renamed or deleted, or another took it.
		if role != nil {
			if _, err := tx.Exec(ctx, `
				UPDATE mailboxes SET role = NULL, updated_at = now()
				 WHERE account_id = $1 AND role = $2 AND name <> $3`, m.AccountID, *role, m.Name); err != nil {
				return err
			}
		}
		out, err = scanMailbox(tx.QueryRow(ctx, `
		INSERT INTO mailboxes (account_id, name, delimiter, role, subscribed, selectable, backfill_state)
		VALUES ($1, $2, $3, $4, $5, $6, $7)
		ON CONFLICT (account_id, name) DO UPDATE
		   SET delimiter  = EXCLUDED.delimiter,
		       role       = EXCLUDED.role,
		       subscribed = EXCLUDED.subscribed,
		       selectable = EXCLUDED.selectable,
		       missing_since = CASE WHEN EXCLUDED.selectable THEN NULL ELSE mailboxes.missing_since END,
		       updated_at = now()
		RETURNING `+mailboxColumns,
			m.AccountID, m.Name, m.Delimiter, role, m.Subscribed, m.Selectable, m.BackfillState))
		return err
	})
	if err != nil {
		return Mailbox{}, fmt.Errorf("upserting mailbox %q: %w", m.Name, err)
	}
	return out, nil
}

// GetMailbox looks a mailbox up by id.
func (s *Store) GetMailbox(ctx context.Context, id int64) (Mailbox, error) {
	row := s.pool.QueryRow(ctx, `SELECT `+mailboxColumns+` FROM mailboxes WHERE id = $1`, id)
	m, err := scanMailbox(row)
	if err != nil {
		return Mailbox{}, notFound(err, fmt.Sprintf("mailbox %d", id))
	}
	return m, nil
}

// GetMailboxByName looks a mailbox up by its IMAP name within an account.
func (s *Store) GetMailboxByName(ctx context.Context, accountID int64, name string) (Mailbox, error) {
	row := s.pool.QueryRow(ctx,
		`SELECT `+mailboxColumns+` FROM mailboxes WHERE account_id = $1 AND name = $2`,
		accountID, name)
	m, err := scanMailbox(row)
	if err != nil {
		return Mailbox{}, notFound(err, fmt.Sprintf("mailbox %q", name))
	}
	return m, nil
}

// GetMailboxByRole looks a mailbox up by its SPECIAL-USE role — the way the
// JMAP layer asks for Inbox, Sent or Trash without knowing what the server
// calls them in this account's language.
func (s *Store) GetMailboxByRole(ctx context.Context, accountID int64, role MailboxRole) (Mailbox, error) {
	row := s.pool.QueryRow(ctx,
		`SELECT `+mailboxColumns+` FROM mailboxes WHERE account_id = $1 AND role = $2`,
		accountID, string(role))
	m, err := scanMailbox(row)
	if err != nil {
		return Mailbox{}, notFound(err, fmt.Sprintf("mailbox with role %q", role))
	}
	return m, nil
}

// ListMailboxes returns an account's folders, ordered by name.
func (s *Store) ListMailboxes(ctx context.Context, accountID int64) ([]Mailbox, error) {
	rows, err := s.pool.Query(ctx,
		`SELECT `+mailboxColumns+` FROM mailboxes WHERE account_id = $1 ORDER BY name`,
		accountID)
	if err != nil {
		return nil, fmt.Errorf("listing mailboxes: %w", err)
	}
	defer rows.Close()

	var out []Mailbox
	for rows.Next() {
		m, err := scanMailbox(rows)
		if err != nil {
			return nil, fmt.Errorf("listing mailboxes: %w", err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("listing mailboxes: %w", err)
	}
	return out, nil
}

// SetMailboxSyncState records the QRESYNC resume point after a successful
// SELECT or sync pass (S2 H1).
func (s *Store) SetMailboxSyncState(ctx context.Context, mailboxID, uidvalidity, uidnext, highestmodseq int64) error {
	tag, err := s.pool.Exec(ctx, `
		UPDATE mailboxes
		   SET uidvalidity = $2, uidnext = $3, highestmodseq = $4,
		       last_synced_at = now(), updated_at = now()
		 WHERE id = $1`, mailboxID, uidvalidity, uidnext, highestmodseq)
	if err != nil {
		return fmt.Errorf("setting sync state for mailbox %d: %w", mailboxID, err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("setting sync state for mailbox %d: %w", mailboxID, ErrNotFound)
	}
	return nil
}

// ConfirmMailbox records that the server was asked, and has in a folder what the
// store has. It is as good as a pass that found nothing.
func (s *Store) ConfirmMailbox(ctx context.Context, mailboxID int64) error {
	if _, err := s.pool.Exec(ctx, `UPDATE mailboxes SET last_synced_at = now() WHERE id = $1`, mailboxID); err != nil {
		return fmt.Errorf("confirming mailbox %d: %w", mailboxID, err)
	}
	return nil
}

// SetBackfillProgress records how far the historical backfill has reached
// (L2 §2.5 step 3).
//
// uidLow is the lowest UID synced so far: everything from there up is present
// locally, which is what makes the backfill resumable after a kill -9 at any
// point. A nil uidLow leaves the watermark untouched and only moves the state.
func (s *Store) SetBackfillProgress(ctx context.Context, mailboxID int64, state BackfillState, uidLow *int64) error {
	tag, err := s.pool.Exec(ctx, `
		UPDATE mailboxes
		   SET backfill_state = $2,
		       backfill_uid_low = COALESCE($3, backfill_uid_low),
		       backfill_updated_at = now(), updated_at = now()
		 WHERE id = $1`, mailboxID, state, uidLow)
	if err != nil {
		return fmt.Errorf("setting backfill progress for mailbox %d: %w", mailboxID, err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("setting backfill progress for mailbox %d: %w", mailboxID, ErrNotFound)
	}
	return nil
}

// A detached row has lost its number on the server and not yet got another. Its
// uidvalidity is this, which no server sends (RFC 3501: a non-zero number), so
// that nothing which looks for a UID can find it, and its uid is its own id,
// which keeps it unique.
const detached = 0

// DetachMailbox clears the sync state after a UIDVALIDITY change, which means
// that the server's UIDs no longer refer to what we stored (L2 §2.5).
//
// The rows are kept and detached, the deleted ones too: a UIDVALIDITY that comes
// back would otherwise find its old UIDs there and take other messages for known.
// updated_at does not move, because nothing a client can see has changed.
//
// changeRows at a time: whoever marks one of these messages waits for it with the
// account's counter taken, and the whole account behind. The folder comes last, so
// a call that is cut short is made again.
func (s *Store) DetachMailbox(ctx context.Context, mailboxID int64) error {
	rows, err := s.pool.Query(ctx, `
		SELECT message_id FROM message_state WHERE mailbox_id = $1 AND uidvalidity <> $2 ORDER BY message_id`,
		mailboxID, detached)
	if err != nil {
		return fmt.Errorf("detaching the messages of mailbox %d: %w", mailboxID, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return fmt.Errorf("detaching the messages of mailbox %d: %w", mailboxID, err)
	}
	for part := range slices.Chunk(ids, changeRows) {
		// The folder again: somebody may have moved one of them out meanwhile.
		if _, err := s.pool.Exec(ctx, `
			UPDATE message_state SET uidvalidity = $2, uid = message_id, modseq_seen = 0
			 WHERE message_id = ANY($3) AND mailbox_id = $1`, mailboxID, detached, part); err != nil {
			return fmt.Errorf("detaching the messages of mailbox %d: %w", mailboxID, err)
		}
	}
	if _, err := s.pool.Exec(ctx, `
		UPDATE mailboxes
		   SET uidvalidity = NULL, uidnext = NULL, highestmodseq = NULL,
		       backfill_state = 'pending', backfill_uid_low = NULL,
		       updated_at = now()
		 WHERE id = $1`, mailboxID); err != nil {
		return fmt.Errorf("invalidating mailbox %d: %w", mailboxID, err)
	}
	return nil
}

// ReattachMessages gives their new number to the detached messages of a mailbox
// that are among msgs, which are recognized by their bytes, and reports which of
// msgs those were. Two copies of the same bytes are two messages.
func (s *Store) ReattachMessages(ctx context.Context, mailboxID int64, msgs []NewMessage) ([]bool, error) {
	found := make([]bool, len(msgs))
	hashes := make([][]byte, len(msgs))
	for i := range msgs {
		hashes[i] = msgs[i].Message.RawSHA256
	}
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `SELECT muu_lock_changes(account_id) FROM mailboxes WHERE id = $1`, mailboxID); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			SELECT ms.message_id, m.raw_sha256
			  FROM message_state ms JOIN messages m ON m.id = ms.message_id
			 WHERE ms.mailbox_id = $1 AND ms.uidvalidity = $2 AND ms.deleted_at IS NULL AND m.raw_sha256 = ANY($3)
			 ORDER BY ms.message_id FOR UPDATE OF ms`, mailboxID, detached, hashes)
		if err != nil {
			return err
		}
		waiting := map[string][]int64{}
		var id int64
		var hash []byte
		if _, err := pgx.ForEachRow(rows, []any{&id, &hash}, func() error {
			waiting[string(hash)] = append(waiting[string(hash)], id)
			return nil
		}); err != nil {
			return err
		}
		for i := range msgs {
			ids := waiting[string(hashes[i])]
			if len(ids) == 0 {
				continue
			}
			st := &msgs[i].State
			// Clients hear of it only if something they can see changed. Another
			// pass may have stored this very UID meanwhile: then it stays detached.
			tag, err := tx.Exec(ctx, `
				UPDATE message_state
				   SET uid = $2, uidvalidity = $3, modseq_seen = $6, flags = $4, keywords = $5,
				       updated_at = CASE WHEN flags = $4 AND keywords @> $5 AND keywords <@ $5 THEN updated_at ELSE now() END
				 WHERE message_id = $1 AND NOT EXISTS (
				       SELECT 1 FROM message_state WHERE mailbox_id = $7 AND uidvalidity = $3 AND uid = $2)`,
				ids[0], st.UID, st.UIDValidity, st.Flags.toDB(), textArray(st.Keywords), st.ModSeqSeen, mailboxID)
			if err != nil {
				return err
			}
			found[i] = true
			if tag.RowsAffected() > 0 {
				waiting[string(hashes[i])] = ids[1:]
			}
		}
		return nil
	})
	if err != nil {
		return nil, fmt.Errorf("numbering the messages of mailbox %d again: %w", mailboxID, err)
	}
	return found, nil
}

// RetireDetached marks as deleted what is still detached once the whole mailbox
// has been read again: the server does not have it any more.
func (s *Store) RetireDetached(ctx context.Context, mailboxID int64) (int64, error) {
	n, err := s.markDeletedInParts(ctx, mailboxID, `uidvalidity = $2`, detached)
	if err != nil {
		return n, fmt.Errorf("removing what mailbox %d does not have any more: %w", mailboxID, err)
	}
	return n, nil
}

// markDeletedInParts marks the live messages of a folder that match, changeRows
// at a time. Cut short, it goes on where it was when it is called again.
func (s *Store) markDeletedInParts(ctx context.Context, mailboxID int64, matching string, args ...any) (int64, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT message_id FROM message_state
		 WHERE mailbox_id = $1 AND deleted_at IS NULL AND `+matching+` ORDER BY message_id`,
		append([]any{mailboxID}, args...)...)
	if err != nil {
		return 0, err
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return 0, err
	}
	var total int64
	for part := range slices.Chunk(ids, changeRows) {
		// The folder again: somebody may have moved one of them out meanwhile.
		n, err := s.changeMail(ctx, mailboxID, `
			UPDATE message_state SET deleted_at = now(), updated_at = now()
			 WHERE message_id = ANY($2) AND mailbox_id = $1 AND deleted_at IS NULL`, mailboxID, part)
		total += n
		if err != nil {
			return total, err
		}
	}
	return total, nil
}

// RenameMailbox changes a mailbox's IMAP name IN PLACE, carrying its children
// with it — the store half of a Mailbox/set rename (W2).
//
// # Why in place, and why this matters more than it looks
//
// The row's id IS the JMAP Mailbox id. Reflecting a rename as delete-then-
// insert would mint a new id for the same folder, and every client would see
// the old mailbox destroyed and a new one created: bookmarks, filters and the
// Email.mailboxIds of every message inside it would all break, for what the
// user experienced as typing a new name. An UPDATE of the name column keeps
// the id, so a rename is a rename to a client (RFC 8621 §2.5 updates the
// object; it does not replace it).
//
// Children move because IMAP hierarchy lives in the name (there is no
// parent_id column — see the JMAP adapter's parentID): renaming "Work" to
// "Projects" must rewrite "Work/2026" to "Projects/2026", or the child becomes
// an orphan whose parent path names nothing. RFC 3501 §6.3.5 requires the
// SERVER to do the same thing to the real folders, so this mirrors it.
//
// Both halves happen in one transaction: a partial rename would leave a tree
// the JMAP layer renders with a hole in it.
//
// It returns ErrNotFound when no such mailbox belongs to the account, and the
// number of rows changed (the mailbox plus its descendants).
func (s *Store) RenameMailbox(ctx context.Context, accountID, mailboxID int64, newName string) (int, error) {
	if newName == "" {
		return 0, fmt.Errorf("renaming mailbox %d: the new name is empty", mailboxID)
	}

	var renamed int
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockAccountMail(ctx, tx, accountID); err != nil {
			return err
		}
		var oldName, delimiter string
		if err := tx.QueryRow(ctx,
			`SELECT name, delimiter FROM mailboxes WHERE id = $1 AND account_id = $2 FOR UPDATE`,
			mailboxID, accountID).Scan(&oldName, &delimiter); err != nil {
			return notFound(err, fmt.Sprintf("mailbox %d", mailboxID))
		}
		if delimiter == "" {
			delimiter = "/"
		}
		if oldName == newName {
			renamed = 0
			return nil
		}

		// The children FIRST, then the mailbox itself. Order matters only for
		// readability here (the whole thing is one transaction), but doing the
		// prefix rewrite while the parent still carries the old name keeps the
		// statement's WHERE clause obvious.
		//
		// The prefix is oldName + delimiter, never oldName alone: a sibling
		// called "Workshop" must not be caught by a rename of "Work".
		//
		// The rewrite is expressed as "strip the old prefix, prepend the new
		// one" rather than a substring with a computed offset, because the
		// offset would be a bare integer parameter that PostgreSQL cannot
		// infer a type for in this position. overlay/substring with an
		// explicit length is the same idea; `$3 || right(name, -length($2))`
		// says it in one expression whose types are all pinned by the columns.
		prefix := oldName + delimiter
		tag, err := tx.Exec(ctx, `
			UPDATE mailboxes
			   SET name = $3 || right(name, -length($4)), updated_at = now()
			 WHERE account_id = $1 AND name LIKE $2 || '%'`,
			accountID, likeEscape(prefix), newName+delimiter, prefix)
		if err != nil {
			return fmt.Errorf("renaming the children of mailbox %d: %w", mailboxID, err)
		}
		renamed = int(tag.RowsAffected())

		tag, err = tx.Exec(ctx, `
			UPDATE mailboxes SET name = $3, updated_at = now()
			 WHERE id = $1 AND account_id = $2`, mailboxID, accountID, newName)
		if err != nil {
			return fmt.Errorf("renaming mailbox %d: %w", mailboxID, err)
		}
		if tag.RowsAffected() == 0 {
			return fmt.Errorf("renaming mailbox %d: %w", mailboxID, ErrNotFound)
		}
		renamed += int(tag.RowsAffected())
		_, err = tx.Exec(ctx, `
			UPDATE snoozes SET origin_mailbox = $3 || right(origin_mailbox, -length($2)), updated_at = now()
			 WHERE account_id = $1 AND (origin_mailbox = $2 OR origin_mailbox LIKE $4 || '%')`,
			accountID, oldName, newName, likeEscape(prefix))
		if err != nil {
			return fmt.Errorf("renaming the way back of what is snoozed: %w", err)
		}
		return nil
	})
	if err != nil {
		return 0, err
	}
	return renamed, nil
}

// likeEscape escapes the LIKE metacharacters in a literal prefix.
//
// A mailbox may legitimately be called "50%% off" or "a_b", and without this
// a rename of "a_b" would also rewrite "axb". The default escape character is
// a backslash, which must itself be escaped first.
func likeEscape(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, "%", `\%`)
	return strings.ReplaceAll(s, "_", `\_`)
}

// ListChildMailboxes returns the mailboxes whose IMAP path makes them
// descendants of the given one — the "does this mailbox have children" question
// RFC 8621 §2.5's mailboxHasChild answers, and the set a rename carries along.
//
// It is a path-prefix query rather than a parent_id lookup because the store
// has no parent_id column: the hierarchy IS the name (migration 0002).
func (s *Store) ListChildMailboxes(ctx context.Context, accountID, mailboxID int64) ([]Mailbox, error) {
	parent, err := s.GetMailbox(ctx, mailboxID)
	if err != nil {
		return nil, err
	}
	if parent.AccountID != accountID {
		return nil, fmt.Errorf("mailbox %d: %w", mailboxID, ErrNotFound)
	}
	delim := parent.Delimiter
	if delim == "" {
		delim = "/"
	}

	rows, err := s.pool.Query(ctx,
		`SELECT `+mailboxColumns+` FROM mailboxes
		  WHERE account_id = $1 AND name LIKE $2 || '%' ORDER BY name`,
		accountID, likeEscape(parent.Name+delim))
	if err != nil {
		return nil, fmt.Errorf("listing children of mailbox %d: %w", mailboxID, err)
	}
	defer rows.Close()

	var out []Mailbox
	for rows.Next() {
		m, err := scanMailbox(rows)
		if err != nil {
			return nil, fmt.Errorf("listing children of mailbox %d: %w", mailboxID, err)
		}
		out = append(out, m)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("listing children of mailbox %d: %w", mailboxID, err)
	}
	return out, nil
}

// TombstoneMailbox marks a mailbox's live messages as deleted, without
// removing the mailbox row — the store half of a Mailbox/set destroy (W2).
//
// Tombstones rather than DELETEs for exactly the reason MarkDeleted gives:
// Email/changes must keep reporting those messages as destroyed until every
// client has caught up (RFC 8620 §5.2). A DELETE would make them vanish from
// the change feed and leave clients showing mail that no longer exists.
//
// The mailbox row itself is removed separately by DeleteMailbox, AFTER this,
// so the two are ordered and each is idempotent on replay. DeleteMailbox marks
// by itself what is left, but all of it at once: this is what keeps a large
// folder from holding everybody else up (changeRows).
func (s *Store) TombstoneMailbox(ctx context.Context, mailboxID int64) (int, error) {
	n, err := s.markDeletedInParts(ctx, mailboxID, `true`)
	if err != nil {
		return int(n), fmt.Errorf("tombstoning the messages of mailbox %d: %w", mailboxID, err)
	}
	return int(n), nil
}

// DistinctKeywordsInMailbox returns the distinct user keywords currently in
// use on the LIVE messages of a mailbox, lowercased and sorted.
//
// # Why this query exists (A6 / validation V1)
//
// A Maildir folder holds at most 26 keywords DURABLY: `dovecot-keywords`
// encodes each as one letter a-z in the message filename and stops at index
// 25. Dovecot itself accepts and serves more — V1 put 500 on one message and
// read all 500 back — and they vanish silently the next time the index is
// rebuilt from disk, all at once, possibly weeks later
// (imap.MaxDurableKeywordsPerMailbox documents the measurement).
//
// The server therefore cannot be asked, and the read-back after a STORE cannot
// detect it. The only place the ceiling can be enforced is here, by counting
// what the folder already carries before writing something new into it — which
// is what L2 §2.3 means by "no labels that exist only in the DB, silently".
//
// Case folding matches IMAP's own flag comparison (RFC 3501 §2.3.2:
// keywords are case-insensitive), because "Work" and "work" occupy ONE slot in
// dovecot-keywords, not two. Counting them separately would let a client cross
// the real ceiling while Muu believed it had room.
//
// Tombstoned messages are excluded: their keywords are not in the live folder
// any more. That is a deliberate under-count in one narrow case — Dovecot may
// keep the keyword registered in dovecot-keywords after the last message
// carrying it is expunged, since the file is a per-folder registry rather than
// a per-message one — and the JMAP layer's error message says so rather than
// claiming the number is exact.
func (s *Store) DistinctKeywordsInMailbox(ctx context.Context, mailboxID int64) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT DISTINCT lower(k)
		  FROM message_state ms, unnest(ms.keywords) AS k
		 WHERE ms.mailbox_id = $1 AND ms.deleted_at IS NULL
		 ORDER BY 1`, mailboxID)
	if err != nil {
		return nil, fmt.Errorf("counting the keywords of mailbox %d: %w", mailboxID, err)
	}
	defer rows.Close()

	var out []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			return nil, fmt.Errorf("counting the keywords of mailbox %d: %w", mailboxID, err)
		}
		if k = strings.TrimSpace(k); k != "" {
			out = append(out, k)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("counting the keywords of mailbox %d: %w", mailboxID, err)
	}
	return out, nil
}

// DeleteMailbox removes a mailbox and marks its messages as deleted. They stay,
// because /changes has to tell of them (migration 0021).
func (s *Store) DeleteMailbox(ctx context.Context, mailboxID int64) error {
	n, err := s.changeMail(ctx, mailboxID, `DELETE FROM mailboxes WHERE id = $1`, mailboxID)
	if err != nil {
		return fmt.Errorf("deleting mailbox %d: %w", mailboxID, err)
	}
	if n == 0 {
		return fmt.Errorf("deleting mailbox %d: %w", mailboxID, ErrNotFound)
	}
	return nil
}

func scanMailbox(row scanner) (Mailbox, error) {
	var m Mailbox
	var role *string
	err := row.Scan(&m.ID, &m.AccountID, &m.Name, &m.Delimiter, &role,
		&m.Subscribed, &m.Selectable,
		&m.UIDValidity, &m.UIDNext, &m.HighestModSeq,
		&m.BackfillState, &m.BackfillUIDLow, &m.BackfillUpdatedAt,
		&m.LastSyncedAt, &m.CreatedAt, &m.UpdatedAt)
	if role != nil {
		m.Role = MailboxRole(*role)
	}
	return m, err
}
