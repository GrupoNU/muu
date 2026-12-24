package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/session"
)

// The refresh side of a device session (docs/specs/L2-device-sessions.md §5.8).
// The rules are internal/oauth's; this keeps one decision at a time.

// Rotation is what a session remembers of its refresh tokens. The same fields as
// oauth.Rotation, which explains them.
type Rotation struct {
	Generation uint32
	Confirmed  bool
	Retried    bool
	Streak     int
}

// Device is a device session as a refresh sees it.
type Device struct {
	Session
	// Account is as it is now; zero once it is gone.
	Account    Account
	ClientHash []byte
	// SealedKey is what the refresh tokens are derived from, sealed.
	SealedKey []byte
	Rotation  Rotation

	// PasswordMarker is Mailcow's record of the last change of the mailbox
	// password as it was at the sign-in; empty if it was not known.
	PasswordMarker string
	// AppPasswordID is the app password the session is tied to, 0 for none.
	AppPasswordID int64
	// CredentialsCheckedAt is when Mailcow last said that all of the above is as
	// it was.
	CredentialsCheckedAt time.Time
}

// DeviceChange is what a refresh leaves written.
type DeviceChange struct {
	// Revoke ends the session instead, with one of the session.Reason codes.
	Revoke string
	// Evidence is why the tokens of a session that is ended seem to have been
	// copied, in words for the audit. Empty when that is not the reason.
	Evidence string

	Rotation Rotation
	// TokenHash and ExpiresAt are of the new access token.
	TokenHash []byte
	ExpiresAt time.Time
	// KeepNewest keeps the newest access token working as the previous one until
	// it expires. Without it that one stops now, and the previous one, if any, is
	// left alone.
	KeepNewest bool

	IdleExpiresAt time.Time
	// Trusted ends the observation (§5.19-5), if it was still on.
	Trusted bool
	// CredentialsChecked records that Mailcow has just said that what the session
	// was opened with still holds.
	CredentialsChecked bool
}

// UpdateDevice reads a device session, has decide say what becomes of it, and
// writes that, with the row locked all along: of two refreshes at once, the
// second sees what the first did. When decide fails nothing is written and its
// error is returned as it is. ErrNotFound when there is no such session.
func (s *Store) UpdateDevice(ctx context.Context, id session.DeviceID, now time.Time, decide func(Device) (DeviceChange, error)) error {
	return s.InTx(ctx, func(tx pgx.Tx) error {
		var d Device
		var err error
		if d.Session, err = scanSession(tx.QueryRow(ctx, `
			SELECT `+sessionColumns+`, client_hash, rt_key_sealed, rt_gen, rt_confirmed, rt_gen_retried, rt_retry_streak,
			       COALESCE(pw_marker, ''), COALESCE(app_password_id, 0), COALESCE(credentials_checked_at, created_at)
			  FROM sessions WHERE public_id = $1 AND kind = $2 FOR UPDATE`, string(id), session.KindDevice),
			&d.ClientHash, &d.SealedKey, &d.Rotation.Generation, &d.Rotation.Confirmed, &d.Rotation.Retried, &d.Rotation.Streak,
			&d.PasswordMarker, &d.AppPasswordID, &d.CredentialsCheckedAt); err != nil {
			return notFound(err, "device session")
		}
		// Read, not locked. Whatever suspends the account ends its sessions
		// afterwards, and waits for this row.
		if d.AccountID != 0 {
			if d.Account, err = scanAccount(tx.QueryRow(ctx, `SELECT `+accountColumns+` FROM accounts WHERE id = $1`, d.AccountID)); err != nil {
				return notFound(err, "account")
			}
		}
		c, err := decide(d)
		if err != nil {
			return err
		}
		if c.Revoke != "" {
			return revokeDevice(ctx, tx, d, c, now)
		}
		tag, err := tx.Exec(ctx, `
			UPDATE sessions SET
			       prev_token_hash       = CASE WHEN $2 THEN token_hash ELSE prev_token_hash END,
			       prev_token_gen        = CASE WHEN $2 THEN token_gen  ELSE prev_token_gen END,
			       prev_token_expires_at = CASE WHEN $2 THEN expires_at ELSE prev_token_expires_at END,
			       token_hash = $3, token_gen = $4, expires_at = $5,
			       rt_gen = $4, rt_confirmed = $6, rt_gen_retried = $7, rt_retry_streak = $8,
			       idle_expires_at = $9, trusted_at = CASE WHEN $10 THEN COALESCE(trusted_at, $11) ELSE trusted_at END,
			       credentials_checked_at = CASE WHEN $12 THEN $11 ELSE credentials_checked_at END
			 WHERE id = $1 AND revoked_at IS NULL`,
			d.ID, c.KeepNewest, c.TokenHash, c.Rotation.Generation, c.ExpiresAt,
			c.Rotation.Confirmed, c.Rotation.Retried, c.Rotation.Streak, c.IdleExpiresAt, c.Trusted, now, c.CredentialsChecked)
		if err != nil {
			return fmt.Errorf("refreshing session %d: %w", d.ID, err)
		}
		if tag.RowsAffected() == 0 {
			return fmt.Errorf("refreshing session %d: %w", d.ID, ErrNotFound)
		}
		return nil
	})
}

func revokeDevice(ctx context.Context, tx pgx.Tx, d Device, c DeviceChange, now time.Time) error {
	if _, err := tx.Exec(ctx, `
		UPDATE sessions SET revoked_at = $2, revoked_reason = $3 WHERE id = $1 AND revoked_at IS NULL`,
		d.ID, now, c.Revoke); err != nil {
		return fmt.Errorf("revoking session %d: %w", d.ID, err)
	}
	action, note := "session.revoke", "device "+d.PublicID
	if c.Evidence != "" {
		action, note = "session.reuse_detected", note+": "+c.Evidence
	}
	if _, err := tx.Exec(ctx, `
		INSERT INTO account_audit (actor_id, action, address, result, reason, note)
		SELECT 'device', $4::text, email, 'ok', $2, $3 FROM accounts WHERE id = $1`,
		d.AccountID, c.Revoke, note, action); err != nil {
		return fmt.Errorf("auditing the end of session %d: %w", d.ID, err)
	}
	return nil
}

// ConfirmDevice records that the newest access token of a session is in use: the
// answer that brought it arrived, and the one before it has a minute left for
// what is still on its way (rule R3).
//
// It reports whether that token still opens the session. It may not: a refresh
// can have replaced it since the caller looked, and one that repeats a lost
// answer takes the token back precisely because nobody had used it.
//
// The first use of all is what makes a session of a sign-in: until then it is
// kept for a day (DeviceGrant.IdleExpiresAt), and from then until idleUntil.
func (s *Store) ConfirmDevice(ctx context.Context, tokenHash []byte, now, previousUntil, idleUntil time.Time) (bool, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE sessions SET rt_confirmed = true, prev_token_expires_at = LEAST(prev_token_expires_at, $2),
		       idle_expires_at = CASE WHEN rt_gen = 0 AND NOT rt_confirmed THEN $3 ELSE idle_expires_at END
		 WHERE token_hash = $1 AND kind = 'device' AND revoked_at IS NULL`, tokenHash, previousUntil, idleUntil)
	if err != nil {
		return false, fmt.Errorf("confirming the tokens of a session: %w", err)
	}
	if tag.RowsAffected() > 0 {
		return true, nil
	}
	sess, err := s.GetDeviceSession(ctx, tokenHash)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	return err == nil && sess.RevokedAt == nil && sess.ExpiresAt.After(now), err
}

// SealedDeviceKey is the sealed key of one session.
type SealedDeviceKey struct {
	SessionID int64
	PublicID  string
	Sealed    []byte
}

// SealedDeviceKeys lists the sealed keys of the device sessions that have not
// ended, by id, for `muuctl key rotate`.
func (s *Store) SealedDeviceKeys(ctx context.Context, afterID int64, limit int) ([]SealedDeviceKey, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, public_id, rt_key_sealed FROM sessions
		 WHERE kind = 'device' AND revoked_at IS NULL AND id > $1 ORDER BY id LIMIT $2`, afterID, limit)
	if err != nil {
		return nil, fmt.Errorf("listing the keys of device sessions: %w", err)
	}
	out, err := pgx.CollectRows(rows, pgx.RowToStructByPos[SealedDeviceKey])
	if err != nil {
		return nil, fmt.Errorf("listing the keys of device sessions: %w", err)
	}
	return out, nil
}

// ResealDeviceKey replaces a sealed key by the same one sealed anew, unless the
// row no longer holds what was read.
func (s *Store) ResealDeviceKey(ctx context.Context, sessionID int64, was, sealed []byte) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE sessions SET rt_key_sealed = $3 WHERE id = $1 AND rt_key_sealed = $2`, sessionID, was, sealed); err != nil {
		return fmt.Errorf("re-sealing the key of session %d: %w", sessionID, err)
	}
	return nil
}
