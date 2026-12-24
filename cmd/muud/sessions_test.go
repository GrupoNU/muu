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

func (f *fakeSweepStore) PurgeSessions(context.Context, time.Time) (int64, error) {
	f.purges++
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

func TestSweepRunsAtOnceAndStops(t *testing.T) {
	t.Parallel()
	st := &fakeSweepStore{}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	newSessionSweeper(st, session.NopRevocationHook{}, slog.New(slog.NewTextHandler(io.Discard, nil))).run(ctx)
	if st.ended != 1 || st.purges != 1 {
		t.Errorf("first sweep: %d ended, %d purges", st.ended, st.purges)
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
	ast.Inspect(file, func(n ast.Node) bool {
		if kv, ok := n.(*ast.KeyValueExpr); ok {
			k, _ := kv.Key.(*ast.Ident)
			v, _ := kv.Value.(*ast.Ident)
			given = given || (k != nil && v != nil && k.Name == "Sessions" && v.Name == "st")
		}
		if c, ok := n.(*ast.CallExpr); ok {
			f, _ := c.Fun.(*ast.Ident)
			swept = swept || (f != nil && f.Name == "newSessionSweeper")
		}
		return true
	})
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
