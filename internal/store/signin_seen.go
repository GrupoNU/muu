package store

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/jackc/pgx/v5"
)

// SigninSeen is one secret identified as an app password at sign-in
// (migration 0017). internal/authn owns the MAC and what a row means.
type SigninSeen struct {
	AccountID     int64
	SecretMAC     []byte
	AppPasswordID int64
	// Sufficient is what it could do when it was last found in the list.
	Sufficient  bool
	FirstSeenAt time.Time
	LastSeenAt  time.Time
	// UnlistedSince is the first sign-in with it after it left the list.
	UnlistedSince *time.Time
}

// RecordSigninSeen stores or renews a secret just FOUND among the mailbox's
// app passwords, at LastSeenAt.
func (s *Store) RecordSigninSeen(ctx context.Context, r SigninSeen) error {
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO signin_seen (account_id, secret_mac, app_password_id, sufficient, first_seen_at, last_seen_at)
		VALUES ($1, $2, $3, $4, $5, $5)
		ON CONFLICT (account_id, secret_mac) DO UPDATE
		   SET app_password_id = EXCLUDED.app_password_id,
		       sufficient      = EXCLUDED.sufficient,
		       last_seen_at    = EXCLUDED.last_seen_at,
		       unlisted_since  = NULL`,
		r.AccountID, r.SecretMAC, r.AppPasswordID, r.Sufficient, r.LastSeenAt); err != nil {
		return fmt.Errorf("remembering an app password of account %d: %w", r.AccountID, err)
	}
	return nil
}

// TouchSigninSeen renews a remembered secret that was typed again without
// being found in the list. unlisted says the list was good and it was not
// there, which is dated the first time. What it could do is never changed
// here: an absence says nothing about it.
func (s *Store) TouchSigninSeen(ctx context.Context, accountID int64, mac []byte, now time.Time, unlisted bool) error {
	if _, err := s.pool.Exec(ctx, `
		UPDATE signin_seen
		   SET last_seen_at   = $3,
		       unlisted_since = CASE WHEN $4 THEN coalesce(unlisted_since, $3) ELSE unlisted_since END
		 WHERE account_id = $1 AND secret_mac = $2`,
		accountID, mac, now, unlisted); err != nil {
		return fmt.Errorf("renewing a remembered app password of account %d: %w", accountID, err)
	}
	return nil
}

// LookupSigninSeen returns the row for one secret if it was typed at or after
// since, or ErrNotFound.
func (s *Store) LookupSigninSeen(ctx context.Context, accountID int64, mac []byte, since time.Time) (SigninSeen, error) {
	r := SigninSeen{AccountID: accountID, SecretMAC: mac}
	err := s.pool.QueryRow(ctx, `
		SELECT app_password_id, sufficient, first_seen_at, last_seen_at, unlisted_since FROM signin_seen
		 WHERE account_id = $1 AND secret_mac = $2 AND last_seen_at >= $3`,
		accountID, mac, since).Scan(&r.AppPasswordID, &r.Sufficient, &r.FirstSeenAt, &r.LastSeenAt, &r.UnlistedSince)
	if errors.Is(err, pgx.ErrNoRows) {
		return SigninSeen{}, ErrNotFound
	}
	if err != nil {
		return SigninSeen{}, fmt.Errorf("looking up a remembered app password of account %d: %w", accountID, err)
	}
	return r, nil
}

// PurgeSigninSeen deletes what was last typed before the given instant.
func (s *Store) PurgeSigninSeen(ctx context.Context, before time.Time) (int64, error) {
	tag, err := s.pool.Exec(ctx, `DELETE FROM signin_seen WHERE last_seen_at < $1`, before)
	if err != nil {
		return 0, fmt.Errorf("purging remembered app passwords: %w", err)
	}
	return tag.RowsAffected(), nil
}

// ForgetSigninSeen deletes what is remembered of one account and returns the
// rows it deleted (`muuctl signin forget`).
func (s *Store) ForgetSigninSeen(ctx context.Context, accountID int64) ([]SigninSeen, error) {
	rows, err := s.pool.Query(ctx, `
		DELETE FROM signin_seen WHERE account_id = $1
		RETURNING app_password_id, sufficient, first_seen_at, last_seen_at, unlisted_since`, accountID)
	if err != nil {
		return nil, fmt.Errorf("forgetting the app passwords of account %d: %w", accountID, err)
	}
	defer rows.Close()
	var out []SigninSeen
	for rows.Next() {
		r := SigninSeen{AccountID: accountID}
		if err := rows.Scan(&r.AppPasswordID, &r.Sufficient, &r.FirstSeenAt, &r.LastSeenAt, &r.UnlistedSince); err != nil {
			return nil, fmt.Errorf("forgetting the app passwords of account %d: %w", accountID, err)
		}
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("forgetting the app passwords of account %d: %w", accountID, err)
	}
	return out, nil
}
