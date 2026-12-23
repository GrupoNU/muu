package session_test

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/session/sessiontest"
)

// Basic requests have no session, and "no session" must read as "no scope" in
// every path that forgets to check the boolean.
func TestNoSessionHasNoScopeAndNoAccounts(t *testing.T) {
	info, ok := session.FromContext(context.Background())
	if ok || info != nil {
		t.Fatalf("FromContext on a bare context = %v, %v; want nil, false", info, ok)
	}
	if info.HasScope(session.ScopePush) {
		t.Error("a nil Info claims the push scope")
	}
	if got := info.Accounts(); got != nil {
		t.Errorf("a nil Info reaches accounts %v", got)
	}

	// A typed nil put in by mistake is still "no session".
	if _, ok := session.FromContext(session.NewContext(context.Background(), nil)); ok {
		t.Error("a nil Info in the context reads as a session")
	}
}

func TestInfoScopesAndAccounts(t *testing.T) {
	base := session.Info{SessionID: 7, Kind: session.KindDevice, PrincipalAccountID: 42}
	if base.HasScope(session.ScopePush) {
		t.Error("scopes must be denied by default")
	}
	granted := base.WithScopes(session.ScopeMail, session.ScopePush)
	if !granted.HasScope(session.ScopePush) || granted.HasScope(session.ScopeDevices) {
		t.Error("HasScope does not reflect exactly what was granted")
	}
	if base.HasScope(session.ScopePush) {
		t.Error("WithScopes changed its receiver")
	}

	if got := base.Accounts(); !slices.Equal(got, []int64{42}) {
		t.Errorf("Accounts() = %v, want the principal alone", got)
	}
	two := base.WithAccounts(42, 43)
	got := two.Accounts()
	if !slices.Equal(got, []int64{42, 43}) {
		t.Errorf("Accounts() = %v", got)
	}
	got[0] = 99
	if two.Accounts()[0] != 42 {
		t.Error("the caller can edit the session's account set through Accounts()")
	}
	if none := base.WithAccounts(); len(none.Accounts()) != 0 {
		// "Reaches nothing" and "nobody said" are different facts.
		t.Error("an explicitly empty set fell back to the principal")
	}
}

func TestContextRoundTrip(t *testing.T) {
	want := &session.Info{SessionID: 3}
	got, ok := session.FromContext(session.NewContext(context.Background(), want))
	if !ok || got != want {
		t.Fatalf("round trip = %v, %v", got, ok)
	}
}

// With nothing plugged in, revocations succeed (so tombstones are not kept
// waiting for push), notices vanish, and no device counts as alive.
func TestNullImplementations(t *testing.T) {
	ctx := context.Background()
	if err := (session.NopRevocationHook{}).DeviceRevoked(ctx, session.DeviceRevoked{}); err != nil {
		t.Errorf("null hook: %v", err)
	}
	if err := (session.NopNoticeSink{}).Enqueue(ctx, 1, 2, "device.added", nil); err != nil {
		t.Errorf("null sink: %v", err)
	}
	if alive, err := (session.NopDirectory{}).ActiveDevice(ctx, 1); alive || err != nil {
		t.Errorf("null directory says alive=%v err=%v; want false, nil", alive, err)
	}
}

func TestDoubles(t *testing.T) {
	ctx := context.Background()
	boom := errors.New("boom")

	var dir sessiontest.Directory
	dir.Add(session.Info{SessionID: 2, Kind: session.KindDevice, PrincipalAccountID: 1})
	dir.Add(session.Info{SessionID: 1, Kind: session.KindDevice, PrincipalAccountID: 1})
	dir.Add(session.Info{SessionID: 3, Kind: session.KindDelegated, PrincipalAccountID: 1})
	devices, err := dir.DevicesOfAccount(ctx, 1)
	if err != nil || len(devices) != 2 || devices[0].SessionID != 1 {
		t.Errorf("DevicesOfAccount = %v, %v", devices, err)
	}
	dir.End(1)
	if alive, _ := dir.ActiveDevice(ctx, 1); alive {
		t.Error("an ended session is still alive")
	}
	dir.Fail(boom)
	if _, err := dir.ActiveDevice(ctx, 2); !errors.Is(err, boom) {
		t.Errorf("err = %v", err)
	}

	var hook sessiontest.Hook
	ev := session.DeviceRevoked{SessionID: 2, Reason: session.ReasonUserRevoked, Wipe: true}
	if err := hook.DeviceRevoked(ctx, ev); err != nil {
		t.Fatal(err)
	}
	if got := hook.Events(); len(got) != 1 || got[0] != ev {
		t.Errorf("events = %v", got)
	}

	var sink sessiontest.Sink
	if err := sink.Enqueue(ctx, 1, 2, "device.added", json.RawMessage(`{"deviceId":"dv_x"}`)); err != nil {
		t.Fatal(err)
	}
	if got := sink.Notices(); len(got) != 1 || got[0].ExceptSessionID != 2 {
		t.Errorf("notices = %v", got)
	}
}
