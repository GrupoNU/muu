package store

import (
	"context"
	"fmt"
	"slices"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/session"
)

// What is written down about subscriptions (docs/specs/L2-push.md §15), and what
// an operator can ask.

// Why a subscription was destroyed. For the end of its session, what is written
// is "session:" and the session's own reason.
const (
	PushEndClient       = "client"
	PushEndGone         = "gone"
	PushEndKeyMismatch  = "key_mismatch"
	PushEndDead         = "dead"
	PushEndVAPIDRotated = "vapid_rotated"
	PushEndVerifyFailed = "verify_failed"
	PushEndExpired      = "expired"
	PushEndSession      = "session"
)

// sessionReasons are the ones that are written as they are. One this version
// does not know is "unknown": the word becomes a label of a metric.
var sessionReasons = []string{
	session.ReasonUserRevoked, session.ReasonUserSignedOut, session.ReasonAdminRevoked,
	session.ReasonAccountSuspended, session.ReasonAccountDeleted, session.ReasonAccountDisabled,
	session.ReasonCredentialRevoked, session.ReasonPasswordChanged, session.ReasonAppPasswordRevoked,
	session.ReasonRefreshReuse, session.ReasonCodeReuse, session.ReasonIdleExpired, session.ReasonMaxLifetime,
}

type pushQuerier interface {
	Query(ctx context.Context, sql string, args ...any) (pgx.Rows, error)
}

// auditPush is the end of a statement whose CTE "hit" holds the subscriptions it
// touched: a line for each, in the same statement, so that one cannot happen
// without the other. The endpoint and the keys are never in it.
func auditPush(action, reason string) string {
	return `
	INSERT INTO account_audit (actor_id, action, address, result, reason, note)
	SELECT 'push', '` + action + `', h.address, 'ok', ` + reason + `,
	       concat('device ', s.public_id, ', subscription ', h.id, ', service ', h.service)
	  FROM hit h LEFT JOIN sessions s ON s.id = h.session_id
	RETURNING reason`
}

// destroyPush is the only way a subscription is deleted, with everything queued
// for it. where speaks of p and has the parameters args. It returns the reason
// written for each.
func destroyPush(ctx context.Context, q pushQuerier, reason, where string, args ...any) ([]string, error) {
	n := len(args)
	rows, err := q.Query(ctx, `
		WITH hit AS (DELETE FROM push_subscriptions p WHERE `+where+` RETURNING p.id, p.session_id, p.address, p.service)`+
		auditPush("push.destroy", fmt.Sprintf(`CASE WHEN $%[1]d::text <> '`+PushEndSession+`' THEN $%[1]d
			WHEN s.revoked_reason = ANY($%[2]d::text[]) THEN 'session:' || s.revoked_reason ELSE 'session:unknown' END`, n+1, n+2)),
		append(slices.Clone(args), reason, sessionReasons)...)
	if err != nil {
		return nil, fmt.Errorf("destroying push subscriptions (%s): %w", reason, err)
	}
	reasons, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("destroying push subscriptions (%s): %w", reason, err)
	}
	return reasons, nil
}

// PushCounts is how many subscriptions of a service are in a state.
type PushCounts struct {
	Service string
	State   string
	Count   int64
	// Failing is how many of them were not accepted the last time.
	Failing int64
	// LastSuccess is when the service last took something, or nil.
	LastSuccess *time.Time
}

// PushSubscriptionCounts counts the subscriptions by service and state.
func (s *Store) PushSubscriptionCounts(ctx context.Context) ([]PushCounts, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT service, state, count(*), count(*) FILTER (WHERE failure_streak > 0), max(last_success_at)
		  FROM push_subscriptions GROUP BY service, state ORDER BY service, state`)
	if err != nil {
		return nil, fmt.Errorf("counting push subscriptions: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (c PushCounts, err error) {
		err = row.Scan(&c.Service, &c.State, &c.Count, &c.Failing, &c.LastSuccess)
		return c, err
	})
	if err != nil {
		return nil, fmt.Errorf("counting push subscriptions: %w", err)
	}
	return out, nil
}

// PushQueue is how much there is to tell, and since when the oldest of it waits
// (nil if nothing does). The oldest leaves out what waits for one phone's own
// trouble: a subscription that is suspended, or that its service disowns.
func (s *Store) PushQueue(ctx context.Context) (pending int64, oldest *time.Time, err error) {
	if err := s.pool.QueryRow(ctx, `
		SELECT (SELECT count(*) FROM push_pending),
		       LEAST((SELECT min(q.created_at) FROM push_pending q JOIN push_subscriptions s ON s.id = q.subscription_id
		               WHERE s.state = 'active' AND s.not_found_at IS NULL AND q.not_before IS NULL),
		             (SELECT min(created_at) FROM push_candidates))`).Scan(&pending, &oldest); err != nil {
		return 0, nil, fmt.Errorf("measuring the push queue: %w", err)
	}
	return pending, oldest, nil
}

// PushSubscriptionsOfAccount lists the subscriptions that are about an account,
// whoever's they are, oldest first.
func (s *Store) PushSubscriptionsOfAccount(ctx context.Context, accountID int64) ([]PushSubscription, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT `+pushSubscriptionColumns+` FROM push_subscriptions s
		 WHERE EXISTS (SELECT 1 FROM push_subscription_accounts a WHERE a.subscription_id = s.id AND a.account_id = $1)
		 ORDER BY s.id`, accountID)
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

// NextPushNumber takes a number for a notification that is not queued. It is not
// given back: the phone does not mind a gap.
func (s *Store) NextPushNumber(ctx context.Context, id int64) (seq int64, err error) {
	if err := s.pool.QueryRow(ctx, `
		UPDATE push_subscriptions SET seq = seq + 1 WHERE id = $1 AND state IN ('active', 'suspended') RETURNING seq`, id).Scan(&seq); err != nil {
		return 0, notFound(err, "push subscription")
	}
	return seq, nil
}
