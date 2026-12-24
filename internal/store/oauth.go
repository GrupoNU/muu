package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/session"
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

	// UsedAt is when the code was exchanged, and SessionID the session that came
	// of it (0 once that row is gone). Set by the exchange, not by the caller.
	UsedAt    *time.Time
	SessionID int64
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

// GetOAuthCode returns the code stored under a hash, used or expired as it may
// be, or ErrNotFound.
func (s *Store) GetOAuthCode(ctx context.Context, hash []byte) (OAuthCode, error) {
	c := OAuthCode{Hash: hash}
	err := s.pool.QueryRow(ctx, `
		SELECT account_id, host, client_hash, redirect_uri, code_challenge, dpop_jkt, scopes, authn,
		       COALESCE(app_password_id, 0), COALESCE(pw_marker, ''), COALESCE(device_name, ''),
		       COALESCE(device_platform, ''), created_at, expires_at, used_at, COALESCE(session_id, 0)
		  FROM oauth_codes WHERE code_hash = $1`, hash).Scan(&c.AccountID, &c.Host, &c.ClientHash, &c.RedirectURI,
		&c.CodeChallenge, &c.DPoPJKT, &c.Scopes, &c.Authn, &c.AppPasswordID, &c.PasswordMarker, &c.DeviceName,
		&c.DevicePlatform, &c.CreatedAt, &c.ExpiresAt, &c.UsedAt, &c.SessionID)
	if err != nil {
		return OAuthCode{}, notFound(err, "authorization code")
	}
	return c, nil
}

// DeviceGrant is what an exchange adds to its code to make a session.
type DeviceGrant struct {
	CodeHash []byte
	// ID is from NewDeviceID, TokenHash of the access token, and SealedKey what
	// the refresh tokens are derived from, sealed.
	ID        session.DeviceID
	TokenHash []byte
	SealedKey []byte
	// What the app says it is.
	ClientName string
	SoftwareID string
	UserAgent  string
	// IP is where it was created from, "" to keep none.
	IP string

	CreatedAt time.Time
	// ExpiresAt is the access token's. IdleExpiresAt and AbsoluteExpiresAt are
	// the session's; a zero AbsoluteExpiresAt is no ceiling.
	ExpiresAt         time.Time
	IdleExpiresAt     time.Time
	AbsoluteExpiresAt time.Time

	// MaxDevices is how many live ones the mailbox may have, this one included.
	MaxDevices int
	// Admit decides whether the account may have a session, looking at the row
	// as it is while it cannot change. Its error is returned as it is.
	Admit func(Account) error
}

// Why an exchange gives no session, besides ErrNotFound (no such code, or not
// any more) and what Admit says.
var (
	ErrCodeUsed       = errors.New("the authorization code was already exchanged")
	ErrTooManyDevices = errors.New("the mailbox has as many devices as it may")
)

// ExchangeOAuthCode uses a code up and creates its device session, with the
// notice that is owed about it and its audit line: all or nothing.
//
// The account is locked first, as DeleteAccount does. It holds back whatever
// would suspend it, or add another device, until this is done; afterwards they
// find the session there.
func (s *Store) ExchangeOAuthCode(ctx context.Context, g DeviceGrant) (Session, error) {
	var out Session
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		var accountID int64
		if err := tx.QueryRow(ctx, `SELECT account_id FROM oauth_codes WHERE code_hash = $1`, g.CodeHash).Scan(&accountID); err != nil {
			return notFound(err, "authorization code")
		}
		acct, err := scanAccount(tx.QueryRow(ctx, `SELECT `+accountColumns+` FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, accountID))
		if err != nil {
			return notFound(err, "account")
		}
		var used, expired bool
		if err := tx.QueryRow(ctx, `
			SELECT used_at IS NOT NULL, expires_at <= $2 FROM oauth_codes WHERE code_hash = $1 FOR UPDATE`,
			g.CodeHash, g.CreatedAt).Scan(&used, &expired); err != nil {
			return notFound(err, "authorization code")
		}
		switch {
		case used:
			return ErrCodeUsed
		case expired:
			return fmt.Errorf("authorization code: %w", ErrNotFound)
		}
		if err := g.Admit(acct); err != nil {
			return err
		}
		n, err := countLiveDevices(ctx, tx, accountID, g.CreatedAt)
		if err != nil {
			return err
		}
		if n >= g.MaxDevices {
			return ErrTooManyDevices
		}

		var absolute *time.Time
		if !g.AbsoluteExpiresAt.IsZero() {
			absolute = &g.AbsoluteExpiresAt
		}
		if out, err = scanSession(tx.QueryRow(ctx, `
			INSERT INTO sessions
			    (public_id, kind, authn, token_hash, account_id, host, scopes, created_at, expires_at,
			     idle_expires_at, absolute_expires_at, rt_key_sealed, dpop_jkt, client_hash,
			     app_password_id, credentials_checked_at, pw_marker, device_name, device_platform,
			     client_name, client_software_id, user_agent, created_ip, last_seen_ip, notice_state, paired_by)
			SELECT $2, $3, c.authn, $4, c.account_id, c.host, c.scopes, $5, $6,
			       $7, $8, $9, c.dpop_jkt, c.client_hash,
			       c.app_password_id, $5, c.pw_marker,
			       c.device_name, c.device_platform,
			       NULLIF($10::text, ''), NULLIF($11::text, ''), NULLIF($12::text, ''),
			       NULLIF($13::text, '')::inet, NULLIF($13::text, '')::inet, 'pending',
			       CASE WHEN c.authn = 'pairing' THEN 'web' END
			  FROM oauth_codes c WHERE c.code_hash = $1
			RETURNING `+sessionColumns,
			g.CodeHash, string(g.ID), session.KindDevice, g.TokenHash, g.CreatedAt, g.ExpiresAt,
			g.IdleExpiresAt, absolute, g.SealedKey, g.ClientName, g.SoftwareID, g.UserAgent, g.IP)); err != nil {
			return fmt.Errorf("creating a device session for account %d: %w", accountID, err)
		}
		if _, err := tx.Exec(ctx, `UPDATE oauth_codes SET used_at = $2, session_id = $3 WHERE code_hash = $1`,
			g.CodeHash, g.CreatedAt, out.ID); err != nil {
			return fmt.Errorf("using an authorization code up: %w", err)
		}
		// The marker is the one read during the sign-in (§5.19, "Regla de S2").
		_, err = tx.Exec(ctx, `
			INSERT INTO account_audit (actor_id, action, address, result, note)
			SELECT 'signin', 'session.create', $2, 'ok',
			       concat('device ', $3::text, ', ', authn, ', app ', $4::text, ', password last changed ', COALESCE(pw_marker, 'unknown'))
			  FROM oauth_codes WHERE code_hash = $1`, g.CodeHash, acct.Email, string(g.ID), g.ClientName)
		if err != nil {
			return fmt.Errorf("auditing a device session: %w", err)
		}
		return nil
	})
	if err != nil {
		return Session{}, err
	}
	return out, nil
}

// CountLiveDevices is how many device sessions of an account are alive.
func (s *Store) CountLiveDevices(ctx context.Context, accountID int64, now time.Time) (int, error) {
	return countLiveDevices(ctx, s.pool, accountID, now)
}

func countLiveDevices(ctx context.Context, q rowQuerier, accountID int64, now time.Time) (int, error) {
	var n int
	err := q.QueryRow(ctx, `SELECT count(*) FROM sessions WHERE account_id = $2 AND `+liveDevice,
		now, accountID).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("counting the device sessions of account %d: %w", accountID, err)
	}
	return n, nil
}

// AuditPairing records that the owner of a mailbox let a phone in from the webmail,
// or did not.
func (s *Store) AuditPairing(ctx context.Context, accountID int64, approved bool, device string) error {
	action, result := "pairing.deny", "refused"
	if approved {
		action, result = "pairing.approve", "ok"
	}
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO account_audit (actor_id, action, address, result, note)
		SELECT 'web', $2, email, $3, $4 FROM accounts WHERE id = $1`, accountID, action, result, device); err != nil {
		return fmt.Errorf("auditing a pairing of account %d: %w", accountID, err)
	}
	return nil
}
