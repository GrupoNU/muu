package jmaphttp

import (
	"errors"
	"fmt"
	"testing"

	"github.com/GrupoNU/muu/internal/imap"
)

// Which failures of a LOGIN are an answer about the password.
func TestIsLoginRejection(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		err  error
		want bool
	}{
		{imap.ErrAuthRejected, true},
		{imap.ErrAuthUnavailable, false},
		{fmt.Errorf("%w: %w", imap.ErrAuthUnavailable, imap.ErrAuthMalformed), true},
		{errors.New("login failed: NO UNAVAILABLE"), false},
		{errors.New("dial tcp: connection refused"), false},
	} {
		if got := isLoginRejection(fmt.Errorf("imap: login failed for x: %w", tc.err)); got != tc.want {
			t.Errorf("%v: rejection = %t, want %t", tc.err, got, tc.want)
		}
	}
}
