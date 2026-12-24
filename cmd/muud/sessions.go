package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// The sweep of the sessions table (docs/specs/L2-device-sessions.md §5.13,
// §5.14): what has to happen to a session after it is over, whoever ended it
// and in whatever process.

const (
	// sessionSweepInterval is how late a revocation written by another process
	// (muuctl) may reach the hook.
	sessionSweepInterval = 30 * time.Second
	// sessionPurgeInterval is how often what nobody needs any more is deleted.
	sessionPurgeInterval = time.Hour
	// sessionHookTimeout is what the hook is given for one session.
	sessionHookTimeout = 5 * time.Second
	// sessionHookPage is how many revocations are read at a time.
	sessionHookPage = 100
)

// sessionSweepStore is what the sweep needs. *store.Store satisfies it.
type sessionSweepStore interface {
	EndExpiredDevices(ctx context.Context, now time.Time) (int64, error)
	PendingRevocations(ctx context.Context, afterID int64, limit int) ([]session.DeviceRevoked, error)
	AcknowledgeRevocation(ctx context.Context, ev session.DeviceRevoked, now time.Time) error
	PurgeSessions(ctx context.Context, now time.Time) (int64, error)
}

var _ sessionSweepStore = (*store.Store)(nil)

type sessionSweeper struct {
	st sessionSweepStore
	// hook is told about every session that ends. Without server push it is
	// session.NopRevocationHook, which accepts everything: a revocation then
	// waits for nobody and its row is purged on time.
	hook session.RevocationHook
	now  func() time.Time
	log  *slog.Logger
}

func newSessionSweeper(st sessionSweepStore, hook session.RevocationHook, logger *slog.Logger) *sessionSweeper {
	return &sessionSweeper{st: st, hook: hook, now: time.Now, log: logger}
}

// run sweeps until ctx ends, once right away: after a restart there may be
// revocations the previous process never announced.
func (s *sessionSweeper) run(ctx context.Context) {
	t := time.NewTicker(sessionSweepInterval)
	defer t.Stop()
	var purged time.Time
	for {
		s.announce(ctx)
		if now := s.now(); now.Sub(purged) >= sessionPurgeInterval {
			s.purge(ctx)
			purged = now
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

// announce ends the devices that ran out by themselves and tells the hook about
// every session that ended and has not been acknowledged. One the hook refuses
// stays for the next sweep and does not hold up the others.
func (s *sessionSweeper) announce(ctx context.Context) {
	if _, err := s.st.EndExpiredDevices(ctx, s.now()); err != nil {
		s.warn(ctx, "ending expired device sessions failed", err)
	}
	var after int64
	for ctx.Err() == nil {
		page, err := s.st.PendingRevocations(ctx, after, sessionHookPage)
		if err != nil {
			s.warn(ctx, "reading pending revocations failed", err)
			return
		}
		for _, ev := range page {
			after = ev.SessionID
			if err := s.tell(ctx, ev); err != nil {
				s.warn(ctx, "announcing a revoked session failed; it will be retried", err, "session_id", ev.SessionID)
			}
		}
		if len(page) < sessionHookPage {
			return
		}
	}
}

func (s *sessionSweeper) tell(ctx context.Context, ev session.DeviceRevoked) error {
	hctx, cancel := context.WithTimeout(ctx, sessionHookTimeout)
	defer cancel()
	if err := s.hook.DeviceRevoked(hctx, ev); err != nil {
		return err
	}
	return s.st.AcknowledgeRevocation(ctx, ev, s.now())
}

func (s *sessionSweeper) purge(ctx context.Context) {
	n, err := s.st.PurgeSessions(ctx, s.now())
	switch {
	case err != nil:
		s.warn(ctx, "purging sessions failed", err)
	case n > 0:
		s.log.Info("sessions: purged what is over", "sessions", n)
	}
}

// warn logs a failure, unless it is only the daemon stopping.
func (s *sessionSweeper) warn(ctx context.Context, msg string, err error, attrs ...any) {
	if ctx.Err() == nil {
		s.log.Warn("sessions: "+msg, append(attrs, "error", err)...)
	}
}
