package main

import (
	"context"
	"log/slog"
	"time"

	"github.com/GrupoNU/muu/internal/metrics"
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
	// sessionPurgeInterval is how often what nobody needs any more is deleted, and
	// the time written down for the next start to compare its clock with.
	sessionPurgeInterval = time.Hour
	// sessionHookTimeout is what the hook is given for one session.
	sessionHookTimeout = 5 * time.Second
	// sessionHookPage is how many revocations are read at a time.
	sessionHookPage = 100
)

// sessionSweepStore is what the sweep needs. *store.Store satisfies it.
type sessionSweepStore interface {
	EndExpiredDevices(ctx context.Context, now time.Time) (int64, error)
	EndDevices(ctx context.Context, f store.DeviceFilter, reason string, wipe bool, actor string, now time.Time) ([]int64, error)
	PendingRevocations(ctx context.Context, afterID int64, limit int) ([]session.DeviceRevoked, error)
	AcknowledgeRevocation(ctx context.Context, ev session.DeviceRevoked, now time.Time) error
	PurgeSessions(ctx context.Context, now time.Time, keep store.SessionRetention) (int64, error)
	RecordClock(ctx context.Context, now time.Time) error
}

var _ sessionSweepStore = (*store.Store)(nil)

type sessionSweeper struct {
	st sessionSweepStore
	// hook is told about every session that ends. Without server push it is
	// session.NopRevocationHook, which accepts everything: a revocation then
	// waits for nobody and its row is purged on time.
	hook session.RevocationHook
	// soon asks for a sweep before its time: this process has just ended a
	// session, and whoever has to act on it should not wait half a minute.
	soon sweepSignal
	// ended closes what a session left open in this process, whoever ended it.
	// revoked counts it. Both are optional.
	ended   func(session.DeviceRevoked)
	revoked func(kind, reason string)
	keep    store.SessionRetention
	// doubtful reports that the clock may be wrong by days (clockguard). What
	// only time decides waits meanwhile. Nil is never.
	doubtful func() bool
	now      func() time.Time
	log      *slog.Logger
}

// sweepSignal carries at most one request: a second one while the first waits
// asks for nothing more.
type sweepSignal chan struct{}

func (s sweepSignal) now() {
	select {
	case s <- struct{}{}:
	default:
	}
}

func newSessionSweeper(st sessionSweepStore, hook session.RevocationHook, logger *slog.Logger) *sessionSweeper {
	return &sessionSweeper{st: st, hook: hook, now: time.Now, log: logger, keep: store.SessionRetention{
		Tombstone: store.DefaultSessionTombstone, UnsignaledWipe: store.DefaultDeviceIdle,
	}}
}

// run sweeps until ctx ends, once right away: after a restart there may be
// revocations the previous process never announced.
func (s *sessionSweeper) run(ctx context.Context) {
	t := time.NewTicker(sessionSweepInterval)
	defer t.Stop()
	var purged time.Time
	for {
		s.announce(ctx)
		if now := s.now(); now.Sub(purged) >= sessionPurgeInterval && !s.clockInDoubt() {
			s.purge(ctx)
			if err := s.st.RecordClock(ctx, now); err != nil {
				s.warn(ctx, "leaving a trace of the clock failed", err)
			}
			purged = now
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-s.soon:
		}
	}
}

// announce ends the devices that ran out by themselves, or whose account is not
// served any more by a decision taken elsewhere (`muuctl account disable`, or a
// suspension that could not end them), and tells the hook about
// every session that ended and has not been acknowledged. One the hook refuses
// stays for the next sweep and does not hold up the others.
func (s *sessionSweeper) announce(ctx context.Context) {
	if !s.clockInDoubt() {
		if _, err := s.st.EndExpiredDevices(ctx, s.now()); err != nil {
			s.warn(ctx, "ending expired device sessions failed", err)
		}
	}
	for reason, accounts := range map[string]store.DeviceFilter{
		session.ReasonAccountDisabled:  {Disabled: true},
		session.ReasonAccountSuspended: {Suspended: true},
	} {
		if _, err := s.st.EndDevices(ctx, accounts, reason, false, "muud", s.now()); err != nil {
			s.warn(ctx, "ending the devices of accounts that are not served failed", err, "reason", reason)
		}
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

func (s *sessionSweeper) clockInDoubt() bool { return s.doubtful != nil && s.doubtful() }

func (s *sessionSweeper) tell(ctx context.Context, ev session.DeviceRevoked) error {
	if s.ended != nil {
		s.ended(ev)
	}
	hctx, cancel := context.WithTimeout(ctx, sessionHookTimeout)
	defer cancel()
	if err := s.hook.DeviceRevoked(hctx, ev); err != nil {
		return err
	}
	if err := s.st.AcknowledgeRevocation(ctx, ev, s.now()); err != nil {
		return err
	}
	if s.revoked != nil {
		s.revoked(ev.Kind, ev.Reason)
	}
	return nil
}

func (s *sessionSweeper) purge(ctx context.Context) {
	n, err := s.st.PurgeSessions(ctx, s.now(), s.keep)
	switch {
	case err != nil:
		s.warn(ctx, "purging sessions failed", err)
	case n > 0:
		s.log.Info("sessions: purged what is over", "sessions", n)
	}
}

// installSessionCollectors points the gauges of sessions at the store. A read
// that fails emits no series: "none" and "nobody knows" are different things.
func installSessionCollectors(m *metrics.Metrics, st *store.Store, logger *slog.Logger) {
	read := func(samples func(store.SessionCounts) []metrics.Sample) func() []metrics.Sample {
		return func() []metrics.Sample {
			ctx, cancel := context.WithTimeout(context.Background(), scrapeCollectTimeout)
			defer cancel()
			n, err := st.CountSessions(ctx, time.Now())
			if err != nil {
				logger.Warn("metrics: counting sessions failed", "error", err)
				return nil
			}
			return samples(n)
		}
	}
	m.SessionsActive.SetCollector(read(func(n store.SessionCounts) []metrics.Sample {
		return []metrics.Sample{
			{Labels: metrics.Labels{"kind": session.KindDelegated}, Value: float64(n.Delegated)},
			{Labels: metrics.Labels{"kind": session.KindDevice}, Value: float64(n.Device)},
		}
	}))
	m.SessionHookPending.SetCollector(read(func(n store.SessionCounts) []metrics.Sample {
		return []metrics.Sample{{Value: float64(n.HookPending)}}
	}))
}

// warn logs a failure, unless it is only the daemon stopping.
func (s *sessionSweeper) warn(ctx context.Context, msg string, err error, attrs ...any) {
	if ctx.Err() == nil {
		s.log.Warn("sessions: "+msg, append(attrs, "error", err)...)
	}
}
