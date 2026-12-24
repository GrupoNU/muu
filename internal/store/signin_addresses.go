package store

import (
	"context"
	"fmt"
	"time"
)

// RememberSigninAddress notes that an account signed in from an address, and
// forgets the ones nobody has used since forgetBefore, of any account. The
// address comes hashed (jmaphttp owns how).
func (s *Store) RememberSigninAddress(ctx context.Context, accountID int64, address []byte, now, forgetBefore time.Time) error {
	if _, err := s.pool.Exec(ctx, `
		INSERT INTO signin_addresses (account_id, address_mac, last_seen_at) VALUES ($1, $2, $3)
		ON CONFLICT (account_id, address_mac) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at`,
		accountID, address, now); err != nil {
		return fmt.Errorf("remembering where account %d signed in from: %w", accountID, err)
	}
	if _, err := s.pool.Exec(ctx, `DELETE FROM signin_addresses WHERE last_seen_at < $1`, forgetBefore); err != nil {
		return fmt.Errorf("forgetting old sign-in addresses: %w", err)
	}
	return nil
}

// KnownSigninAddress reports whether a mailbox signed in from an address at or
// after since. It is one query whether or not the mailbox exists.
func (s *Store) KnownSigninAddress(ctx context.Context, email string, address []byte, since time.Time) (bool, error) {
	var known bool
	err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM signin_addresses h JOIN accounts a ON a.id = h.account_id
		 WHERE a.email = $1 AND h.address_mac = $2 AND h.last_seen_at >= $3)`,
		email, address, since).Scan(&known)
	if err != nil {
		return false, fmt.Errorf("looking up a sign-in address: %w", err)
	}
	return known, nil
}
