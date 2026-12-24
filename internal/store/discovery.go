package store

import (
	"context"
	"fmt"
)

// HasAccountInDomain reports whether any account, in whatever state, belongs to
// a mail domain (lower case, without the @).
//
// In whatever state on purpose: anybody may ask, and an answer that changed when
// the only mailbox of a domain is suspended would be telling about that mailbox.
func (s *Store) HasAccountInDomain(ctx context.Context, domain string) (bool, error) {
	var found bool
	if err := s.pool.QueryRow(ctx, `
		SELECT EXISTS (SELECT 1 FROM accounts WHERE right(lower(email), length($1::text) + 1) = '@' || $1::text)`,
		domain).Scan(&found); err != nil {
		return false, fmt.Errorf("looking for accounts of a domain: %w", err)
	}
	return found, nil
}
