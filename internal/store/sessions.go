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

	// The rest is only of a device session.

	// IdleExpiresAt is the inactivity limit. Zero means none.
	IdleExpiresAt time.Time
	// DPoPJKT is the thumbprint of the key every request has to prove.
	DPoPJKT string
	// TrustedAt is when the session stopped being under observation (§5.19-5);
	// nil means that it still is.
	TrustedAt *time.Time
	// Platform is what the app said it runs on. Not verified.
	Platform string
	// Previous says that the token it was found by is the one before the newest,
	// whose hash and expiry are then in TokenHash and ExpiresAt. Unconfirmed says
	// that the newest has never been used (Rotation.Confirmed).
	Previous    bool
	Unconfirmed bool
}

// Over reports whether a device session has ended by itself, and why: one of the
// session.Reason codes, or "". That its access token expired is another matter.
func (s Session) Over(now time.Time) string {
	switch {
	case !s.AbsoluteExpiresAt.IsZero() && !s.AbsoluteExpiresAt.After(now):
		return session.ReasonMaxLifetime
	case !s.IdleExpiresAt.IsZero() && !s.IdleExpiresAt.After(now):
		return session.ReasonIdleExpired
	}
	return ""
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
	absolute_expires_at, revoked_at, COALESCE(revoked_reason, ''), wipe, last_seen_at,
	idle_expires_at, COALESCE(dpop_jkt, ''), trusted_at, COALESCE(device_platform, '')`

// What the public id of a session starts with, by its kind.
const (
	delegatedPublicIDPrefix = "ss_"
	devicePublicIDPrefix    = "dv_"
)

// NewDeviceID returns the public id for a device session about to be created. It
// is drawn before the row because the refresh token is made from it.
func NewDeviceID() (session.DeviceID, error) {
	id, err := newPublicID(devicePublicIDPrefix)
	return session.DeviceID(id), err
}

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
	out, err := insertDelegated(ctx, s.pool, d)
	if err != nil {
		return Session{}, fmt.Errorf("creating delegated session for account %d: %w", d.AccountID, err)
	}
	return out, nil
}

// RenewDelegatedSession replaces the session oldID with d and leaves the old
// token working until graceUntil at most. ErrNotFound when the old session has
// been revoked or its account is gone: then nothing is created.
//
// The two happen together because of a revocation arriving in between. With the
// old row read first and the new one inserted later, a sign-out could end the
// old session and miss the new one, which then lived for hours. Here the old
// row stays locked until the new one is committed, and RevokeSessions, which
// waits for that lock, looks again afterwards.
func (s *Store) RenewDelegatedSession(ctx context.Context, oldID int64, d Session, graceUntil time.Time) (Session, error) {
	var out Session
	err := s.InTx(ctx, func(tx pgx.Tx) error {
		// The account before the session, the order DeleteAccount locks them in.
		var id int64
		if err := tx.QueryRow(ctx, `SELECT id FROM accounts WHERE id = $1 FOR KEY SHARE`, d.AccountID).Scan(&id); err != nil {
			return notFound(err, "account")
		}
		tag, err := tx.Exec(ctx, `
			UPDATE sessions SET expires_at = LEAST(expires_at, $3)
			 WHERE id = $1 AND account_id = $2 AND kind = 'delegated' AND revoked_at IS NULL`,
			oldID, d.AccountID, graceUntil)
		if err != nil {
			return err
		}
		if tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		out, err = insertDelegated(ctx, tx, d)
		return err
	})
	if err != nil {
		return Session{}, fmt.Errorf("renewing session %d: %w", oldID, err)
	}
	return out, nil
}

// rowQuerier is a pool or a transaction.
type rowQuerier interface {
	QueryRow(ctx context.Context, sql string, args ...any) pgx.Row
}

func insertDelegated(ctx context.Context, q rowQuerier, d Session) (Session, error) {
	publicID, err := newPublicID(delegatedPublicIDPrefix)
	if err != nil {
		return Session{}, err
	}
	return scanSession(q.QueryRow(ctx, `
		INSERT INTO sessions
		    (public_id, kind, authn, token_hash, account_id, host, issuer, scopes,
		     created_at, expires_at, absolute_expires_at)
		VALUES ($1, $2, $3, $4, $5, NULLIF($6, ''), $7, $8, $9, $10, $11)
		RETURNING `+sessionColumns,
		publicID, session.KindDelegated, AuthnDelegated, d.TokenHash, d.AccountID, d.Host, d.Issuer,
		append([]string{}, d.Scopes...), d.CreatedAt, d.ExpiresAt, d.AbsoluteExpiresAt))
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

// GetDeviceSession looks a DEVICE session up by the hash of its access token,
// whatever its state: a revoked one has something to tell its device.
// ErrNotFound when no device row carries the hash, including when a row of
// another kind does: each credential scheme resolves one kind (§5.9).
func (s *Store) GetDeviceSession(ctx context.Context, tokenHash []byte) (Session, error) {
	var previous, confirmed bool
	var previousExpires *time.Time
	out, err := scanSession(s.pool.QueryRow(ctx, `
		SELECT `+sessionColumns+`, prev_token_hash IS NOT DISTINCT FROM $1, rt_confirmed, prev_token_expires_at
		  FROM sessions WHERE (token_hash = $1 OR prev_token_hash = $1) AND kind = $2`,
		tokenHash, session.KindDevice), &previous, &confirmed, &previousExpires)
	if err != nil {
		return Session{}, notFound(err, "device session")
	}
	out.Previous, out.Unconfirmed = previous, !confirmed
	if previous {
		out.TokenHash, out.ExpiresAt = tokenHash, time.Time{}
		if previousExpires != nil {
			out.ExpiresAt = *previousExpires
		}
	}
	return out, nil
}

// GetDeviceSessionByID is GetDeviceSession for what a device session left open:
// a stream, a short-lived token.
func (s *Store) GetDeviceSessionByID(ctx context.Context, id int64) (Session, error) {
	out, err := scanSession(s.pool.QueryRow(ctx, `
		SELECT `+sessionColumns+` FROM sessions WHERE id = $1 AND kind = $2`, id, session.KindDevice))
	if err != nil {
		return Session{}, notFound(err, fmt.Sprintf("device session %d", id))
	}
	return out, nil
}

// TouchDevice records that a device session was used, and from where unless ip is
// "". Best-effort and throttled by the caller, like TouchSession.
func (s *Store) TouchDevice(ctx context.Context, id int64, now time.Time, ip string) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE sessions SET last_seen_at = $2, last_seen_ip = COALESCE(NULLIF($3::text, '')::inet, last_seen_ip)
		 WHERE id = $1`, id, now, ip); err != nil {
		return fmt.Errorf("touching session %d: %w", id, err)
	}
	return nil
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

// SessionFilter names the sessions to revoke. Every field that is set narrows
// it, and it must name one session or one account.
type SessionFilter struct {
	ID        int64
	AccountID int64
	Kind      string
	Issuer    string
	// AbsoluteExpiresAt, with the account and the issuer, names one delegated
	// sign-in: the session it began with and every renewal of it, which copy
	// the two unchanged.
	AbsoluteExpiresAt time.Time
}

// RevokeSessions ends every session the filter names, recording why, and
// returns how many were alive. It is the one place a session is revoked;
// deleting an account does the same inside its own transaction (DeleteAccount).
// wipe asks the devices among them to erase their local mail.
//
// Idempotent: a session already revoked keeps its first reason, and revoking
// nothing is not an error, because a sign-out must never fail on the user
// (accounts contract §3.5). A delegated session past its expiry is marked but
// not counted: it was over. A device session is counted, because its expires_at
// is only its access token's.
//
// It repeats until it finds nothing to revoke. A renewal in progress holds the
// old row, so the first pass waits for it, but does not see the row it added:
// the pass after does (RenewDelegatedSession).
//
// Ending what an account has also withdraws the authorization codes nobody
// exchanged yet: each is a session about to begin. They go first, because an
// exchange in progress holds its code, so that its session is there to be found.
func (s *Store) RevokeSessions(ctx context.Context, f SessionFilter, reason string, wipe bool, now time.Time) (int64, error) {
	if f.ID == 0 && f.AccountID == 0 {
		return 0, errors.New("revoking sessions: the filter names neither a session nor an account")
	}
	var absolute *time.Time
	if !f.AbsoluteExpiresAt.IsZero() {
		absolute = &f.AbsoluteExpiresAt
	}
	if f.AccountID != 0 && f.ID == 0 && f.Issuer == "" && f.Kind != session.KindDelegated {
		if _, err := s.pool.Exec(ctx, `
			DELETE FROM oauth_codes WHERE account_id = $1 AND used_at IS NULL`, f.AccountID); err != nil {
			return 0, fmt.Errorf("withdrawing the authorization codes of account %d: %w", f.AccountID, err)
		}
	}
	var total int64
	for {
		var ended, live int64
		err := s.pool.QueryRow(ctx, `
			WITH ended AS (
				UPDATE sessions SET revoked_at = $1, revoked_reason = $2, wipe = ($3 AND kind = 'device')
				 WHERE revoked_at IS NULL
				   AND ($4::bigint = 0 OR id = $4)
				   AND ($5::bigint = 0 OR account_id = $5)
				   AND ($6::text = '' OR kind = $6)
				   AND ($7::text = '' OR issuer = $7)
				   AND ($8::timestamptz IS NULL OR absolute_expires_at = $8)
				RETURNING id, public_id, account_id, kind, kind <> 'delegated' OR expires_at > $1 AS live),
			audited AS (
				INSERT INTO account_audit (actor_id, action, address, result, reason, note)
				SELECT 'muud', 'session.revoke', a.email, 'ok', $2::text, 'device ' || e.public_id
				  FROM ended e JOIN accounts a ON a.id = e.account_id WHERE e.kind = 'device')
			SELECT count(*), count(*) FILTER (WHERE live) FROM ended`,
			now, reason, wipe, f.ID, f.AccountID, f.Kind, f.Issuer, absolute).Scan(&ended, &live)
		if err != nil {
			return total, fmt.Errorf("revoking sessions (%s) of account %d: %w", reason, f.AccountID, err)
		}
		if ended == 0 {
			return total, nil
		}
		total += live
	}
}

// revokeForDeletion revokes whatever the account still has, inside the
// transaction that deletes it, and orders its devices to erase their mail.
//
// That includes devices whose session had already ended, by a suspension for
// instance, without that order: suspending and then deleting is the ordinary end
// of a mailbox, and the mail must not stay on the phone after it. Their
// revocation is dated and announced again, because it says something new.
func revokeForDeletion(ctx context.Context, tx pgx.Tx, accountID int64, now time.Time) error {
	_, err := tx.Exec(ctx, `
		UPDATE sessions SET revoked_at = $2, revoked_reason = $3, wipe = (kind = 'device'),
		       wipe_signaled_at = NULL, hook_done_at = NULL
		 WHERE account_id = $1 AND (revoked_at IS NULL OR (kind = 'device' AND NOT wipe))`,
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

// scanSession reads sessionColumns, and into more whatever was selected after.
func scanSession(row scanner, more ...any) (Session, error) {
	var d Session
	var absolute, idle *time.Time
	err := row.Scan(append([]any{&d.ID, &d.PublicID, &d.Kind, &d.TokenHash, &d.AccountID,
		&d.Host, &d.Issuer, &d.Scopes, &d.Authn, &d.CreatedAt, &d.ExpiresAt,
		&absolute, &d.RevokedAt, &d.RevokedReason, &d.Wipe, &d.LastSeenAt,
		&idle, &d.DPoPJKT, &d.TrustedAt, &d.Platform}, more...)...)
	if absolute != nil {
		d.AbsoluteExpiresAt = *absolute
	}
	if idle != nil {
		d.IdleExpiresAt = *idle
	}
	return d, err
}

// SessionRetention is how long a session that is over stays in the table
// (§5.14).
type SessionRetention struct {
	// Tombstone is how long a device that comes back is told that its session
	// was revoked, and why.
	Tombstone time.Duration
	// UnsignaledWipe is how long an order to erase waits for a device that has
	// not collected it: as long as a device may stay away and still be signed
	// in, or the order would lapse before the session it ends.
	UnsignaledWipe time.Duration
}

// The defaults of the configuration.
const (
	DefaultSessionTombstone = 30 * 24 * time.Hour
	// DefaultDeviceIdle is how long a device may go without refreshing its
	// tokens, and so how long an order to erase waits for it.
	DefaultDeviceIdle = 90 * 24 * time.Hour
)

// EndExpiredDevices revokes the device sessions that ran past their inactivity
// limit or their ceiling, so that they are announced and purged like any other.
// They were already refused; this only records it.
func (s *Store) EndExpiredDevices(ctx context.Context, now time.Time) (int64, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE sessions SET revoked_at = $1,
		       revoked_reason = CASE WHEN absolute_expires_at <= $1 THEN $2 ELSE $3 END
		 WHERE kind = 'device' AND revoked_at IS NULL
		   AND (idle_expires_at <= $1 OR absolute_expires_at <= $1)`,
		now, session.ReasonMaxLifetime, session.ReasonIdleExpired)
	if err != nil {
		return 0, fmt.Errorf("ending expired device sessions: %w", err)
	}
	return tag.RowsAffected(), nil
}

// PendingRevocations lists revocations the hook has not acknowledged, by id,
// starting after the given one.
func (s *Store) PendingRevocations(ctx context.Context, afterID int64, limit int) ([]session.DeviceRevoked, error) {
	rows, err := s.pool.Query(ctx, `
		SELECT id, public_id, COALESCE(account_id, 0), kind, COALESCE(revoked_reason, $3), wipe, revoked_at
		  FROM sessions
		 WHERE revoked_at IS NOT NULL AND hook_done_at IS NULL AND id > $1
		 ORDER BY id LIMIT $2`, afterID, limit, session.ReasonUnknown)
	if err != nil {
		return nil, fmt.Errorf("listing pending revocations: %w", err)
	}
	defer rows.Close()
	var out []session.DeviceRevoked
	for rows.Next() {
		var ev session.DeviceRevoked
		if err := rows.Scan(&ev.SessionID, &ev.Device, &ev.AccountID, &ev.Kind, &ev.Reason, &ev.Wipe, &ev.At); err != nil {
			return nil, fmt.Errorf("listing pending revocations: %w", err)
		}
		out = append(out, ev)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("listing pending revocations: %w", err)
	}
	return out, nil
}

// AcknowledgeRevocation records that the hook was told about ev. If the session
// has been revoked anew since (revokeForDeletion), that newer event stays
// pending.
func (s *Store) AcknowledgeRevocation(ctx context.Context, ev session.DeviceRevoked, now time.Time) error {
	_, err := s.pool.Exec(ctx, `
		UPDATE sessions SET hook_done_at = $3 WHERE id = $1 AND revoked_at = $2`, ev.SessionID, ev.At, now)
	if err != nil {
		return fmt.Errorf("acknowledging the revocation of session %d: %w", ev.SessionID, err)
	}
	return nil
}

// PurgeSessions deletes the sessions that are over and that nobody needs any
// more, and returns how many. A delegated session is over when it expires; a
// device session, only once it is revoked (EndExpiredDevices).
//
// Two things keep a row longer: a hook that has not been told, and an order to
// erase that its device has not collected.
func (s *Store) PurgeSessions(ctx context.Context, now time.Time, keep SessionRetention) (int64, error) {
	tag, err := s.pool.Exec(ctx, purgeSessionsSQL, now.Add(-keep.Tombstone), now.Add(-max(keep.Tombstone, keep.UnsignaledWipe)))
	if err != nil {
		return 0, fmt.Errorf("purging sessions: %w", err)
	}
	return tag.RowsAffected(), nil
}

// The first two conditions are the index sessions_ended, word for word.
const purgeSessionsSQL = `
	DELETE FROM sessions
	 WHERE (revoked_at IS NOT NULL OR kind = 'delegated')
	   AND COALESCE(revoked_at, expires_at) < $1
	   AND (revoked_at IS NULL OR hook_done_at IS NOT NULL)
	   AND NOT (wipe AND wipe_signaled_at IS NULL AND revoked_at >= $2)`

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

// ClockTrace is what the clock is compared with when muud starts: what it said
// the last time it was believed. Before there is any, the last moment a session
// was created, used or ended; zero if there never was one.
//
// Only the first is reliable. A phone can sign in while the clock is wrong, and
// the date of that must not vouch for the clock.
func (s *Store) ClockTrace(ctx context.Context) (time.Time, error) {
	var at *time.Time
	if err := s.pool.QueryRow(ctx, `
		SELECT COALESCE((SELECT believed_at FROM clock_trace),
		                (SELECT max(GREATEST(created_at, last_seen_at, revoked_at, hook_done_at)) FROM sessions))`).Scan(&at); err != nil {
		return time.Time{}, fmt.Errorf("reading the last trace of the clock: %w", err)
	}
	if at == nil {
		return time.Time{}, nil
	}
	return *at, nil
}

// RecordClock leaves the trace that ClockTrace reads. Only for a time that is
// believed.
func (s *Store) RecordClock(ctx context.Context, now time.Time) error {
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO clock_trace (believed_at) VALUES ($1)
		ON CONFLICT (one) DO UPDATE SET believed_at = excluded.believed_at`, now); err != nil {
		return fmt.Errorf("recording what the clock says: %w", err)
	}
	return nil
}
