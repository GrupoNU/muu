package clockguard

import (
	"io"
	"log/slog"
	"testing"
	"time"
)

type machine struct {
	wall time.Time
	up   time.Duration
}

func (m *machine) read() (time.Time, time.Duration) { return m.wall, m.up }

func (m *machine) pass(d time.Duration) { m.wall, m.up = m.wall.Add(d), m.up+d }

func (m *machine) set(d time.Duration) { m.wall = m.wall.Add(d) }

const day = 24 * time.Hour

func newMachine() *machine { return &machine{wall: time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)} }

func guard(m *machine, lastTrace time.Time) *Guard {
	return newGuard(lastTrace, slog.New(slog.NewTextHandler(io.Discard, nil)), m.read)
}

func TestTimeThatPassesIsBelieved(t *testing.T) {
	t.Parallel()
	m := newMachine()
	g := guard(m, m.wall.Add(-time.Hour))
	for range 400 { // a year and more, also asking seldom
		m.pass(30 * time.Hour)
		if g.Doubtful() {
			t.Fatalf("doubted at %s", m.wall)
		}
	}
	// What a time service does.
	for _, d := range []time.Duration{time.Hour, -time.Hour, -300 * day} {
		m.set(d)
		if g.Doubtful() {
			t.Errorf("doubted for %s", d)
		}
	}
}

func TestJumpIsDoubtedUntilPutRight(t *testing.T) {
	t.Parallel()
	m := newMachine()
	g := guard(m, time.Time{})
	m.pass(time.Hour)
	g.Doubtful()
	m.set(100 * day)
	for range 23 {
		if !g.Doubtful() {
			t.Fatal("a jump of a hundred days was believed")
		}
		m.pass(time.Hour)
	}
	m.set(-100 * day)
	if g.Doubtful() {
		t.Error("the clock was put right and is still doubted")
	}
	m.pass(day)
	m.set(100 * day)
	if !g.Doubtful() {
		t.Error("a second jump was believed")
	}
}

func TestJumpIsBelievedAfterADay(t *testing.T) {
	t.Parallel()
	m := newMachine()
	g := guard(m, time.Time{})
	m.set(100 * day) // a virtual machine that slept
	if !g.Doubtful() {
		t.Fatal("believed at once")
	}
	m.pass(day - time.Second)
	if !g.Doubtful() {
		t.Error("believed too soon")
	}
	m.pass(time.Second)
	if g.Doubtful() {
		t.Error("doubted for ever")
	}
	m.pass(time.Minute)
	if g.Doubtful() {
		t.Error("doubted again")
	}
}

func TestStartingWithTheClockWrong(t *testing.T) {
	t.Parallel()
	m := newMachine()
	if !guard(m, m.wall.Add(-90*day)).Doubtful() {
		t.Error("nobody did anything for 90 days, and that raised no doubt")
	}
	for name, trace := range map[string]time.Time{"nothing is known": {}, "an hour ago": m.wall.Add(-time.Hour), "the future": m.wall.Add(day)} {
		if guard(m, trace).Doubtful() {
			t.Errorf("%s: doubted", name)
		}
	}
}

func TestTheRealClock(t *testing.T) {
	t.Parallel()
	if New(time.Now(), slog.New(slog.NewTextHandler(io.Discard, nil))).Doubtful() {
		t.Error("the clock of this machine is doubted")
	}
}
