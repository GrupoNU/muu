package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/session"
)

// Ending device sessions by what happened (docs/specs/L2-device-sessions.md
// §5.13), and what stays of them (§5.14).

// DeviceFilter names device sessions. It must name one, one account, or accounts
// that are not served; the other fields narrow that.
type DeviceFilter struct {
	ID        session.DeviceID
	AccountID int64
	// ExceptID leaves one out.
	ExceptID session.DeviceID
	// PasswordMarker is for the sessions born under the mailbox password of this
	// marker, letter by letter (DevicePasswordMarkers).
	PasswordMarker string
	// AppPasswordID is for the sessions tied to one app password.
	AppPasswordID int64
	// Disabled and Suspended are for every account in that state.
	Disabled  bool
	Suspended bool
}

// errDeviceFilter keeps a filter somebody left empty from meaning everybody.
var errDeviceFilter = errors.New("ending device sessions: the filter names no session and no account")

// EndDevices ends the live device sessions a filter names, and returns their row
// ids. actor is who the audit says did it. An authorization code nobody
// exchanged yet is a session about to begin, and goes too.
func (s *Store) EndDevices(ctx context.Context, f DeviceFilter, reason string, wipe bool, actor string, now time.Time) ([]int64, error) {
	if f.ID == "" && f.AccountID == 0 && !f.Disabled && !f.Suspended {
		return nil, errDeviceFilter
	}
	// An account that is suspended is stored as disabled too.
	const narrow = `($2::bigint = 0 OR account_id = $2)
		AND ($3::text = '' OR pw_marker = $3)
		AND ($4::bigint = 0 OR app_password_id = $4)
		AND (NOT $5 OR account_id IN (SELECT id FROM accounts WHERE state = 'disabled' AND NOT suspended AND deleting_since IS NULL))
		AND (NOT $6 OR account_id IN (SELECT id FROM accounts WHERE suspended))`
	if f.ID == "" {
		// First, as RevokeSessions does: an exchange in progress holds its code.
		if _, err := s.pool.Exec(ctx, `DELETE FROM oauth_codes WHERE $1::text = '' AND used_at IS NULL AND `+narrow,
			"", f.AccountID, f.PasswordMarker, f.AppPasswordID, f.Disabled, f.Suspended); err != nil {
			return nil, fmt.Errorf("withdrawing authorization codes (%s): %w", reason, err)
		}
	}
	rows, err := s.pool.Query(ctx, `
		WITH ended AS (
			UPDATE sessions SET revoked_at = $7, revoked_reason = $8, wipe = $9
			 WHERE kind = 'device' AND revoked_at IS NULL AND ($1::text = '' OR public_id = $1) AND public_id <> $11 AND `+narrow+`
			RETURNING id, public_id, account_id),
		`+auditEnded+`
		SELECT id FROM ended`,
		string(f.ID), f.AccountID, f.PasswordMarker, f.AppPasswordID, f.Disabled, f.Suspended, now, reason, wipe, actor, string(f.ExceptID))
	if err != nil {
		return nil, fmt.Errorf("ending device sessions (%s): %w", reason, err)
	}
	ids, err := pgx.CollectRows(rows, pgx.RowTo[int64])
	if err != nil {
		return nil, fmt.Errorf("ending device sessions (%s): %w", reason, err)
	}
	return ids, nil
}

// DevicePasswordMarkers lists the markers of the mailbox passwords that the live
// device sessions of an account, and its codes nobody exchanged yet, were born
// under. What was born without knowing one is not in it.
func (s *Store) DevicePasswordMarkers(ctx context.Context, accountID int64) ([]string, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT pw_marker FROM sessions WHERE account_id = $1 AND kind = 'device' AND revoked_at IS NULL AND pw_marker <> ''
		 UNION
		SELECT pw_marker FROM oauth_codes WHERE account_id = $1 AND used_at IS NULL AND pw_marker <> ''`, accountID)
	if err != nil {
		return nil, fmt.Errorf("listing the password markers of account %d: %w", accountID, err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowTo[string])
	if err != nil {
		return nil, fmt.Errorf("listing the password markers of account %d: %w", accountID, err)
	}
	return out, nil
}

// auditEnded writes one line for each row of `ended`, with the reason in $8, the
// order to erase in $9 and the actor in $10. The address is copied: the line
// outlives the account.
const auditEnded = `
		audited AS (
			INSERT INTO account_audit (actor_id, action, address, result, reason, note)
			SELECT $10::text, 'session.revoke', a.email, 'ok', $8::text,
			       concat('device ', e.public_id, CASE WHEN $9::boolean THEN ', told to erase its mail' END)
			  FROM ended e JOIN accounts a ON a.id = e.account_id)`

// OrderWipe has a device whose session is over erase its mail, if it was not told
// to already, and reports whether there is such a session and it has the order.
// accountID 0 is any mailbox's.
//
// It matters after a theft: whoever loses a phone changes the password first, which
// ends every session and orders nothing. Why and when the session ended stay as
// they were. The row is kept for the device to come and ask, as long as for any
// other order (PurgeSessions).
func (s *Store) OrderWipe(ctx context.Context, accountID int64, id session.DeviceID, actor string, now time.Time) (bool, error) {
	var there bool
	err := s.pool.QueryRow(ctx, `
		WITH ordered AS (
			UPDATE sessions SET wipe = true
			 WHERE public_id = $1 AND kind = 'device' AND ($2::bigint = 0 OR account_id = $2) AND revoked_at IS NOT NULL AND NOT wipe
			RETURNING public_id, account_id),
		audited AS (
			INSERT INTO account_audit (at, actor_id, action, address, result, note)
			SELECT $4, $3, 'session.wipe', a.email, 'ok', concat('device ', o.public_id, ', told to erase its mail after its session ended')
			  FROM ordered o JOIN accounts a ON a.id = o.account_id)
		SELECT EXISTS (SELECT 1 FROM ordered) OR EXISTS (
			SELECT 1 FROM sessions WHERE public_id = $1 AND kind = 'device' AND ($2::bigint = 0 OR account_id = $2) AND revoked_at IS NOT NULL AND wipe)`,
		string(id), accountID, actor, now).Scan(&there)
	if err != nil {
		return false, fmt.Errorf("ordering a device to erase its mail: %w", err)
	}
	return there, nil
}

// MarkWipeSignaled records that a device was told to erase its mail, the first
// time it was.
func (s *Store) MarkWipeSignaled(ctx context.Context, sessionID int64, now time.Time) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE sessions SET wipe_signaled_at = $2 WHERE id = $1 AND wipe AND wipe_signaled_at IS NULL`, sessionID, now); err != nil {
		return fmt.Errorf("recording that session %d was told to erase: %w", sessionID, err)
	}
	return nil
}

// SessionCounts is how many sessions of each kind are alive, and how many that
// ended the revocation hook has not been told of.
type SessionCounts struct {
	Delegated, Device, HookPending int64
}

// CountSessions reads SessionCounts.
func (s *Store) CountSessions(ctx context.Context, now time.Time) (SessionCounts, error) {
	var c SessionCounts
	err := s.pool.QueryRow(ctx, `
		SELECT count(*) FILTER (WHERE kind = 'delegated' AND revoked_at IS NULL AND expires_at > $1 AND absolute_expires_at > $1),
		       count(*) FILTER (WHERE `+liveDevice+`),
		       count(*) FILTER (WHERE revoked_at IS NOT NULL AND hook_done_at IS NULL)
		  FROM sessions`, now).Scan(&c.Delegated, &c.Device, &c.HookPending)
	if err != nil {
		return SessionCounts{}, fmt.Errorf("counting sessions: %w", err)
	}
	return c, nil
}

// SessionLine is a session as `muuctl session list` shows it.
type SessionLine struct {
	PublicID   string
	Kind       string
	Email      string // empty once the account is gone
	Host       string
	Authn      string
	ClientName string
	DeviceName string
	Platform   string
	CreatedAt  time.Time
	LastSeenAt *time.Time
	RevokedAt  *time.Time
	Reason     string
	Wipe       bool
	SignaledAt *time.Time
	// Over is why it ended by itself, when nobody has recorded that yet.
	Over string
}

// ListSessions lists sessions, those of one account or, with 0, everybody's:
// live ones first, then what is left of the others.
func (s *Store) ListSessions(ctx context.Context, accountID int64, now time.Time) ([]SessionLine, error) {
	return s.listSessions(ctx, `$1::bigint = 0 OR s.account_id = $1
		 ORDER BY revoked_at IS NOT NULL, s.id`, accountID, now)
}

// maxDevicesListed bounds what a person is shown: every live session (there are
// at most maxDevicesPerAccount in the configuration) and the latest of the others.
const maxDevicesListed = 1100

// ListDevices lists the device sessions of one account: live ones first, then what
// is left of the others, the newest of each first.
func (s *Store) ListDevices(ctx context.Context, accountID int64, now time.Time) ([]SessionLine, error) {
	if accountID == 0 {
		return nil, errDeviceFilter // it means everybody to ListSessions
	}
	return s.listSessions(ctx, fmt.Sprintf(`s.account_id = $1 AND s.kind = 'device'
		 ORDER BY revoked_at IS NOT NULL, COALESCE(revoked_at, s.created_at) DESC, s.id DESC LIMIT %d`, maxDevicesListed), accountID, now)
}

func (s *Store) listSessions(ctx context.Context, which string, accountID int64, now time.Time) ([]SessionLine, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT public_id, s.kind, COALESCE(a.email, ''), COALESCE(host, ''), authn, COALESCE(client_name, ''),
		       COALESCE(device_name, ''), COALESCE(device_platform, ''), s.created_at, last_seen_at, revoked_at,
		       COALESCE(revoked_reason, ''), wipe, wipe_signaled_at,
		       CASE WHEN revoked_at IS NOT NULL THEN ''
		            WHEN absolute_expires_at <= $2 THEN $3
		            WHEN idle_expires_at <= $2 OR (s.kind = 'delegated' AND expires_at <= $2) THEN $4
		            ELSE '' END
		  FROM sessions s LEFT JOIN accounts a ON a.id = s.account_id
		 WHERE `+which, accountID, now, session.ReasonMaxLifetime, session.ReasonIdleExpired)
	if err != nil {
		return nil, fmt.Errorf("listing sessions: %w", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[SessionLine])
	if err != nil {
		return nil, fmt.Errorf("listing sessions: %w", err)
	}
	return out, nil
}

// DeviceNotice is a message owed to a mailbox about a session of its own.
type DeviceNotice struct {
	SessionID int64
	PublicID  string
	// AccountID is 0, and Email empty, once the account is gone.
	AccountID  int64
	Email      string
	Host       string
	DeviceName string
	ClientName string
	CreatedAt  time.Time
	// NewKind is that the owner was never told of a device of this app and platform.
	NewKind bool
}

// PendingDeviceNotices lists what is owed, by session, after the given one. The
// debt is written with the session itself (ExchangeOAuthCode).
func (s *Store) PendingDeviceNotices(ctx context.Context, afterID int64, limit int) ([]DeviceNotice, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT s.id, public_id, COALESCE(account_id, 0), COALESCE(a.email, ''), COALESCE(host, ''),
		       COALESCE(device_name, ''), COALESCE(client_name, ''), s.created_at,
		       NOT EXISTS (SELECT 1 FROM sessions o
		                    WHERE o.account_id = s.account_id AND o.notice_state = 'sent'
		                      AND o.client_name IS NOT DISTINCT FROM s.client_name
		                      AND o.device_platform IS NOT DISTINCT FROM s.device_platform)
		  FROM sessions s LEFT JOIN accounts a ON a.id = s.account_id
		 WHERE notice_state = 'pending' AND s.id > $1
		 ORDER BY s.id LIMIT $2`, afterID, limit)
	if err != nil {
		return nil, fmt.Errorf("listing the notices of new devices: %w", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[DeviceNotice])
	if err != nil {
		return nil, fmt.Errorf("listing the notices of new devices: %w", err)
	}
	return out, nil
}

// SettleDeviceNotice records what became of one.
func (s *Store) SettleDeviceNotice(ctx context.Context, sessionID int64, state string) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE sessions SET notice_state = $2 WHERE id = $1 AND notice_state = 'pending'`, sessionID, state); err != nil {
		return fmt.Errorf("settling the notice of session %d: %w", sessionID, err)
	}
	return nil
}
