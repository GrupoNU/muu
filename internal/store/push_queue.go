package store

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// The push queue (docs/specs/L2-push.md §8.1): from "a message was stored" to
// "a subscription was told".

const (
	// firstAppearance is how long before a message a copy of it must have
	// existed for the message not to be news (P-18). Copies of one delivery land
	// in several folders within seconds of each other, and all of them count.
	firstAppearance = "2 minutes"
	// heldTooLong is when a candidate nobody released is taken for abandoned:
	// the process died between storing the message and threading it.
	heldTooLong = 30 * time.Second

	// The visible budget of a subscription (§9.3): a burst, and one more every
	// so often.
	pushBurst    = 10
	pushInterval = 90 * time.Second
)

// HoldPushCandidates records, in the transaction that stores them, that these
// messages of one mailbox may be news. A message is not if the account already
// had its content: moved, copied, or back from being snoozed. Rows marked as
// deleted count, because that is what a move leaves behind.
func HoldPushCandidates(ctx context.Context, tx pgx.Tx, mailboxID int64, messageIDs []int64, batchSize int) error {
	_, err := tx.Exec(ctx, `
		INSERT INTO push_candidates (account_id, kind, message_id, mailbox_id, batch_size, state)
		SELECT m.account_id, 'delivery', m.id, $1, $3, 'held'
		  FROM messages m
		 WHERE m.id = ANY($2)
		   AND NOT EXISTS (
		       SELECT 1 FROM messages o
		        WHERE o.account_id = m.account_id AND o.raw_sha256 = m.raw_sha256 AND o.id <> m.id
		          AND o.created_at < m.created_at - interval '`+firstAppearance+`')`,
		mailboxID, messageIDs, batchSize)
	if err != nil {
		return fmt.Errorf("recording push candidates: %w", err)
	}
	return nil
}

// ReadyPushCandidates releases the candidates of messages that now have their
// conversation.
func (s *Store) ReadyPushCandidates(ctx context.Context, messageIDs []int64) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE push_candidates SET state = 'ready' WHERE message_id = ANY($1) AND state = 'held'`, messageIDs); err != nil {
		return fmt.Errorf("releasing push candidates: %w", err)
	}
	return nil
}

// PushInterest is what somebody wants to hear about an account.
type PushInterest struct {
	Mail    bool
	Count   bool
	Notices bool
}

// PushInterests lists the accounts somebody wants to hear about, and what.
func (s *Store) PushInterests(ctx context.Context) (map[int64]PushInterest, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT a.account_id, bool_or(s.email_push ? a.account_id::text), bool_or(s.email_count ? a.account_id::text),
		       bool_or(s.notices ? a.account_id::text)
		  FROM push_subscription_accounts a JOIN push_subscriptions s ON s.id = a.subscription_id
		 WHERE s.state IN ('active', 'suspended') GROUP BY a.account_id`)
	if err != nil {
		return nil, fmt.Errorf("listing accounts with push: %w", err)
	}
	defer rows.Close()
	out := make(map[int64]PushInterest)
	for rows.Next() {
		var id int64
		var i PushInterest
		if err := rows.Scan(&id, &i.Mail, &i.Count, &i.Notices); err != nil {
			return nil, fmt.Errorf("listing accounts with push: %w", err)
		}
		out[id] = i
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("listing accounts with push: %w", err)
	}
	return out, nil
}

// PushMessage is what a notification about a message can depend on, as the
// store has it now.
type PushMessage struct {
	ID        int64
	AccountID int64
	ThreadID  int64
	RawSHA256 []byte
	Subject   string
	// Addresses is the message's address JSON (Message.Addresses).
	Addresses      json.RawMessage
	HasAttachments bool
	// ReceivedAt is the server's date for the message.
	ReceivedAt time.Time

	MailboxID   int64
	MailboxName string
	MailboxRole MailboxRole
	Flags       Flags
	Keywords    []string
	// Gone: expunged, or no longer in the store at all.
	Gone bool
	// AccountLive is false for an account that is disabled, suspended or being
	// deleted.
	AccountLive bool
	// Muted: its conversation is.
	Muted bool
	// SentFromHere: Muu sent a message with this Message-ID for this account
	// around the time this one arrived. Anybody can copy a Message-ID, so this
	// alone does not make it the user's own.
	SentFromHere bool
	// OwnAddresses are the ones that reach the account: its own and those of its
	// identities.
	OwnAddresses []string
}

// ownSendWindow is how far apart the sending and the arrival of a user's own
// copy may be (P-14). It is measured from the arrival and not from now, so that
// a notification that had to wait is judged like one that did not.
const ownSendWindow = "10 minutes"

// pushMessageColumns and pushMessageJoins read a PushMessage for the row alias
// q, which has account_id and message_id.
const (
	pushMessageColumns = `COALESCE(q.message_id, 0), COALESCE(q.account_id, 0), COALESCE(m.thread_id, 0), COALESCE(m.raw_sha256, ''::bytea),
	COALESCE(m.subject, ''), COALESCE(m.addresses, '{}'::jsonb), COALESCE(m.has_attachments, false),
	COALESCE(m.internal_date, m.created_at, to_timestamp(0)),
	COALESCE(ms.mailbox_id, 0), COALESCE(mb.name, ''), COALESCE(mb.role, ''),
	GREATEST(COALESCE(ms.flags, 0), 0), COALESCE(ms.keywords, '{}'),
	ms.message_id IS NULL OR ms.deleted_at IS NOT NULL,
	COALESCE(acc.state = 'active' AND NOT acc.suspended AND acc.deleting_since IS NULL, false),
	EXISTS (SELECT 1 FROM threads t JOIN mutes mu ON mu.thread_id = t.id
	         WHERE t.account_id = q.account_id AND t.thread_id = m.thread_id AND t.destroyed_at IS NULL),
	EXISTS (SELECT 1 FROM intents i
	         WHERE i.account_id = q.account_id AND i.kind = 'send' AND i.message_rfc_id = m.message_id AND m.message_id <> ''
	           AND (i.state = 'in_flight' OR i.accepted_at BETWEEN COALESCE(m.internal_date, m.created_at) - interval '` + ownSendWindow + `'
	                AND COALESCE(m.internal_date, m.created_at) + interval '` + ownSendWindow + `')),
	ARRAY(SELECT acc.email WHERE acc.email IS NOT NULL UNION SELECT email FROM identities WHERE account_id = q.account_id)`
	pushMessageJoins = `
	LEFT JOIN messages m ON m.id = q.message_id AND m.account_id = q.account_id
	LEFT JOIN message_state ms ON ms.message_id = m.id
	LEFT JOIN mailboxes mb ON mb.id = ms.mailbox_id
	LEFT JOIN accounts acc ON acc.id = q.account_id`
)

func (m *PushMessage) targets() []any {
	return []any{&m.ID, &m.AccountID, &m.ThreadID, &m.RawSHA256, &m.Subject, &m.Addresses, &m.HasAttachments,
		&m.ReceivedAt, &m.MailboxID, &m.MailboxName, &m.MailboxRole, &m.Flags, &m.Keywords, &m.Gone, &m.AccountLive,
		&m.Muted, &m.SentFromHere, &m.OwnAddresses}
}

// lockAccountsOf takes the accounts of queued rows before the rows, as deleting
// an account does (lockPushAccounts). It waits for a deletion under way.
func lockAccountsOf(ctx context.Context, tx pgx.Tx, pendingIDs []int64) error {
	_, err := tx.Exec(ctx, `
		SELECT 1 FROM accounts WHERE id IN (SELECT account_id FROM push_pending WHERE id = ANY($1))
		 ORDER BY id FOR KEY SHARE`, pendingIDs)
	return err
}

// PushNotice is something to tell about an account that is not a delivery.
type PushNotice struct {
	AccountID int64
	// ExceptSessionID is the session that need not be told, or 0.
	ExceptSessionID int64
	Kind            string
	Data            json.RawMessage
	// MessageID is the mail it is about, or 0.
	MessageID int64
}

// EnqueuePushNotice records a notice.
func (s *Store) EnqueuePushNotice(ctx context.Context, n PushNotice, now time.Time) error {
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO push_candidates (account_id, kind, notice_kind, notice_data, message_id, except_session_id, state, created_at)
		VALUES ($1, 'notice', $2, $3, NULLIF($4::bigint, 0), NULLIF($5::bigint, 0), 'ready', $6)`,
		n.AccountID, n.Kind, n.Data, n.MessageID, n.ExceptSessionID, now); err != nil {
		return fmt.Errorf("recording a notice: %w", err)
	}
	return nil
}

// EvaluatePushNotices queues the notices for the subscriptions that asked for
// their kind.
func (s *Store) EvaluatePushNotices(ctx context.Context) error {
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, dropCandidatesOfTheGone+` AND kind = 'notice'`); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `
			SELECT id FROM accounts WHERE id IN (SELECT account_id FROM push_candidates WHERE kind = 'notice')
			 ORDER BY id FOR KEY SHARE SKIP LOCKED`)
		if err != nil {
			return err
		}
		accounts, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil || len(accounts) == 0 {
			return err
		}
		_, err = tx.Exec(ctx, `
			WITH q AS (DELETE FROM push_candidates WHERE kind = 'notice' AND account_id = ANY($1) RETURNING *)
			INSERT INTO push_pending (subscription_id, account_id, kind, notice_kind, notice_data, message_id, raw_sha256, internal_date, created_at)
			SELECT s.id, q.account_id, 'notice', q.notice_kind, q.notice_data, q.message_id, m.raw_sha256, q.created_at, q.created_at
			  FROM q
			  JOIN push_subscription_accounts a ON a.account_id = q.account_id
			  JOIN push_subscriptions s ON s.id = a.subscription_id
			  LEFT JOIN messages m ON m.id = q.message_id AND m.account_id = q.account_id
			 WHERE s.state IN ('active', 'suspended') AND s.session_id IS DISTINCT FROM q.except_session_id
			   AND s.notices ? q.account_id::text
			   AND (COALESCE(jsonb_typeof(s.notices->q.account_id::text->'kinds'), 'null') = 'null' OR s.notices->q.account_id::text->'kinds' ? q.notice_kind)
			 ORDER BY q.id`, accounts)
		return err
	})
	if err != nil {
		return fmt.Errorf("evaluating notices: %w", err)
	}
	return nil
}

// dropCandidatesOfTheGone forgets what there was to tell about accounts that are
// going away or have gone.
const dropCandidatesOfTheGone = `
	DELETE FROM push_candidates c
	 WHERE NOT EXISTS (SELECT 1 FROM accounts a WHERE a.id = c.account_id AND a.deleting_since IS NULL)`

// PushCandidate is a delivery nobody has been told about yet.
type PushCandidate struct {
	ID        int64
	BatchSize int
	CreatedAt time.Time
	Message   PushMessage
}

// EvaluatePushCandidates turns candidates into queued notifications: decide is
// asked for each candidate and each subscription that mentions its account.
// It returns how many candidates it consumed; ask again until that is zero.
//
// A content already queued or told is dropped, which is the second net under
// two passes that store the same mail at once.
func (s *Store) EvaluatePushCandidates(
	ctx context.Context, limit int, now time.Time, decide func(PushSubscription, PushCandidate) bool,
) (n int, err error) {
	err = s.InTx(ctx, func(tx pgx.Tx) error {
		due := now.Add(-heldTooLong)
		// Nobody is told about an account that is going away or has gone.
		if _, err := tx.Exec(ctx, dropCandidatesOfTheGone+` AND kind = 'delivery' AND (state = 'ready' OR created_at < $1)`, due); err != nil {
			return err
		}
		// The accounts before their subscriptions. One that is locked is left
		// for later, with its candidates: it may be being deleted, which can take
		// minutes the others must not wait out, or only getting a new credential.
		rows, err := tx.Query(ctx, `
			SELECT id FROM accounts WHERE id IN (
			       SELECT account_id FROM push_candidates WHERE kind = 'delivery' AND (state = 'ready' OR created_at < $1))
			 ORDER BY id FOR KEY SHARE SKIP LOCKED`, due)
		if err != nil {
			return err
		}
		accounts, err := pgx.CollectRows(rows, pgx.RowTo[int64])
		if err != nil || len(accounts) == 0 {
			return err
		}
		rows, err = tx.Query(ctx, `
			WITH q AS (
				SELECT * FROM push_candidates
				 WHERE kind = 'delivery' AND (state = 'ready' OR created_at < $2) AND account_id = ANY($3)
				 ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED)
			SELECT q.id, q.batch_size, q.created_at, `+pushMessageColumns+`
			  FROM q `+pushMessageJoins+` ORDER BY q.id`, limit, due, accounts)
		if err != nil {
			return err
		}
		candidates, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (c PushCandidate, err error) {
			err = row.Scan(append([]any{&c.ID, &c.BatchSize, &c.CreatedAt}, c.Message.targets()...)...)
			return c, err
		})
		if err != nil || len(candidates) == 0 {
			return err
		}
		n = len(candidates)
		ids := make([]int64, 0, n)
		for _, c := range candidates {
			ids = append(ids, c.ID)
		}
		rows, err = tx.Query(ctx, `
			SELECT `+pushSubscriptionColumns+` FROM push_subscriptions s
			 WHERE s.state IN ('active', 'suspended') AND EXISTS (
			       SELECT 1 FROM push_subscription_accounts a WHERE a.subscription_id = s.id AND a.account_id = ANY($1))
			 ORDER BY s.id FOR KEY SHARE`, accounts)
		if err != nil {
			return err
		}
		subs, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (PushSubscription, error) {
			return scanPushSubscription(row)
		})
		if err != nil {
			return err
		}
		batch := &pgx.Batch{}
		for _, c := range candidates {
			for _, sub := range subs {
				if !decide(sub, c) {
					continue
				}
				m := &c.Message
				batch.Queue(`
					INSERT INTO push_pending (subscription_id, account_id, kind, message_id, raw_sha256, internal_date, batch_size, created_at)
					SELECT $1, $2, 'delivery', $3, $4, $5, $6, $7
					 WHERE NOT EXISTS (SELECT 1 FROM push_alerted WHERE subscription_id = $1 AND raw_sha256 = $4)
					ON CONFLICT DO NOTHING`,
					sub.ID, m.AccountID, m.ID, m.RawSHA256, m.ReceivedAt, c.BatchSize, c.CreatedAt)
			}
		}
		batch.Queue(`DELETE FROM push_candidates WHERE id = ANY($1)`, ids)
		return tx.SendBatch(ctx, batch).Close()
	})
	if err != nil {
		return 0, fmt.Errorf("evaluating push candidates: %w", err)
	}
	return n, nil
}

// budgetLeft is what makes a visible notification allowed at $1 (§9.3).
var budgetLeft = fmt.Sprintf(`(visible_budget_at IS NULL OR visible_budget_at <= $1::timestamptz + interval '%d seconds')`,
	int((pushBurst-1)*pushInterval/time.Second))

// ClaimPush leases one subscription that has something to send and may be sent
// it now, or reports ErrNotFound. Until the lease ends nobody else sends to it;
// no row stays locked meanwhile.
func (s *Store) ClaimPush(ctx context.Context, now time.Time, lease time.Duration) (PushSubscription, error) {
	p, err := scanPushSubscription(s.pool.QueryRow(ctx, `
		UPDATE push_subscriptions s SET lease_until = $2
		 WHERE s.id = (
		       SELECT id FROM push_subscriptions c
		        WHERE state IN ('active', 'suspended')
		          AND (expires_at IS NULL OR expires_at > $1)
		          AND (lease_until IS NULL OR lease_until <= $1)
		          AND (next_visible_at IS NULL OR next_visible_at <= $1)
		          AND `+budgetLeft+`
		          AND EXISTS (SELECT 1 FROM push_pending WHERE subscription_id = c.id AND (not_before IS NULL OR not_before <= $1))
		        ORDER BY next_visible_at NULLS FIRST, id
		        LIMIT 1 FOR UPDATE SKIP LOCKED)
		RETURNING `+pushSubscriptionColumns, now, now.Add(lease)))
	if err != nil {
		return PushSubscription{}, notFound(err, "push subscription to send to")
	}
	return p, nil
}

// TouchPushCounts notes that the counters of these accounts may have changed.
// The time of the first change is kept: it is what the wait runs from.
func (s *Store) TouchPushCounts(ctx context.Context, accountIDs []int64, now time.Time) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE push_subscriptions p SET count_dirty_at = $2
		 WHERE state = 'active' AND count_dirty_at IS NULL AND EXISTS (
		       SELECT 1 FROM push_subscription_accounts a
		        WHERE a.subscription_id = p.id AND a.account_id = ANY($1) AND p.email_count ? a.account_id::text)`,
		accountIDs, now); err != nil {
		return fmt.Errorf("noting changed counters: %w", err)
	}
	return nil
}

// ClaimPushCount leases a subscription whose counters changed at least wait ago,
// as ClaimPush. The note is taken with it, so that a change made from now on
// leaves another.
func (s *Store) ClaimPushCount(ctx context.Context, now time.Time, wait, lease time.Duration) (PushSubscription, error) {
	p, err := scanPushSubscription(s.pool.QueryRow(ctx, `
		UPDATE push_subscriptions s SET lease_until = $2, count_dirty_at = NULL
		 WHERE s.id = (
		       SELECT id FROM push_subscriptions
		        WHERE state = 'active' AND count_dirty_at <= $3
		          AND (expires_at IS NULL OR expires_at > $1)
		          AND (lease_until IS NULL OR lease_until <= $1)
		          AND (next_silent_at IS NULL OR next_silent_at <= $1)
		        ORDER BY count_dirty_at, id
		        LIMIT 1 FOR UPDATE SKIP LOCKED)
		RETURNING `+pushSubscriptionColumns, now, now.Add(lease), now.Add(-wait)))
	if err != nil {
		return PushSubscription{}, notFound(err, "push subscription to count for")
	}
	return p, nil
}

// stillUnread is true of a message_state row ms that a notification can still be
// about.
const stillUnread = `ms.deleted_at IS NULL AND ms.flags & 1 = 0`

// AlertedPushMessages lists what a subscription was told of an account's mail,
// as it is now, the latest first, leaving out what has been read or is not there.
func (s *Store) AlertedPushMessages(ctx context.Context, subscriptionID, accountID int64, limit int) ([]PushMessage, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT `+pushMessageColumns+` FROM push_alerted q `+pushMessageJoins+`
		 WHERE q.subscription_id = $1 AND q.account_id = $2 AND `+stillUnread+`
		 ORDER BY q.alerted_at DESC, q.message_id DESC LIMIT $3`, subscriptionID, accountID, limit)
	if err != nil {
		return nil, fmt.Errorf("listing told messages: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (m PushMessage, err error) {
		err = row.Scan(m.targets()...)
		return m, err
	})
	if err != nil {
		return nil, fmt.Errorf("listing told messages: %w", err)
	}
	return out, nil
}

// setLastCount records the picture $3 of the account $2.
const setLastCount = `last_count = jsonb_set(COALESCE(last_count, '{}'), ARRAY[$2::text], $3)`

// AcceptPushCount records that the service took a counter.
func (s *Store) AcceptPushCount(ctx context.Context, subscriptionID, accountID int64, c PushCount, now time.Time) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE push_subscriptions SET `+setLastCount+`, last_silent_at = $4, last_success_at = $4,
		       failure_streak = 0, failing_since = NULL, last_failure_at = NULL, not_found_at = NULL, next_silent_at = NULL
		 WHERE id = $1`, subscriptionID, strconv.FormatInt(accountID, 10), c, now); err != nil {
		return fmt.Errorf("recording an accepted counter: %w", err)
	}
	return nil
}

// ReleasePush ends a claim. notBefore, unless zero, is when to look again.
func (s *Store) ReleasePush(ctx context.Context, p *PushSubscription, notBefore time.Time) error {
	var until *time.Time
	if !notBefore.IsZero() {
		until = &notBefore
	}
	if _, err := s.pool.Exec(ctx, `
		UPDATE push_subscriptions SET lease_until = NULL, next_visible_at = COALESCE($3, next_visible_at)
		 WHERE id = $1 AND lease_until = $2`, p.ID, p.LeaseUntil, until); err != nil {
		return fmt.Errorf("releasing push subscription %d: %w", p.ID, err)
	}
	return nil
}

// QueuedPush is one queued notification with its message.
type QueuedPush struct {
	ID int64
	// Seq is the number it was last sent under, or 0.
	Seq int64
	// Attempts is how many times it was refused, and NotBefore until when it
	// waited for that: what was refused together has the same.
	Attempts  int
	NotBefore time.Time
	// BatchSize is how many messages came in the same pass to the same folder.
	BatchSize int
	CreatedAt time.Time
	Message   PushMessage
	// NoticeKind is empty for a delivery. A notice may have no message.
	NoticeKind string
	NoticeData json.RawMessage
}

// QueuedPushes lists what a subscription can be told now, newest mail first. The
// last notice of a session that has just ended is not in it: only ClaimFinalPush
// takes that.
func (s *Store) QueuedPushes(ctx context.Context, subscriptionID int64, limit int, now time.Time) ([]QueuedPush, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT q.id, COALESCE(q.seq, 0), q.attempts, COALESCE(q.not_before, to_timestamp(0)), q.batch_size, q.created_at,
		       COALESCE(q.notice_kind, ''), q.notice_data, `+pushMessageColumns+`
		  FROM push_pending q `+pushMessageJoins+`
		 WHERE q.subscription_id = $1 AND q.notice_kind IS DISTINCT FROM 'session.revoked' AND (q.not_before IS NULL OR q.not_before <= $3)
		 ORDER BY q.seq NULLS LAST, q.internal_date DESC, q.id DESC LIMIT $2`, subscriptionID, limit, now)
	if err != nil {
		return nil, fmt.Errorf("listing queued notifications: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (q QueuedPush, err error) {
		err = row.Scan(append([]any{&q.ID, &q.Seq, &q.Attempts, &q.NotBefore, &q.BatchSize, &q.CreatedAt, &q.NoticeKind, &q.NoticeData}, q.Message.targets()...)...)
		return q, err
	})
	if err != nil {
		return nil, fmt.Errorf("listing queued notifications: %w", err)
	}
	return out, nil
}

// DropQueuedPushes removes notifications that are no longer due.
func (s *Store) DropQueuedPushes(ctx context.Context, ids []int64) error {
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockAccountsOf(ctx, tx, ids); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM push_pending WHERE id = ANY($1)`, ids)
		return err
	})
	if err != nil {
		return fmt.Errorf("dropping queued notifications: %w", err)
	}
	return nil
}

// ReservePush gives the notification made of these queued rows its number, takes
// it off the budget and renews the lease. repeat, unless 0, is the number an
// earlier attempt used. It reports ErrNotFound when the claim is no longer the
// caller's, the subscription is gone, or the budget is spent: then nothing may
// be sent.
//
// The number is written down before the request leaves, so that a process that
// dies in between repeats the notification instead of sending it as another.
func (s *Store) ReservePush(ctx context.Context, p *PushSubscription, ids []int64, repeat int64, now time.Time, lease time.Duration) (seq int64, err error) {
	until := now.Add(lease)
	err = s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockAccountsOf(ctx, tx, ids); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `
			UPDATE push_subscriptions SET seq = CASE WHEN $5::bigint = 0 THEN seq + 1 ELSE seq END, lease_until = $4,
			       visible_budget_at = GREATEST(visible_budget_at, $1) + make_interval(secs => $6)
			 WHERE id = $2 AND lease_until = $3 AND state IN ('active', 'suspended') AND `+budgetLeft+`
			RETURNING seq`, now, p.ID, p.LeaseUntil, until, repeat, pushInterval.Seconds()).Scan(&seq); err != nil {
			return notFound(err, "push claim")
		}
		if repeat != 0 {
			seq = repeat
		}
		_, err := tx.Exec(ctx, `UPDATE push_pending SET seq = $2 WHERE id = ANY($1)`, ids, seq)
		return err
	})
	if err != nil {
		return 0, fmt.Errorf("reserving a notification for push subscription %d: %w", p.ID, err)
	}
	p.LeaseUntil = &until
	return seq, nil
}

// AcceptPush records that the service took a notification: its rows leave the
// queue and are remembered as told. counts is the picture it left the phone with,
// by account, or nil.
func (s *Store) AcceptPush(ctx context.Context, subscriptionID int64, ids []int64, counts map[int64]PushCount, now time.Time) error {
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockAccountsOf(ctx, tx, ids); err != nil {
			return err
		}
		// Destroyed meanwhile: its queue went with it, and there is nothing to
		// remember.
		var id int64
		err := tx.QueryRow(ctx, `
			UPDATE push_subscriptions SET last_success_at = $2, failure_streak = 0, failing_since = NULL, last_failure_at = NULL,
			       state = CASE WHEN state = 'suspended' THEN 'active' ELSE state END, rejected_streak = 0, not_found_at = NULL, next_visible_at = NULL
			 WHERE id = $1 RETURNING id`, subscriptionID, now).Scan(&id)
		if isNoRows(err) {
			return nil
		}
		if err != nil {
			return err
		}
		for accountID, c := range counts {
			if _, err := tx.Exec(ctx, `UPDATE push_subscriptions SET `+setLastCount+` WHERE id = $1`,
				subscriptionID, strconv.FormatInt(accountID, 10), c); err != nil {
				return err
			}
		}
		_, err = tx.Exec(ctx, `
			WITH told AS (DELETE FROM push_pending WHERE id = ANY($2) RETURNING *)
			INSERT INTO push_alerted (subscription_id, raw_sha256, account_id, message_id, alerted_at)
			SELECT $1, raw_sha256, account_id, message_id, $3 FROM told WHERE raw_sha256 IS NOT NULL
			ON CONFLICT (subscription_id, raw_sha256) DO UPDATE SET message_id = excluded.message_id, alerted_at = excluded.alerted_at`,
			subscriptionID, ids, now)
		return err
	})
	if err != nil {
		return fmt.Errorf("recording an accepted notification: %w", err)
	}
	return nil
}

// PushFailure is what a delivery that did not succeed changes.
type PushFailure struct {
	// FreeNumber means the notification is known not to have been taken, so its
	// number can be given to another.
	FreeNumber bool
	// Blameless means it says nothing about the subscription.
	Blameless bool
	// NotFound means the answer was that the endpoint does not exist.
	NotFound bool
	// Rejected means the service refuses the notifications of a subscription
	// that is already suspended for that.
	Rejected bool
	// Recount means it was a counter, which is still owed.
	Recount bool
	// VisibleUntil and SilentUntil hold each class back; zero leaves its clock
	// alone.
	VisibleUntil, SilentUntil time.Time
}

// oneMoreFailure counts a failure at the parameter at, unless blameless: the
// first of a new row if the last one is not recent (PushSubscription.FailuresAt).
func oneMoreFailure(at, blameless string) string {
	recent := fmt.Sprintf(`last_failure_at BETWEEN %[1]s::timestamptz - interval '%[2]d hours' AND %[1]s::timestamptz + interval '%[2]d hours'`,
		at, int(PushFailureGap/time.Hour))
	return fmt.Sprintf(`
	failure_streak = CASE WHEN %[3]s THEN failure_streak WHEN %[1]s THEN failure_streak + 1 ELSE 1 END,
	failing_since = CASE WHEN %[3]s THEN failing_since WHEN %[1]s THEN failing_since ELSE %[2]s END,
	last_failure_at = CASE WHEN %[3]s THEN last_failure_at ELSE %[2]s END`, recent, at, blameless)
}

func orNull(t time.Time) *time.Time {
	if t.IsZero() {
		return nil
	}
	return &t
}

// freeNumber gives the number $2 back if it was the last one of subscription $1.
// A counter has none, which is 0.
const freeNumber = `UPDATE push_subscriptions SET seq = seq - 1 WHERE id = $1 AND seq = $2 AND seq > 0`

// FailPush keeps the notification numbered seq queued and holds the
// subscription back. It ends the claim.
func (s *Store) FailPush(ctx context.Context, p *PushSubscription, seq int64, f PushFailure, now time.Time) error {
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if _, err := tx.Exec(ctx, `
			SELECT 1 FROM accounts WHERE id IN (SELECT account_id FROM push_pending WHERE subscription_id = $1)
			 ORDER BY id FOR KEY SHARE`, p.ID); err != nil { // as lockAccountsOf
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE push_subscriptions
			   SET lease_until = NULL, next_visible_at = COALESCE($3, next_visible_at), next_silent_at = COALESCE($4, next_silent_at),
			       `+oneMoreFailure("$5", "$6")+`,
			       not_found_at = CASE WHEN $7 THEN COALESCE(not_found_at, $5) ELSE not_found_at END,
			       rejected_streak = rejected_streak + CASE WHEN $8 THEN 1 ELSE 0 END,
			       count_dirty_at = CASE WHEN $9 THEN COALESCE(LEAST(count_dirty_at, created_at), created_at) ELSE count_dirty_at END
			 WHERE id = $1 AND lease_until = $2`,
			p.ID, p.LeaseUntil, orNull(f.VisibleUntil), orNull(f.SilentUntil), now, f.Blameless, f.NotFound, f.Rejected, f.Recount); err != nil {
			return err
		}
		if !f.FreeNumber {
			return nil
		}
		if _, err := tx.Exec(ctx, freeNumber, p.ID, seq); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `UPDATE push_pending SET seq = NULL WHERE subscription_id = $1 AND seq = $2`, p.ID, seq)
		return err
	})
	if err != nil {
		return fmt.Errorf("recording a failed notification: %w", err)
	}
	return nil
}

// RejectPush records that the service refused this one notification. Its rows
// wait alone until retryAt, and the claim goes on with the others.
func (s *Store) RejectPush(ctx context.Context, p *PushSubscription, ids []int64, seq int64, retryAt, now time.Time) error {
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockAccountsOf(ctx, tx, ids); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE push_subscriptions SET `+oneMoreFailure("$2", "false")+` WHERE id = $1`, p.ID, now); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, freeNumber, p.ID, seq); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `
			UPDATE push_pending SET attempts = attempts + 1, not_before = $2, seq = NULL WHERE id = ANY($1)`, ids, retryAt)
		return err
	})
	if err != nil {
		return fmt.Errorf("recording a refused notification: %w", err)
	}
	return nil
}

// DiscardPush gives a refused notification up. With the limit-th in a row the
// subscription is suspended until suspendedUntil, which it reports; the claim
// ends with that and only with that.
func (s *Store) DiscardPush(ctx context.Context, p *PushSubscription, ids []int64, seq int64, limit int, suspendedUntil time.Time) (suspended bool, err error) {
	err = s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockAccountsOf(ctx, tx, ids); err != nil {
			return err
		}
		err := tx.QueryRow(ctx, `
			UPDATE push_subscriptions
			   SET rejected_streak = rejected_streak + 1, seq = CASE WHEN seq = $3 THEN seq - 1 ELSE seq END,
			       state = CASE WHEN rejected_streak + 1 >= $4 THEN 'suspended' ELSE state END,
			       next_visible_at = CASE WHEN rejected_streak + 1 >= $4 THEN $5 ELSE next_visible_at END,
			       lease_until = CASE WHEN rejected_streak + 1 >= $4 THEN NULL ELSE lease_until END
			 WHERE id = $1 AND lease_until = $2 RETURNING state = 'suspended'`,
			p.ID, p.LeaseUntil, seq, limit, suspendedUntil).Scan(&suspended)
		if err != nil {
			return notFound(err, "push claim")
		}
		_, err = tx.Exec(ctx, `DELETE FROM push_pending WHERE id = ANY($1)`, ids)
		return err
	})
	if err != nil {
		return false, fmt.Errorf("discarding a notification: %w", err)
	}
	return suspended, nil
}

// PushServiceWorked reports whether a service took anything since then, of
// whichever subscription. One that was made and proved since is a sign as well.
func (s *Store) PushServiceWorked(ctx context.Context, service string, since time.Time) (worked bool, err error) {
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM push_subscriptions WHERE service = $1
		       AND (last_success_at > $2 OR state = 'active' AND created_at > $2))`,
		service, since).Scan(&worked); err != nil {
		return false, fmt.Errorf("looking for a push service's last success: %w", err)
	}
	return worked, nil
}

// PushServiceMissing counts the subscriptions a service disowns or has been
// failing since then, and all it has. One failure is anybody's.
func (s *Store) PushServiceMissing(ctx context.Context, service string, since time.Time) (missing, all int64, err error) {
	if err := s.pool.QueryRow(ctx, `
		SELECT count(*) FILTER (WHERE not_found_at IS NOT NULL OR (last_failure_at >= $2 AND failure_streak >= 3)), count(*)
		  FROM push_subscriptions WHERE service = $1 AND state IN ('active', 'suspended')`, service, since).Scan(&missing, &all); err != nil {
		return 0, 0, fmt.Errorf("counting missing endpoints: %w", err)
	}
	return missing, all, nil
}
