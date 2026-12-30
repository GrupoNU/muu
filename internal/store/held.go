package store

import (
	"context"
	"fmt"

	"github.com/jackc/pgx/v5"
)

// Submissions of before a renewal of the epoch (migration 0025,
// docs/specs/L2-exact-changes.md §6.5).

// HeldVerdict is what became of a submission that was held.
type HeldVerdict string

// The three of them.
const (
	// HeldLeft: it had been sent. What is left of it goes on, and nothing is
	// transmitted.
	HeldLeft HeldVerdict = "left"
	// HeldReleased: it cannot have been sent, and leaves on its date.
	HeldReleased HeldVerdict = "released"
	// HeldUndecided: nobody can tell. It waits for its owner.
	HeldUndecided HeldVerdict = "undecided"
)

// HeldSend is a submission that was decided about, or that cannot be.
type HeldSend struct {
	ID        int64
	AccountID int64
	Verdict   HeldVerdict
}

// notHeld is of what the outbox may take: a submission that is held only has to
// wait before it is transmitted, not for what comes after.
const notHeld = `(held_since IS NULL OR accepted_at IS NOT NULL)`

// ResolveHeldSends decides about the held submissions of the accounts whose Sent
// and Drafts were read from the mail server after they were held. Before that the
// store says what was there when the backup was made.
//
// What tells is the message in Sent, and only for one with a date. Its draft stays
// in Drafts until the server took it, and then the outbox files the copy in Sent
// and takes the draft away. The email that was submitted is not that copy, wherever
// it is: another client may have made it in Sent. A message without a date is filed in Sent by whoever
// writes it, before anything is transmitted, so its being there says nothing.
//
// One with a date that had not come when the store was renewed cannot have left,
// if its draft is still there: it goes on waiting for it. Its owner may have
// canceled it meanwhile, which leaves the draft as it was, so it is marked
// (restored_at) and the owner is told. If the draft is not,
// somebody did something with it that this store knows nothing about.
//
// One whose date had passed and that is not in Sent is not decided either. It may
// be that Muu was off that day, and it may be that the copy was not filed, was
// deleted, or was lost with the mail server's own disk.
//
// One that was tried and has to be tried again is not decided about either: a retry
// moves its date, and of those that were waiting when migration 0023 ran nobody
// knows whether they had one.
func (s *Store) ResolveHeldSends(ctx context.Context) ([]HeldSend, error) {
	rows, err := s.pool.Query(ctx, `
		WITH ready AS (
			SELECT i.id, i.scheduled AND i.attempts = 0 AS dated,
			       i.not_before > i.held_since AS to_come,
			       EXISTS (SELECT 1 FROM messages m
			                 JOIN message_state ms ON ms.message_id = m.id JOIN mailboxes mb ON mb.id = ms.mailbox_id
			                WHERE m.account_id = i.account_id AND m.message_id = i.message_rfc_id AND m.message_id <> ''
			                  AND m.id IS DISTINCT FROM i.email_id
			                  AND mb.role = 'sent' AND ms.deleted_at IS NULL) AS in_sent,
			       EXISTS (SELECT 1 FROM message_state ms JOIN mailboxes mb ON mb.id = ms.mailbox_id
			                WHERE ms.message_id = i.email_id AND ms.account_id = i.account_id
			                  AND mb.role = 'drafts' AND ms.deleted_at IS NULL) AS in_drafts
			  FROM intents i
			 WHERE i.kind = 'send' AND i.held_since IS NOT NULL AND NOT i.held_undecided
			   AND i.state = 'queued' AND i.accepted_at IS NULL
			   AND (SELECT count(*) FROM mailboxes mb
			         WHERE mb.account_id = i.account_id AND mb.role IN ('sent', 'drafts')
			           AND mb.last_synced_at > i.held_since AND mb.backfill_state = 'complete') = 2
		), decided AS (
			SELECT id, CASE WHEN dated AND in_sent THEN 'left'
			                WHEN dated AND to_come AND in_drafts THEN 'released'
			                ELSE 'undecided' END AS verdict
			  FROM ready
		)
		UPDATE intents i
		   SET held_since     = CASE WHEN d.verdict = 'undecided' THEN i.held_since END,
		       held_undecided = d.verdict = 'undecided',
		       restored_at    = CASE WHEN d.verdict = 'released' THEN now() END,
		       accepted_at    = CASE WHEN d.verdict = 'left' THEN now() END,
		       accepted_reply = CASE WHEN d.verdict = 'left' THEN 'found in Sent after the store was restored' END,
		       not_before     = CASE WHEN d.verdict = 'left' THEN least(i.not_before, now()) ELSE i.not_before END,
		       updated_at     = now()
		  FROM decided d
		 WHERE i.id = d.id AND i.state = 'queued' AND i.accepted_at IS NULL
		RETURNING i.id, i.account_id, d.verdict`)
	if err != nil {
		return nil, fmt.Errorf("deciding about held submissions: %w", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[HeldSend])
	if err != nil {
		return nil, fmt.Errorf("deciding about held submissions: %w", err)
	}
	return out, nil
}

// CountHeldSends counts the submissions that are held, for whoever renews.
func (s *Store) CountHeldSends(ctx context.Context) (n int, err error) {
	err = s.pool.QueryRow(ctx, `
		SELECT count(*) FROM intents
		 WHERE kind = 'send' AND state = 'queued' AND held_since IS NOT NULL AND accepted_at IS NULL`).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("counting held submissions: %w", err)
	}
	return n, nil
}
