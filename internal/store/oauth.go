package store

import (
	"context"
	"fmt"
	"time"
)

// OAuthCode is one authorization code: everything the exchange has to present
// again, and what the sign-in established (docs/specs/L2-device-sessions.md
// §5.6).
type OAuthCode struct {
	// Hash is SHA-256 of the code; the code itself is never stored.
	Hash          []byte
	AccountID     int64
	Host          string
	ClientHash    []byte
	RedirectURI   string
	CodeChallenge string
	DPoPJKT       string
	Scopes        []string
	// Authn is one of the Authn constants. AuthnUnverified makes a session with
	// a fixed end, whatever refreshes it.
	Authn string
	// AppPasswordID is the app password the session is tied to, 0 for none.
	AppPasswordID int64
	// PasswordMarker is Mailcow's record of the last password change as it was
	// between the two LOGINs of the sign-in.
	PasswordMarker string
	DeviceName     string
	DevicePlatform string
	CreatedAt      time.Time
	ExpiresAt      time.Time
}

// CreateOAuthCode stores a code, and forgets the ones that have expired: with
// that the table holds ten minutes of sign-ins without a job of its own.
func (s *Store) CreateOAuthCode(ctx context.Context, c OAuthCode) error {
	if _, err := s.pool.Exec(ctx, `DELETE FROM oauth_codes WHERE expires_at < $1`, c.CreatedAt); err != nil {
		return fmt.Errorf("sweeping authorization codes: %w", err)
	}
	_, err := s.pool.Exec(ctx, `
		INSERT INTO oauth_codes
		    (code_hash, account_id, host, client_hash, redirect_uri, code_challenge, dpop_jkt,
		     scopes, authn, app_password_id, pw_marker, device_name, device_platform, created_at, expires_at)
		VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NULLIF($10::bigint, 0), NULLIF($11::text, ''),
		        NULLIF($12::text, ''), NULLIF($13::text, ''), $14, $15)`,
		c.Hash, c.AccountID, c.Host, c.ClientHash, c.RedirectURI, c.CodeChallenge, c.DPoPJKT,
		append([]string{}, c.Scopes...), c.Authn, c.AppPasswordID, c.PasswordMarker,
		c.DeviceName, c.DevicePlatform, c.CreatedAt, c.ExpiresAt)
	if err != nil {
		return fmt.Errorf("storing an authorization code for account %d: %w", c.AccountID, err)
	}
	return nil
}

// CountLiveDevices is how many device sessions of an account are alive.
func (s *Store) CountLiveDevices(ctx context.Context, accountID int64, now time.Time) (int, error) {
	var n int
	err := s.pool.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE account_id = $2 AND `+liveDevice,
		now, accountID).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("counting the device sessions of account %d: %w", accountID, err)
	}
	return n, nil
}
