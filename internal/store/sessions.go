package store

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"

	"github.com/GrupoNU/muu/internal/session"
)

// Sessions (migrations 0013 and 0018; docs/specs/L2-device-sessions.md §5.10).
// One table holds every kind: a portal's delegated sessions and a phone's
// device sessions. The HTTP layer owns token formats, hashing and every policy
// decision; this file owns the rows.
//
// Every method takes the caller's clock (`now`) rather than reading the
// database's. Two reasons: the server's expiry arithmetic (TTL, renewal grace,
// absolute lifetime, JWT skew) is done in Go against ONE clock, and a second
// clock on the SQL side would let the two disagree by whatever the hosts drift;
// and the server's tests run against a fake clock, which a `now()` in SQL
// would silently ignore.

// Session is one row of sessions.
type Session struct {
	ID int64
	// PublicID is what the session is named by outside the server: "ss_" or
	// "dv_" plus 22 base64url characters.
	PublicID string
	// Kind is one of the session.Kind constants.
	Kind      string
	TokenHash []byte
	// AccountID is 0 in a tombstone whose account is gone.
	AccountID int64
	// Host is the front door the session was created on; empty in delegated
	// rows older than migration 0018.
	Host string
	// Issuer is the portal of a delegated session; empty for any other kind.
	Issuer string
	// Scopes is what was granted. Empty means nothing.
	Scopes []string
	// Authn is what the person proved: one of the Authn constants.
	Authn     string
	CreatedAt time.Time
	// ExpiresAt is the expiry of the token behind TokenHash. For a delegated
	// session that is also the session's (it slides); a device session outlives
	// it.
	ExpiresAt time.Time
	// AbsoluteExpiresAt is the ceiling no renewal passes. Zero means none, which
	// only a device session may have.
	AbsoluteExpiresAt time.Time
	RevokedAt         *time.Time
	// RevokedReason is one of the session.Reason constants, or empty for a row
	// revoked before reasons were recorded.
	RevokedReason string
	// Wipe asks the device to erase what it holds of this session.
	Wipe       bool
	LastSeenAt *time.Time
}

// What a person proved to get a session (sessions.authn).
const (
	AuthnDelegated       = "delegated"
	AuthnMailboxPassword = "mailbox_password"
	AuthnAppPassword     = "app_password"
	AuthnUnverified      = "unverified"
	AuthnPairing         = "pairing"
)

const sessionColumns = `id, public_id, kind, token_hash, COALESCE(account_id, 0),
	COALESCE(host, ''), COALESCE(issuer, ''), scopes, authn, created_at, expires_at,
	absolute_expires_at, revoked_at, COALESCE(revoked_reason, ''), wipe, last_seen_at`

// delegatedPublicIDPrefix starts the public id of a delegated session; device
// sessions use "dv_".
const delegatedPublicIDPrefix = "ss_"

// newPublicID returns prefix plus 128 random bits, never reused.
func newPublicID(prefix string) (string, error) {
	raw := make([]byte, 16)
	if _, err := rand.Read(raw); err != nil {
		return "", fmt.Errorf("generating a session id: %w", err)
	}
	return prefix + base64.RawURLEncoding.EncodeToString(raw), nil
}

// CreateDelegatedSession inserts a delegated session and returns it with its
// ids. Kind, PublicID and Authn are this method's, whatever d carries.
func (s *Store) CreateDelegatedSession(ctx context.Context, d Session) (Session, error) {
	publicID, err := newPublicID(delegatedPublicIDPrefix)
	if err != nil {
		return Session{}, err
	}
	row := s.pool.QueryRow(ctx, `
		INSERT INTO sessions
		    (public_id, kind, authn, token_hash, account_id, host, issuer, scopes,
		     created_at, expires_at, absolute_expires_at)
		VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), $7, $8, $9, $10, $11)
		RETURNING `+sessionColumns,
		publicID, session.KindDelegated, AuthnDelegated, d.TokenHash, d.AccountID, d.Host, d.Issuer,
		append([]string{}, d.Scopes...), d.CreatedAt, d.ExpiresAt, d.AbsoluteExpiresAt)
	out, err := scanSession(row)
	if err != nil {
		return Session{}, fmt.Errorf("creating delegated session for account %d: %w", d.AccountID, err)
	}
	return out, nil
}

// GetDelegatedSession looks a DELEGATED session up by its token hash, whatever
// its state: the caller decides what "expired" and "revoked" mean, so it can
// answer a renewal grace and a hard revocation differently. ErrNotFound when no
// delegated row carries the hash, including when a row of another kind does:
// each credential scheme resolves one kind (§5.9).
func (s *Store) GetDelegatedSession(ctx context.Context, tokenHash []byte) (Session, error) {
	row := s.pool.QueryRow(ctx, `
		SELECT `+sessionColumns+` FROM sessions WHERE token_hash = $1 AND kind = $2`,
		tokenHash, session.KindDelegated)
	out, err := scanSession(row)
	if err != nil {
		return Session{}, notFound(err, "delegated session")
	}
	return out, nil
}

// TouchSession records that the session was used. Best-effort and throttled by
// the caller; a failure here never fails a request.
func (s *Store) TouchSession(ctx context.Context, id int64, now time.Time) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE sessions SET last_seen_at = $2 WHERE id = $1`, id, now)
	if err != nil {
		return fmt.Errorf("touching session %d: %w", id, err)
	}
	return nil
}

// SetDelegatedSessionExpiry moves a session's sliding expiry — the renewal
// path uses it to give the OLD token its 60 s grace instead of killing it.
func (s *Store) SetDelegatedSessionExpiry(ctx context.Context, id int64, expiresAt time.Time) error {
	tag, err := s.pool.Exec(ctx, `
		UPDATE sessions SET expires_at = $2 WHERE id = $1 AND kind = $3 AND revoked_at IS NULL`,
		id, expiresAt, session.KindDelegated)
	if err != nil {
		return fmt.Errorf("setting expiry of delegated session %d: %w", id, err)
	}
	if tag.RowsAffected() == 0 {
		return fmt.Errorf("setting expiry of delegated session %d: %w", id, ErrNotFound)
	}
	return nil
}

// SessionFilter names the sessions to revoke. Every field that is set narrows
// it, and it must name one session or one account.
type SessionFilter struct {
	ID        int64
	AccountID int64
	Kind      string
	Issuer    string
}

// RevokeSessions ends every live session the filter names, recording why, and
// returns how many were alive. It is the one place a session is revoked;
// deleting an account does the same inside its own transaction (DeleteAccount).
//
// Idempotent: a session already revoked keeps its first reason, and revoking
// nothing is not an error, because a sign-out must never fail on the user
// (accounts contract §3.5). A delegated session past its expiry is already over
// and is not counted; a device session is not, because its expires_at is only
// its access token's.
func (s *Store) RevokeSessions(ctx context.Context, f SessionFilter, reason string, wipe bool, now time.Time) (int64, error) {
	if f.ID == 0 && f.AccountID == 0 {
		return 0, errors.New("revoking sessions: the filter names neither a session nor an account")
	}
	tag, err := s.pool.Exec(ctx, `
		UPDATE sessions SET revoked_at = $1, revoked_reason = $2, wipe = $3
		 WHERE revoked_at IS NULL
		   AND ($4::bigint = 0 OR id = $4)
		   AND ($5::bigint = 0 OR account_id = $5)
		   AND ($6::text = '' OR kind = $6)
		   AND ($7::text = '' OR issuer = $7)
		   AND (kind <> 'delegated' OR expires_at > $1)`,
		now, reason, wipe, f.ID, f.AccountID, f.Kind, f.Issuer)
	if err != nil {
		return 0, fmt.Errorf("revoking sessions (%s) of account %d: %w", reason, f.AccountID, err)
	}
	return tag.RowsAffected(), nil
}

// revokeAllForDeletion revokes whatever the account still has, inside the
// transaction that deletes it. Every kind and every state, unlike
// RevokeSessions: a row that is merely expired would violate
// sessions_live_has_account as surely as a live one.
func revokeAllForDeletion(ctx context.Context, tx pgx.Tx, accountID int64, now time.Time) error {
	_, err := tx.Exec(ctx, `
		UPDATE sessions SET revoked_at = $2, revoked_reason = $3, wipe = (kind = 'device')
		 WHERE account_id = $1 AND revoked_at IS NULL`,
		accountID, now, session.ReasonAccountDeleted)
	return err
}

// DelegatedSignInLive reports whether any session of one sign-in is live.
// Renewals copy the issuer and the absolute expiry unchanged, so the two name
// the whole chain (jmaphttp's sessionKey).
func (s *Store) DelegatedSignInLive(ctx context.Context, accountID int64, issuer string, absoluteExpiresAt, now time.Time) (bool, error) {
	var live bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM sessions
		 WHERE account_id = $1 AND issuer = $2 AND absolute_expires_at = $3 AND kind = 'delegated'
		   AND revoked_at IS NULL AND expires_at > $4 AND absolute_expires_at > $4)`,
		accountID, issuer, absoluteExpiresAt, now).Scan(&live)
	if err != nil {
		return false, fmt.Errorf("checking a delegated sign-in of account %d: %w", accountID, err)
	}
	return live, nil
}

// CountActiveDelegatedSessions is the sessions-active gauge's source: delegated
// rows neither revoked nor expired at `now`.
func (s *Store) CountActiveDelegatedSessions(ctx context.Context, now time.Time) (int64, error) {
	var n int64
	err := s.pool.QueryRow(ctx, `
		SELECT count(*) FROM sessions
		 WHERE kind = 'delegated' AND revoked_at IS NULL
		   AND expires_at > $1 AND absolute_expires_at > $1`, now).Scan(&n)
	if err != nil {
		return 0, fmt.Errorf("counting active delegated sessions: %w", err)
	}
	return n, nil
}

// ConsumeDelegatedJTI records an accepted token id and reports whether it was
// FRESH. False means the (issuer, jti) pair was already recorded — a replay —
// and the caller must refuse the token.
//
// The insert IS the check: ON CONFLICT DO NOTHING turns the primary key into
// the replay test, atomically, so two concurrent presentations of one token
// can never both be admitted. Expired rows are swept in the same call, which
// keeps the table a few minutes deep without a background job; the sweep is
// bounded by the index on expires_at.
//
// retainUntil is how long the pair is remembered, and it is the CALLER's to
// choose: it must cover every instant the caller would still accept the
// token. That is exp PLUS the verifier's clock skew, not exp — a row swept
// at exp let the same token be presented again during the skew and mint a
// second session (AUTH-3). The column keeps its name; what it holds is the
// retention deadline.
func (s *Store) ConsumeDelegatedJTI(ctx context.Context, issuer, jti string, retainUntil, now time.Time) (bool, error) {
	if _, err := s.pool.Exec(ctx, `DELETE FROM delegated_jti WHERE expires_at < $1`, now); err != nil {
		return false, fmt.Errorf("sweeping delegated jti cache: %w", err)
	}
	tag, err := s.pool.Exec(ctx, `
		INSERT INTO delegated_jti (issuer, jti, expires_at) VALUES ($1, $2, $3)
		ON CONFLICT (issuer, jti) DO NOTHING`, issuer, jti, retainUntil)
	if err != nil {
		return false, fmt.Errorf("recording delegated jti: %w", err)
	}
	return tag.RowsAffected() == 1, nil
}

func scanSession(row scanner) (Session, error) {
	var d Session
	var absolute *time.Time
	err := row.Scan(&d.ID, &d.PublicID, &d.Kind, &d.TokenHash, &d.AccountID,
		&d.Host, &d.Issuer, &d.Scopes, &d.Authn, &d.CreatedAt, &d.ExpiresAt,
		&absolute, &d.RevokedAt, &d.RevokedReason, &d.Wipe, &d.LastSeenAt)
	if absolute != nil {
		d.AbsoluteExpiresAt = *absolute
	}
	return d, err
}

// liveDevice is what makes a device session alive at $1: not revoked, and
// inside both its limits. expires_at is deliberately absent: it is the access
// token's, and a phone in a pocket has an expired one most of the time.
const liveDevice = `kind = 'device' AND revoked_at IS NULL
	AND (idle_expires_at IS NULL OR idle_expires_at > $1)
	AND (absolute_expires_at IS NULL OR absolute_expires_at > $1)`

// SessionDirectory answers internal/session's questions from the store.
type SessionDirectory struct {
	Store *Store
	// Now overrides the clock in tests; nil means time.Now.
	Now func() time.Time
}

var _ session.Directory = SessionDirectory{}

func (d SessionDirectory) now() time.Time {
	if d.Now != nil {
		return d.Now()
	}
	return time.Now()
}

// ActiveDevice implements session.Directory.
func (d SessionDirectory) ActiveDevice(ctx context.Context, sessionID int64) (bool, error) {
	var live bool
	err := d.Store.pool.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM sessions WHERE id = $2 AND `+liveDevice+`)`,
		d.now(), sessionID).Scan(&live)
	if err != nil {
		return false, fmt.Errorf("checking device session %d: %w", sessionID, err)
	}
	return live, nil
}

// DevicesOfAccount implements session.Directory, oldest first.
func (d SessionDirectory) DevicesOfAccount(ctx context.Context, accountID int64) ([]session.Info, error) {
	rows, err := d.Store.pool.Query(ctx, `
		SELECT id, public_id, kind, account_id, host, COALESCE(device_platform, ''), scopes
		  FROM sessions WHERE account_id = $2 AND `+liveDevice+` ORDER BY id`,
		d.now(), accountID)
	if err != nil {
		return nil, fmt.Errorf("listing the device sessions of account %d: %w", accountID, err)
	}
	defer rows.Close()
	var out []session.Info
	for rows.Next() {
		var i session.Info
		var scopes []string
		if err := rows.Scan(&i.SessionID, &i.ID, &i.Kind, &i.PrincipalAccountID, &i.Host, &i.Platform, &scopes); err != nil {
			return nil, fmt.Errorf("listing the device sessions of account %d: %w", accountID, err)
		}
		out = append(out, i.WithScopes(scopes...))
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("listing the device sessions of account %d: %w", accountID, err)
	}
	return out, nil
}
