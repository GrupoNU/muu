package main

import (
	"context"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"io"
	"log/slog"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/session/sessiontest"
	"github.com/GrupoNU/muu/internal/store"
)

type fakeSweepStore struct {
	pending []session.DeviceRevoked
	acked   []int64
	ended   int
	purges  int
	keep    store.SessionRetention
	devices []store.DeviceFilter
	clock   []time.Time
}

func (f *fakeSweepStore) RecordClock(_ context.Context, now time.Time) error {
	f.clock = append(f.clock, now)
	return nil
}

func (f *fakeSweepStore) EndDevices(_ context.Context, filter store.DeviceFilter, _ string, _ bool, _ string, _ time.Time) ([]int64, error) {
	f.devices = append(f.devices, filter)
	return nil, nil
}

func (f *fakeSweepStore) EndExpiredDevices(context.Context, time.Time) (int64, error) {
	f.ended++
	return 0, nil
}

func (f *fakeSweepStore) PendingRevocations(_ context.Context, after int64, limit int) ([]session.DeviceRevoked, error) {
	var out []session.DeviceRevoked
	for _, ev := range f.pending {
		if ev.SessionID > after && !slices.Contains(f.acked, ev.SessionID) && len(out) < limit {
			out = append(out, ev)
		}
	}
	return out, nil
}

func (f *fakeSweepStore) AcknowledgeRevocation(_ context.Context, ev session.DeviceRevoked, _ time.Time) error {
	f.acked = append(f.acked, ev.SessionID)
	return nil
}

func (f *fakeSweepStore) PurgeSessions(_ context.Context, _ time.Time, keep store.SessionRetention) (int64, error) {
	f.purges++
	f.keep = keep
	return 0, nil
}

// refusing fails for one session and records the rest.
type refusing struct {
	sessiontest.Hook
	id int64
}

func (r *refusing) DeviceRevoked(ctx context.Context, ev session.DeviceRevoked) error {
	if ev.SessionID == r.id {
		return errors.New("push table is broken")
	}
	return r.Hook.DeviceRevoked(ctx, ev)
}

func TestSweepAnnouncesUntilTheHookAccepts(t *testing.T) {
	t.Parallel()
	st := &fakeSweepStore{}
	const n = sessionHookPage + 50 // more than one page
	for i := range int64(n) {
		st.pending = append(st.pending, session.DeviceRevoked{SessionID: i + 1, Kind: session.KindDevice, Reason: session.ReasonUserRevoked})
	}
	hook := &refusing{id: 3}
	s := newSessionSweeper(st, hook, slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.announce(t.Context())
	if len(hook.Events()) != n-1 || len(st.acked) != n-1 || slices.Contains(st.acked, 3) || st.ended != 1 {
		t.Fatalf("%d announced, %d acknowledged (3 among them: %v)", len(hook.Events()), len(st.acked), slices.Contains(st.acked, 3))
	}
	hook.id = 0
	s.announce(t.Context())
	if len(st.acked) != n || hook.Events()[n-1].SessionID != 3 {
		t.Errorf("the refused one was not retried: %d acknowledged", len(st.acked))
	}
	// Without push there is nobody to wait for.
	st = &fakeSweepStore{pending: st.pending}
	newSessionSweeper(st, session.NopRevocationHook{}, s.log).announce(t.Context())
	if len(st.acked) != n {
		t.Errorf("the null hook left %d revocations pending", n-len(st.acked))
	}
}

// S5, AC 5, mutation: recording the hook as told although it failed. It is called
// again until it accepts, also when the daemon that ended the session is gone.
func TestHookRetriedUntilDone(t *testing.T) {
	t.Parallel()
	st := &fakeSweepStore{pending: []session.DeviceRevoked{{SessionID: 1, AccountID: 7, Kind: session.KindDevice, Reason: session.ReasonUserRevoked}}}
	hook := &sessiontest.Hook{}
	hook.Fail(errors.New("the push table is broken"))
	var closed []int64
	var counted []string
	sweeper := func() *sessionSweeper {
		s := newSessionSweeper(st, hook, slog.New(slog.NewTextHandler(io.Discard, nil)))
		s.ended = func(ev session.DeviceRevoked) { closed = append(closed, ev.SessionID) }
		s.revoked = func(kind, reason string) { counted = append(counted, kind+"/"+reason) }
		return s
	}
	first := sweeper()
	first.announce(t.Context())
	first.announce(t.Context())
	if len(st.acked) != 0 || len(counted) != 0 {
		t.Fatalf("acknowledged %v and counted %v, and the hook never knew", st.acked, counted)
	}
	if len(closed) == 0 {
		t.Error("what the session left open waited for the hook")
	}
	hook.Fail(nil)
	sweeper().announce(t.Context()) // another process
	if !slices.Equal(st.acked, []int64{1}) || len(hook.Events()) != 1 || !slices.Equal(counted, []string{"device/user_revoked"}) {
		t.Errorf("acknowledged %v, told %d times, counted %v", st.acked, len(hook.Events()), counted)
	}
}

// A session ended by this process is announced now, not at the next half minute.
func TestSweepSoon(t *testing.T) {
	t.Parallel()
	hook := make(chanHook, 1)
	st := &lockedSweepStore{}
	s := newSessionSweeper(st, hook, slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.soon = make(sweepSignal, 1)
	told := func(when string) {
		t.Helper()
		select {
		case <-hook:
		case <-time.After(5 * time.Second):
			t.Fatal(when)
		}
	}
	st.add(session.DeviceRevoked{SessionID: 1, Kind: session.KindDevice})
	go s.run(t.Context())
	told("the sweep at the start did not come") // and has read all there was
	st.add(session.DeviceRevoked{SessionID: 2, Kind: session.KindDevice})
	for range 3 {
		s.soon.now() // never blocks
	}
	told("a session ended by this process waits for the next sweep")
}

type chanHook chan session.DeviceRevoked

func (h chanHook) DeviceRevoked(_ context.Context, ev session.DeviceRevoked) error {
	h <- ev
	return nil
}

type lockedSweepStore struct {
	mu sync.Mutex
	fakeSweepStore
}

func (f *lockedSweepStore) add(ev session.DeviceRevoked) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.pending = append(f.pending, ev)
}

func (f *lockedSweepStore) PendingRevocations(ctx context.Context, after int64, limit int) ([]session.DeviceRevoked, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.fakeSweepStore.PendingRevocations(ctx, after, limit)
}

func (f *lockedSweepStore) AcknowledgeRevocation(ctx context.Context, ev session.DeviceRevoked, now time.Time) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.fakeSweepStore.AcknowledgeRevocation(ctx, ev, now)
}

// Audit of S4, b-2: with the clock in doubt nothing is decided by time alone,
// and everything else goes on.
func TestSweepWithTheClockInDoubt(t *testing.T) {
	t.Parallel()
	st := &fakeSweepStore{pending: []session.DeviceRevoked{{SessionID: 1, Kind: session.KindDevice}}}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	s := newSessionSweeper(st, session.NopRevocationHook{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	s.doubtful = func() bool { return true }
	s.announce(t.Context())
	s.run(ctx)
	if st.ended != 0 || st.purges != 0 || len(st.clock) != 0 {
		t.Errorf("%d sweeps of idle sessions, %d purges, and the time written down %d times", st.ended, st.purges, len(st.clock))
	}
	if len(st.acked) != 1 || len(st.devices) == 0 {
		t.Errorf("a revocation waited for the clock: %v, %v", st.acked, st.devices)
	}
}

func TestSweepRunsAtOnceAndStops(t *testing.T) {
	t.Parallel()
	st := &fakeSweepStore{}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	newSessionSweeper(st, session.NopRevocationHook{}, slog.New(slog.NewTextHandler(io.Discard, nil))).run(ctx)
	if want := []store.DeviceFilter{{Disabled: true}, {Suspended: true}}; len(st.devices) != 2 || !slices.Contains(st.devices, want[0]) || !slices.Contains(st.devices, want[1]) {
		t.Errorf("accounts not served: %+v", st.devices)
	}
	if st.keep.Tombstone != 30*24*time.Hour || st.keep.UnsignaledWipe != 90*24*time.Hour {
		t.Errorf("%+v", st.keep)
	}
	if st.ended != 1 || st.purges != 1 || len(st.clock) != 1 {
		t.Errorf("first sweep: %d ended, %d purges, the time written down %d times", st.ended, st.purges, len(st.clock))
	}
}

// The server ends phones' sessions through the store it is given in jmap.go,
// and nothing else in this package would notice if it were not given one.
func TestServerIsGivenTheSessions(t *testing.T) {
	t.Parallel()
	file, err := parser.ParseFile(token.NewFileSet(), "jmap.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	given, swept := false, false
	wired := map[string]bool{"SessionsEnded": false, "ClockDoubtful": false, "soon": false, "ended": false, "doubtful": false, "keep": false,
		"NewDevice": false, "Notices": false}
	ast.Inspect(file, func(n ast.Node) bool {
		if a, ok := n.(*ast.AssignStmt); ok {
			for _, l := range a.Lhs {
				if sel, ok := l.(*ast.SelectorExpr); ok {
					if _, known := wired[sel.Sel.Name]; known {
						wired[sel.Sel.Name] = sel.Sel.Name != "Notices" || callsPushNotices(a.Rhs[0])
					}
				}
			}
		}
		if kv, ok := n.(*ast.KeyValueExpr); ok {
			k, _ := kv.Key.(*ast.Ident)
			if k != nil && k.Name == "SessionsEnded" {
				wired[k.Name] = true
			}
			v, _ := kv.Value.(*ast.Ident)
			given = given || (k != nil && v != nil && k.Name == "Sessions" && v.Name == "st")
		}
		if c, ok := n.(*ast.CallExpr); ok {
			f, _ := c.Fun.(*ast.Ident)
			swept = swept || (f != nil && f.Name == "newSessionSweeper")
		}
		return true
	})
	for name, ok := range wired {
		if !ok {
			t.Errorf("jmap.go does not connect %s", name)
		}
	}
	if !given || !swept {
		t.Errorf("jmap.go gives the server the sessions: %v; starts the sweep: %v", given, swept)
	}
}

// recordingSessions remembers what was revoked.
type recordingSessions struct {
	filter store.SessionFilter
	reason string
	wipe   bool
}

func (r *recordingSessions) RevokeSessions(_ context.Context, f store.SessionFilter, reason string, wipe bool, _ time.Time) (int64, error) {
	r.filter, r.reason, r.wipe = f, reason, wipe
	return 1, nil
}

// callsPushNotices reports whether an expression is pushComp.notices(): anything
// else would leave the other devices without device.added, and nothing would fail.
func callsPushNotices(e ast.Expr) bool {
	c, ok := e.(*ast.CallExpr)
	if !ok {
		return false
	}
	f, ok := c.Fun.(*ast.SelectorExpr)
	return ok && f.Sel.Name == "notices"
}
