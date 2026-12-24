package jmaphttp

import (
	"context"
	"errors"
	"io"
	"log/slog"
	"net"
	"strconv"

	"github.com/GrupoNU/muu/internal/imap"
)

// IMAPLoginValidator validates credentials with a real IMAP LOGIN against
// the configured Dovecot (arbitration J-A1: Dovecot is the source of truth
// for auth, ADR §4). One connection per validation: connect, STARTTLS,
// LOGIN, LOGOUT — nothing else touches the mailbox.
type IMAPLoginValidator struct {
	// Host and Port locate Dovecot; inside the deployment Host is the
	// Mailcow container alias ("dovecot") on the shared network.
	Host string
	Port int

	// TLSServerName is the name the certificate is verified against, which
	// legitimately differs from Host (S1 H2: dial the alias, verify the
	// public mail hostname).
	TLSServerName string

	// InsecureSkipVerify disables certificate verification.
	// DEVELOPMENT/TEST ONLY — see the extensive warning on
	// imap.Config.InsecureSkipVerify; internal/imap logs loudly whenever it
	// is honored. It exists here solely so the env-gated integration test can
	// reach a Dovecot whose certificate name cannot be matched from the test
	// network. cmd/muud never sets it: there is no environment variable for
	// it on purpose.
	InsecureSkipVerify bool

	// Logger for connection-level events. nil means slog.Default().
	Logger *slog.Logger
}

var _ CredentialValidator = (*IMAPLoginValidator)(nil)

// Validate implements CredentialValidator.
func (v *IMAPLoginValidator) Validate(ctx context.Context, username, password string) (bool, error) {
	logger := v.Logger
	if logger == nil {
		logger = slog.Default()
	}

	client := imap.New(logger)
	err := client.Connect(ctx, imap.Config{
		Host:               v.Host,
		Port:               v.Port,
		Username:           username,
		Password:           password,
		TLSServerName:      v.TLSServerName,
		InsecureSkipVerify: v.InsecureSkipVerify,
		ClientName:         "muu-jmap-auth",
	})
	if err == nil {
		// Credentials are valid; the connection served its purpose.
		_ = client.Close()
		return true, nil
	}

	// Connect performs dial → STARTTLS → LOGIN → capability probe → ENABLE.
	// Everything from the capability probe onward happens AFTER a successful
	// LOGIN, so those failures still mean "the credentials are valid" — a
	// capability shortfall is the sync engine's problem, not an auth verdict.
	var missing *imap.MissingCapabilityError
	if errors.As(err, &missing) {
		return true, nil
	}

	if isLoginRejection(err) {
		return false, nil
	}
	// Dial, TLS or protocol trouble: the authority is unavailable, which
	// must surface as 503, never as 401 (a client told 401 during an outage
	// may discard its stored password).
	return false, err
}

var _ ReachabilityChecker = (*IMAPLoginValidator)(nil)

// Reachable reports whether Dovecot answers, without trying anybody's
// password: it connects, reads the greeting and leaves.
func (v *IMAPLoginValidator) Reachable(ctx context.Context) error {
	conn, err := (&net.Dialer{}).DialContext(ctx, "tcp", net.JoinHostPort(v.Host, strconv.Itoa(v.Port)))
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	if deadline, ok := ctx.Deadline(); ok {
		if err := conn.SetDeadline(deadline); err != nil {
			return err
		}
	}
	greeting := make([]byte, len("* OK"))
	if _, err := io.ReadFull(conn, greeting); err != nil {
		return err
	}
	if string(greeting) != "* OK" {
		return errors.New("jmaphttp: Dovecot did not greet")
	}
	return nil
}

// isLoginRejection reports whether err is a verdict on what was typed, as
// opposed to Dovecot having none to give (imap.ErrAuthUnavailable: Mailcow's
// password check is failing) or not being there.
//
// A LOGIN the server calls malformed counts as a rejection: whoever typed the
// password chose it to be so, and must not get another answer for a mailbox
// that exists than for one that does not.
func isLoginRejection(err error) bool {
	return errors.Is(err, imap.ErrAuthRejected) || errors.Is(err, imap.ErrAuthMalformed)
}
