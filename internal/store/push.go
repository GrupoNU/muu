package store

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"time"

	"github.com/jackc/pgx/v5"
)

// Server push (migration 0019; docs/specs/L2-push.md §8, §13). This file owns
// the rows; what to send, to whom and in what words is internal/push's.
//
// As in sessions.go, every method takes the caller's clock.

// The states of a subscription (push_subscriptions.state, "muu:state").
const (
	PushPending   = "pending"
	PushActive    = "active"
	PushSuspended = "suspended"
	PushClosing   = "closing"
)

// ErrPushLimit is the refusal of one subscription too many.
var ErrPushLimit = errors.New("store: too many push subscriptions")

// PushSubscription is one row of push_subscriptions, without what only the
// delivery loop writes.
type PushSubscription struct {
	ID             int64
	SessionID      int64
	DeviceClientID string
	Address        string
	Service        string
	SecretSealed   []byte
	VAPIDKeyID     int64
	State          string
	// VerificationHash is SHA-256 of the code the endpoint was sent.
	VerificationHash []byte
	ExpiresAt        *time.Time
	// EmailPush, EmailCount and Notices are objects keyed by account id.
	EmailPush  map[int64]json.RawMessage
	EmailCount map[int64]json.RawMessage
	Notices    map[int64]json.RawMessage
	// FailureStreak is how many attempts in a row have not gone through, since
	// FailingSince, the last of them at LastFailureAt. See FailuresAt.
	FailureStreak int
	FailingSince  *time.Time
	LastFailureAt *time.Time
	// RejectedStreak is how many notifications in a row the service refused for
	// good.
	RejectedStreak int
	NotFoundAt     *time.Time
	// LastCount is the picture of each account the phone was last sent.
	LastCount map[int64]PushCount
	// LeaseUntil identifies one claim (ClaimPush).
	LeaseUntil *time.Time
	CreatedAt  time.Time
}

// PushCount is a counter and the notifications that were still true with it.
type PushCount struct {
	Count     int64     `json:"count"`
	Updated   time.Time `json:"updated"`
	Live      []int64   `json:"live,omitempty"`
	Truncated bool      `json:"truncated,omitempty"`
}

// PushFailureGap is how far apart two failures may be and still be one trouble.
// Two bad moments a month apart are not a month of failing, and neither is one
// before and one after a clock that jumped. It is longer than the longest wait
// between two attempts, a day.
const PushFailureGap = 48 * time.Hour

// FailuresAt is how many failures in a row there have been, and since when, if
// the last of them is recent; and none otherwise.
func (p *PushSubscription) FailuresAt(now time.Time) (streak int, since time.Time) {
	if p.FailingSince == nil || p.LastFailureAt == nil || now.Sub(*p.LastFailureAt).Abs() > PushFailureGap {
		return 0, time.Time{}
	}
	return p.FailureStreak, *p.FailingSince
}

// Accounts lists the accounts the subscription mentions.
func (p *PushSubscription) Accounts() []int64 {
	seen := make(map[int64]bool)
	var out []int64
	for _, m := range []map[int64]json.RawMessage{p.EmailPush, p.EmailCount, p.Notices} {
		for id := range m {
			if !seen[id] {
				seen[id] = true
				out = append(out, id)
			}
		}
	}
	return out
}

const pushSubscriptionColumns = `s.id, s.session_id, s.device_client_id, s.address, s.service, s.secret_sealed,
	s.vapid_key_id, s.state, s.verification_hash, s.expires_at, s.email_push, s.email_count, s.notices,
	s.failure_streak, s.failing_since, s.last_failure_at, s.rejected_streak, s.not_found_at,
	COALESCE(s.last_count, '{}'), s.lease_until, s.created_at`

func scanPushSubscription(row scanner) (PushSubscription, error) {
	var p PushSubscription
	err := row.Scan(&p.ID, &p.SessionID, &p.DeviceClientID, &p.Address, &p.Service, &p.SecretSealed,
		&p.VAPIDKeyID, &p.State, &p.VerificationHash, &p.ExpiresAt, &p.EmailPush, &p.EmailCount, &p.Notices,
		&p.FailureStreak, &p.FailingSince, &p.LastFailureAt, &p.RejectedStreak, &p.NotFoundAt,
		&p.LastCount, &p.LeaseUntil, &p.CreatedAt)
	return p, err
}

// jsonMap keeps an empty map an object: the columns are NOT NULL.
func jsonMap(m map[int64]json.RawMessage) map[int64]json.RawMessage {
	if m == nil {
		return map[int64]json.RawMessage{}
	}
	return m
}

// PushLimits bounds how many subscriptions there may be.
type PushLimits struct {
	PerSession int
	PerAccount int
}

// CreatePushSubscription stores a subscription as pending and returns it with
// its id. seal gets that id, which the sealed secret is bound to, before the
// row exists.
//
// ErrNotFound means the session is over; ErrPushLimit, one too many. The row is
// signed for with the key that is active now, whatever p says.
func (s *Store) CreatePushSubscription(
	ctx context.Context, p PushSubscription, limits PushLimits, seal func(id int64) ([]byte, error), now time.Time,
) (PushSubscription, error) {
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		// The account before its session, the order DeleteAccount takes them in.
		var accountID int64
		if err := tx.QueryRow(ctx, `
			SELECT id FROM accounts WHERE id = (SELECT account_id FROM sessions WHERE id = $1) FOR KEY SHARE`,
			p.SessionID).Scan(&accountID); err != nil {
			return notFound(err, "device session")
		}
		// The session's row is held until the commit: a revocation either comes
		// first, and this finds it, or waits, and the hook finds the new row.
		err := tx.QueryRow(ctx, `
			SELECT account_id FROM sessions WHERE id = $2 AND `+liveDevice+` FOR SHARE`,
			now, p.SessionID).Scan(&accountID)
		if err != nil {
			return notFound(err, "device session")
		}
		// Two creations at once would each count the other out.
		if _, err := tx.Exec(ctx, `SELECT pg_advisory_xact_lock(hashtext('push_subscriptions'), hashint8($1))`, accountID); err != nil {
			return err
		}
		var ofSession, ofAccount int
		if err := tx.QueryRow(ctx, `
			SELECT count(*) FILTER (WHERE p.session_id = $1), count(*)
			  FROM push_subscriptions p JOIN sessions ON sessions.id = p.session_id
			 WHERE sessions.account_id = $2 AND p.state <> 'closing'`, p.SessionID, accountID).Scan(&ofSession, &ofAccount); err != nil {
			return err
		}
		if ofSession >= limits.PerSession || ofAccount >= limits.PerAccount {
			return ErrPushLimit
		}
		if err := tx.QueryRow(ctx, `SELECT id FROM push_vapid_keys WHERE active FOR SHARE`).Scan(&p.VAPIDKeyID); err != nil {
			return notFound(err, "active VAPID key")
		}
		if err := tx.QueryRow(ctx, `SELECT nextval(pg_get_serial_sequence('push_subscriptions', 'id'))`).Scan(&p.ID); err != nil {
			return err
		}
		if p.SecretSealed, err = seal(p.ID); err != nil {
			return err
		}
		p.State, p.CreatedAt = PushPending, now
		if _, err := tx.Exec(ctx, `
			INSERT INTO push_subscriptions (id, session_id, device_client_id, address, service, secret_sealed,
			    vapid_key_id, state, verification_hash, expires_at, email_push, email_count, notices, created_at)
			VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
			p.ID, p.SessionID, p.DeviceClientID, p.Address, p.Service, p.SecretSealed, p.VAPIDKeyID, p.State,
			p.VerificationHash, p.ExpiresAt, jsonMap(p.EmailPush), jsonMap(p.EmailCount), jsonMap(p.Notices), now); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			WITH hit AS (SELECT id, session_id, address, service FROM push_subscriptions WHERE id = $1)`+
			auditPush("push.subscribe", "''"), p.ID); err != nil {
			return err
		}
		return setPushAccounts(ctx, tx, &p)
	})
	if err != nil {
		return PushSubscription{}, fmt.Errorf("creating a push subscription: %w", err)
	}
	return p, nil
}

// lockPushAccounts takes the accounts before anything that hangs from them, as
// deleting one does (DeleteAccount): the other way round the two could wait for
// each other, and PostgreSQL would resolve it by failing one, perhaps the
// deletion.
func lockPushAccounts(ctx context.Context, tx pgx.Tx, ids []int64) error {
	_, err := tx.Exec(ctx, `SELECT 1 FROM accounts WHERE id = ANY($1) ORDER BY id FOR KEY SHARE`, ids)
	return err
}

func setPushAccounts(ctx context.Context, tx pgx.Tx, p *PushSubscription) error {
	if _, err := tx.Exec(ctx, `DELETE FROM push_subscription_accounts WHERE subscription_id = $1`, p.ID); err != nil {
		return err
	}
	_, err := tx.Exec(ctx, `
		INSERT INTO push_subscription_accounts (subscription_id, account_id) SELECT $1, unnest($2::bigint[])`,
		p.ID, p.Accounts())
	return err
}

// PushSubscriptionsOfSession lists what one session created, oldest first.
// Another session's are not there, not even another of the same account
// (RFC 8620 §7.2.1).
func (s *Store) PushSubscriptionsOfSession(ctx context.Context, sessionID int64) ([]PushSubscription, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT `+pushSubscriptionColumns+` FROM push_subscriptions s
		 WHERE s.session_id = $1 AND s.state <> 'closing' ORDER BY s.id`, sessionID)
	if err != nil {
		return nil, fmt.Errorf("listing push subscriptions: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (PushSubscription, error) {
		return scanPushSubscription(row)
	})
	if err != nil {
		return nil, fmt.Errorf("listing push subscriptions: %w", err)
	}
	return out, nil
}

// UpdatePushSubscription replaces what a client may change: the expiry and the
// three maps. ErrNotFound when the row is gone or is another session's.
func (s *Store) UpdatePushSubscription(ctx context.Context, p PushSubscription) error {
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockPushAccounts(ctx, tx, p.Accounts()); err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `
			UPDATE push_subscriptions SET expires_at = $3, email_push = $4, email_count = $5, notices = $6
			 WHERE id = $1 AND session_id = $2 AND state <> 'closing'`,
			p.ID, p.SessionID, p.ExpiresAt, jsonMap(p.EmailPush), jsonMap(p.EmailCount), jsonMap(p.Notices))
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return setPushAccounts(ctx, tx, &p)
	})
	if err != nil {
		return fmt.Errorf("updating push subscription %d: %w", p.ID, err)
	}
	return nil
}

// ActivatePushSubscription records that the endpoint proved it receives what is
// sent to it.
func (s *Store) ActivatePushSubscription(ctx context.Context, id int64) error {
	if _, err := s.pool.Exec(ctx, `
		WITH hit AS (UPDATE push_subscriptions SET state = 'active' WHERE id = $1 AND state = 'pending'
		             RETURNING id, session_id, address, service)`+auditPush("push.verify", "''"), id); err != nil {
		return fmt.Errorf("activating push subscription %d: %w", id, err)
	}
	return nil
}

// CountPushVerifyFailure records a wrong code, and destroys the subscription at
// the limit-th. It reports whether it did.
func (s *Store) CountPushVerifyFailure(ctx context.Context, id int64, limit int) (destroyed bool, err error) {
	err = s.InTx(ctx, func(tx pgx.Tx) error {
		var attempts int
		err := tx.QueryRow(ctx, `
			UPDATE push_subscriptions SET verify_attempts = verify_attempts + 1
			 WHERE id = $1 AND state = 'pending' RETURNING verify_attempts`, id).Scan(&attempts)
		if isNoRows(err) {
			return nil
		}
		if err != nil || attempts < limit {
			return err
		}
		destroyed = true
		_, err = destroyPush(ctx, tx, PushEndVerifyFailed, `p.id = $1`, id)
		return err
	})
	if err != nil {
		return false, fmt.Errorf("counting a wrong verification code: %w", err)
	}
	return destroyed, nil
}

// DestroyPushSubscription deletes one subscription and everything queued for
// it. sessionID 0 means whoever's it is.
// reason is one of the PushEnd constants. What was written comes back, or
// nothing if there was no such subscription.
func (s *Store) DestroyPushSubscription(ctx context.Context, id, sessionID int64, reason string) ([]string, error) {
	return destroyPush(ctx, s.pool, reason, `p.id = $1 AND ($2::bigint = 0 OR p.session_id = $2)`, id, sessionID)
}

// ClosePushSubscriptions ends what a session leaves behind. The session's own
// row stays as a tombstone, so no cascade does this.
//
// With tell, the subscriptions that were in use stay a moment as "closing", with
// one notice queued that names no account: by now there may be none. Without it,
// or if they never proved their endpoint, they are deleted, and destroyed says
// why. It does nothing the second time.
func (s *Store) ClosePushSubscriptions(ctx context.Context, sessionID int64, tell bool, now time.Time) (closing int64, destroyed []string, err error) {
	err = s.InTx(ctx, func(tx pgx.Tx) error {
		destroyed, err = destroyPush(ctx, tx, PushEndSession,
			`p.session_id = $1 AND p.state <> 'closing' AND (NOT $2 OR p.state = 'pending')`, sessionID, tell)
		if err != nil {
			return err
		}
		tag, err := tx.Exec(ctx, `
			WITH closed AS (
				UPDATE push_subscriptions SET state = 'closing', closing_at = $2
				 WHERE session_id = $1 AND state <> 'closing' RETURNING id)
			INSERT INTO push_pending (subscription_id, kind, notice_kind, created_at)
			SELECT id, 'notice', 'session.revoked', $2 FROM closed`, sessionID, now)
		closing = tag.RowsAffected()
		return err
	})
	if err != nil {
		return 0, nil, fmt.Errorf("closing the push subscriptions of session %d: %w", sessionID, err)
	}
	return closing, destroyed, nil
}

// ClaimFinalPush takes the notice of one closing subscription, which nobody else
// can then send, and gives it a number. It does not mind a claim of ClaimPush: a
// request already on its way when the session ended may be finished.
func (s *Store) ClaimFinalPush(ctx context.Context) (p PushSubscription, seq int64, err error) {
	err = s.InTx(ctx, func(tx pgx.Tx) error {
		var id int64
		if err := tx.QueryRow(ctx, `
			DELETE FROM push_pending WHERE id = (
			       SELECT q.id FROM push_pending q JOIN push_subscriptions s ON s.id = q.subscription_id
			        WHERE s.state = 'closing' AND q.notice_kind = 'session.revoked'
			        ORDER BY q.id LIMIT 1 FOR UPDATE OF q SKIP LOCKED)
			RETURNING subscription_id`).Scan(&id); err != nil {
			return notFound(err, "last notice")
		}
		if err := tx.QueryRow(ctx, `UPDATE push_subscriptions SET seq = seq + 1 WHERE id = $1 RETURNING seq`, id).Scan(&seq); err != nil {
			return notFound(err, "closing push subscription")
		}
		p, err = scanPushSubscription(tx.QueryRow(ctx, `SELECT `+pushSubscriptionColumns+` FROM push_subscriptions s WHERE s.id = $1`, id))
		return err
	})
	if err != nil {
		return PushSubscription{}, 0, fmt.Errorf("claiming a last notice: %w", err)
	}
	return p, seq, nil
}

// SweepClosingPush deletes the subscriptions that have been closing since before
// then, told or not: the process may have died in between.
func (s *Store) SweepClosingPush(ctx context.Context, before time.Time) (destroyed []string, err error) {
	return destroyPush(ctx, s.pool, PushEndSession, `p.state = 'closing' AND p.closing_at <= $1`, before)
}

// DetachPushAccount removes an account from a subscription that may no longer
// know about it, with what was queued.
func (s *Store) DetachPushAccount(ctx context.Context, subscriptionID, accountID int64) error {
	key := strconv.FormatInt(accountID, 10)
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		if err := lockPushAccounts(ctx, tx, []int64{accountID}); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			UPDATE push_subscriptions SET email_push = email_push - $2::text, email_count = email_count - $2::text,
			       notices = notices - $2::text WHERE id = $1`, subscriptionID, key); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `
			DELETE FROM push_subscription_accounts WHERE subscription_id = $1 AND account_id = $2`,
			subscriptionID, accountID); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM push_pending WHERE subscription_id = $1 AND account_id = $2`,
			subscriptionID, accountID)
		return err
	})
	if err != nil {
		return fmt.Errorf("detaching account %d from push subscription %d: %w", accountID, subscriptionID, err)
	}
	return nil
}

// HealPushClocks undoes what a clock that was ahead left in the future: a wait
// until later than latest, a first word or an arrival later than now. Without it
// a phone would hear nothing until that day came.
func (s *Store) HealPushClocks(ctx context.Context, now, latest time.Time) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE push_subscriptions
		   SET next_visible_at = CASE WHEN next_visible_at <= $2 THEN next_visible_at END,
		       next_silent_at = CASE WHEN next_silent_at <= $2 THEN next_silent_at END,
		       lease_until = CASE WHEN lease_until <= $2 THEN lease_until END,
		       visible_budget_at = CASE WHEN visible_budget_at <= $2 THEN visible_budget_at END,
		       count_dirty_at = LEAST(count_dirty_at, $1),
		       not_found_at = CASE WHEN not_found_at <= $1 THEN not_found_at END
		 WHERE GREATEST(next_visible_at, next_silent_at, lease_until, visible_budget_at) > $2
		    OR GREATEST(count_dirty_at, not_found_at) > $1::timestamptz + interval '1 hour'`, now, latest); err != nil {
		return fmt.Errorf("healing the clocks of push subscriptions: %w", err)
	}
	if _, err := s.pool.Exec(ctx, `
		WITH acc AS (SELECT id FROM accounts WHERE id IN (
		                    SELECT account_id FROM push_pending WHERE not_before > $2 OR created_at > $1::timestamptz + interval '1 hour')
		               ORDER BY id FOR KEY SHARE SKIP LOCKED)
		UPDATE push_pending q SET not_before = CASE WHEN not_before <= $2 THEN not_before END, created_at = LEAST(created_at, $1)
		  FROM acc WHERE q.account_id = acc.id AND (not_before > $2 OR created_at > $1::timestamptz + interval '1 hour')`, now, latest); err != nil {
		return fmt.Errorf("healing the clocks of queued notifications: %w", err)
	}
	return nil
}

// SweepPush deletes what has run its course: subscriptions nobody verified by
// pendingBefore, subscriptions past the expiry their client set, queued mail
// received before queuedBefore, and the memory of notifications older than
// alertedBefore, unless their mail is still unread: the phone may be showing
// them.
//
// It also deletes the subscriptions of sessions that ended while push was off:
// their revocation was announced to nobody. One that has yet to be announced is
// left to the hook. It returns why each one was destroyed, also with an error.
func (s *Store) SweepPush(ctx context.Context, now, pendingBefore, queuedBefore, alertedBefore time.Time) (destroyed []string, err error) {
	for _, q := range []struct {
		reason, where string
		args          []any
	}{
		{PushEndSession, `p.state <> 'closing' AND EXISTS (SELECT 1 FROM sessions s
			WHERE s.id = p.session_id AND s.revoked_at IS NOT NULL AND s.hook_done_at IS NOT NULL)`, nil},
		{PushEndVerifyFailed, `p.state = 'pending' AND p.created_at < $1`, []any{pendingBefore}},
		{PushEndExpired, `p.expires_at <= $1`, []any{now}},
	} {
		reasons, err := destroyPush(ctx, s.pool, q.reason, q.where, q.args...)
		if err != nil {
			return destroyed, err
		}
		destroyed = append(destroyed, reasons...)
	}
	for _, q := range []struct {
		sql string
		arg time.Time
	}{
		// As DropQueuedPushes, and without an account that is being deleted.
		{`WITH acc AS (SELECT id FROM accounts WHERE id IN (SELECT account_id FROM push_pending WHERE internal_date < $1)
		               ORDER BY id FOR KEY SHARE SKIP LOCKED)
		  DELETE FROM push_pending q USING acc WHERE q.account_id = acc.id AND q.internal_date < $1`, queuedBefore},
		{`DELETE FROM push_alerted q WHERE alerted_at < $1 AND NOT EXISTS (
		         SELECT 1 FROM message_state ms WHERE ms.message_id = q.message_id AND ` + stillUnread + `)`, alertedBefore},
	} {
		if _, err := s.pool.Exec(ctx, q.sql, q.arg); err != nil {
			return destroyed, fmt.Errorf("sweeping push subscriptions: %w", err)
		}
	}
	return destroyed, nil
}

// ---------------------------------------------------------------------------
// VAPID keys
// ---------------------------------------------------------------------------

// VAPIDKey is one application server key pair.
type VAPIDKey struct {
	ID            int64
	PublicKey     string
	PrivateSealed []byte
	Active        bool
	CreatedAt     time.Time
}

const vapidKeyColumns = `id, public_key, private_key_sealed, active, created_at`

func scanVAPIDKey(row scanner) (k VAPIDKey, err error) {
	err = row.Scan(&k.ID, &k.PublicKey, &k.PrivateSealed, &k.Active, &k.CreatedAt)
	return k, err
}

// ActiveVAPIDKey returns the key new subscriptions are signed with. ErrNotFound
// before the first one is made.
func (s *Store) ActiveVAPIDKey(ctx context.Context) (VAPIDKey, error) {
	k, err := scanVAPIDKey(s.pool.QueryRow(ctx, `SELECT `+vapidKeyColumns+` FROM push_vapid_keys WHERE active`))
	if err != nil {
		return VAPIDKey{}, notFound(err, "active VAPID key")
	}
	return k, nil
}

// VAPIDKeyByID returns one key, active or not.
func (s *Store) VAPIDKeyByID(ctx context.Context, id int64) (VAPIDKey, error) {
	k, err := scanVAPIDKey(s.pool.QueryRow(ctx, `SELECT `+vapidKeyColumns+` FROM push_vapid_keys WHERE id = $1`, id))
	if err != nil {
		return VAPIDKey{}, notFound(err, "VAPID key")
	}
	return k, nil
}

// CreateFirstVAPIDKey stores k as the active key unless there is one already.
// Two processes starting together end up with the same one.
func (s *Store) CreateFirstVAPIDKey(ctx context.Context, k VAPIDKey, now time.Time) error {
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO push_vapid_keys (public_key, private_key_sealed, active, created_at)
		VALUES ($1, $2, true, $3) ON CONFLICT DO NOTHING`, k.PublicKey, k.PrivateSealed, now); err != nil {
		return fmt.Errorf("storing the VAPID key: %w", err)
	}
	return nil
}

// RotateVAPIDKey makes k the only key and destroys every subscription: their
// endpoints accept only the old one (L2-push §5.4). It returns how many went.
func (s *Store) RotateVAPIDKey(ctx context.Context, k VAPIDKey, now time.Time) (destroyed int64, err error) {
	err = s.InTx(ctx, func(tx pgx.Tx) error {
		// Creations hold the active key's row until they commit; this waits for
		// them, so that none survives the rotation.
		if _, err := tx.Exec(ctx, `SELECT 1 FROM push_vapid_keys FOR UPDATE`); err != nil {
			return err
		}
		gone, err := destroyPush(ctx, tx, PushEndVAPIDRotated, `true`)
		if err != nil {
			return err
		}
		destroyed = int64(len(gone))
		if _, err := tx.Exec(ctx, `
			INSERT INTO account_audit (actor_id, action, address, result, note)
			VALUES ('muuctl', 'push.vapid.rotate', '', 'ok', concat('subscriptions destroyed: ', $1::bigint))`, destroyed); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `DELETE FROM push_vapid_keys`); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `
			INSERT INTO push_vapid_keys (public_key, private_key_sealed, active, created_at)
			VALUES ($1, $2, true, $3)`, k.PublicKey, k.PrivateSealed, now)
		return err
	})
	if err != nil {
		return 0, fmt.Errorf("rotating the VAPID key: %w", err)
	}
	return destroyed, nil
}

// ---------------------------------------------------------------------------
// Master key rotation
// ---------------------------------------------------------------------------

// ResealPush gives every sealed value of the push tables to the caller, who
// returns it under the current master key, or nil to leave it as it is. kind is
// "vapid", with the public key as ref, or "subscription", with the id.
func (s *Store) ResealPush(ctx context.Context, reseal func(kind, ref string, sealed []byte) ([]byte, error)) error {
	return s.InTx(ctx, func(tx pgx.Tx) error {
		for _, t := range []struct{ kind, table, column, ref string }{
			{"vapid", "push_vapid_keys", "private_key_sealed", "public_key"},
			{"subscription", "push_subscriptions", "secret_sealed", "id::text"},
		} {
			type item struct {
				id     int64
				ref    string
				sealed []byte
			}
			rows, err := tx.Query(ctx, `SELECT id, `+t.ref+`, `+t.column+` FROM `+t.table+` ORDER BY 1 FOR UPDATE`) // #nosec G202 -- the names are the literals above
			if err != nil {
				return fmt.Errorf("reading %s: %w", t.table, err)
			}
			items, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (it item, err error) {
				err = row.Scan(&it.id, &it.ref, &it.sealed)
				return it, err
			})
			if err != nil {
				return fmt.Errorf("reading %s: %w", t.table, err)
			}
			for _, it := range items {
				sealed, err := reseal(t.kind, it.ref, it.sealed)
				if err != nil {
					return err
				}
				if sealed == nil {
					continue
				}
				if _, err := tx.Exec(ctx, `UPDATE `+t.table+` SET `+t.column+` = $2 WHERE id = $1`, it.id, sealed); err != nil { // #nosec G202 -- as above
					return fmt.Errorf("writing %s: %w", t.table, err)
				}
			}
		}
		return nil
	})
}
