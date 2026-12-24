// Package clockguard notices when this machine's clock may be wrong by days,
// so that nothing irreversible is decided by it.
//
// Muu ends a phone's session when 90 days pass without it. If the clock jumps
// ahead by that much — a dead battery, a virtual machine restored, a mistake in
// its time service — every phone would be signed out at once, and setting the
// clock right would not bring one of them back
// (docs/specs/L2-device-sessions.md §5.13).
//
// A clock cannot be checked against itself. Two things can speak against it: how
// long this process has been running, which no setting of the clock changes, and,
// at start, what the clock said the last time it was believed. Time that went by without either
// is doubted for a day, and then believed: long enough for the time service or
// a person to put it right, and no longer, because a server may really have been
// off for a month.
package clockguard

import (
	"log/slog"
	"sync"
	"time"
)

const (
	// Jump is how far ahead of what is expected the clock has to be.
	Jump = 24 * time.Hour
	// Patience is how long a jump is doubted, in time that really passes.
	Patience = 24 * time.Hour
)

// Guard compares the clock with the time that passes. Safe for concurrent use.
type Guard struct {
	// read returns the clock, and the time since some fixed moment as a counter
	// that nobody can set.
	read func() (wall time.Time, up time.Duration)
	log  *slog.Logger

	mu sync.Mutex
	// wall and up are the last pair that was believed.
	wall time.Time
	up   time.Duration
	// doubting is whether there is a jump under suspicion, and since when.
	doubting bool
	since    time.Duration
}

// New starts a guard. lastTrace is what the clock said the last time it was
// believed, zero if nobody knows (store.ClockTrace).
func New(lastTrace time.Time, logger *slog.Logger) *Guard {
	start := time.Now()
	return newGuard(lastTrace, logger, func() (time.Time, time.Duration) {
		// Round drops the monotonic reading that Since uses.
		return time.Now().Round(0), time.Since(start)
	})
}

func newGuard(lastTrace time.Time, logger *slog.Logger, read func() (time.Time, time.Duration)) *Guard {
	g := &Guard{read: read, log: logger}
	g.wall, g.up = read()
	if !lastTrace.IsZero() && lastTrace.Before(g.wall) {
		g.wall = lastTrace
	}
	return g
}

// Doubtful reports whether the clock is far ahead of the time that has passed,
// and has not said so for long enough to be believed.
func (g *Guard) Doubtful() bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	wall, up := g.read()
	expected := g.wall.Add(up - g.up)
	switch {
	case wall.Sub(expected) <= Jump:
		if g.doubting {
			g.log.Info("clock: it agrees again with the time that has passed")
		}
	case !g.doubting:
		g.doubting, g.since = true, up
		g.log.Error("clock: it is far ahead of the time that has passed. No session ends for lack of use until it is "+
			"put right, or for a day; if this server was really off, or asleep, there is nothing to do",
			"now", wall, "expected", expected)
		return true
	case up-g.since < Patience:
		return true
	default:
		g.log.Warn("clock: a day later it says the same, and is believed", "now", wall)
	}
	g.doubting = false
	g.wall, g.up = wall, up
	return false
}
