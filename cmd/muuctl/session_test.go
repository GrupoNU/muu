package main

import (
	"bytes"
	"context"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

type fakeSessions struct {
	lines  []store.SessionLine
	filter store.DeviceFilter
	wipe   bool
	actor  string
	ended  []int64
	over   session.DeviceID
}

func (f *fakeSessions) OrderWipe(_ context.Context, _ int64, id session.DeviceID, _ string, _ time.Time) (bool, error) {
	return id == f.over, nil
}

func (*fakeSessions) GetAccountByEmailFold(_ context.Context, email string) (store.Account, error) {
	if email != "ana@example.test" {
		return store.Account{}, store.ErrNotFound
	}
	return store.Account{ID: 7, Email: email}, nil
}

func (f *fakeSessions) ListSessions(context.Context, int64, time.Time) ([]store.SessionLine, error) {
	return f.lines, nil
}

func (f *fakeSessions) EndDevices(_ context.Context, filter store.DeviceFilter, reason string, wipe bool, actor string, _ time.Time) ([]int64, error) {
	if reason != session.ReasonAdminRevoked {
		panic(reason)
	}
	f.filter, f.wipe, f.actor = filter, wipe, actor
	return f.ended, nil
}

func TestSessionList(t *testing.T) {
	t.Parallel()
	at := time.Date(2026, 12, 24, 12, 0, 0, 0, time.UTC)
	st := &fakeSessions{lines: []store.SessionLine{
		{PublicID: "dv_one", Kind: "device", Email: "ana@example.test", DeviceName: "Pixel", Platform: "android", ClientName: "Muu", CreatedAt: at, LastSeenAt: &at},
		{PublicID: "dv_idle", Kind: "device", CreatedAt: at, Over: session.ReasonIdleExpired},
		{PublicID: "dv_told", Kind: "device", CreatedAt: at, RevokedAt: &at, Reason: session.ReasonUserRevoked, Wipe: true, SignaledAt: &at},
		{PublicID: "dv_away", Kind: "device", CreatedAt: at, RevokedAt: &at, Reason: session.ReasonAccountDeleted, Wipe: true},
	}}
	list := func(all bool) string {
		var out bytes.Buffer
		if err := runSessionList(context.Background(), &env{stdout: &out}, st, "", all, at); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	if got := list(false); !strings.Contains(got, "Pixel (android)") || !strings.Contains(got, "2026-12-24 12:00:00") || strings.Contains(got, "dv_idle") ||
		strings.Contains(got, "dv_told") || !strings.Contains(got, "1 session(s)") {
		t.Errorf("\n%s", got)
	}
	got := list(true)
	for _, want := range []string{"over: idle_expired", "revoked: user_revoked; told to erase 2026-12-24 12:00:00", "account_deleted; the phone has not been told to erase yet", "4 session(s)"} {
		if !strings.Contains(got, want) {
			t.Errorf("no %q in\n%s", want, got)
		}
	}
	if err := runSessionList(context.Background(), &env{stdout: &bytes.Buffer{}}, st, "nobody@example.test", false, at); err == nil {
		t.Error("a mailbox that is not there has sessions")
	}
}

// Audit of S5, b-4: what cannot be taken back is asked about.
func TestSessionWipeAsks(t *testing.T) {
	t.Parallel()
	for _, answer := range []string{"", "\n", "yes\n", "ERASE\n"} {
		code, _, stderr := runCLI(t, answer, "session", "revoke", "-account", "ana@example.test", "-wipe")
		if code != exitFailure || !strings.Contains(stderr, "EVERY phone of ana@example.test") || !strings.Contains(stderr, "nothing was changed") {
			t.Errorf("%q: exit %d\n%s", answer, code, stderr)
		}
	}
	for _, answer := range []string{"erase\n", " erase ", "erase"} {
		if err := confirmWipe(&env{stdin: strings.NewReader(answer), stderr: &bytes.Buffer{}}, "dv_one", ""); err != nil {
			t.Errorf("%q: %v", answer, err)
		}
	}
}

func TestSessionRevoke(t *testing.T) {
	t.Parallel()
	st := &fakeSessions{ended: []int64{1, 2}}
	var out bytes.Buffer
	e := &env{stdout: &out}
	if err := runSessionRevoke(context.Background(), e, st, "", "ana@example.test", true, time.Now()); err != nil {
		t.Fatal(err)
	}
	if st.filter != (store.DeviceFilter{AccountID: 7}) || !st.wipe || st.actor != "muuctl" || !strings.Contains(out.String(), "Ended 2") {
		t.Errorf("%+v %t %q\n%s", st.filter, st.wipe, st.actor, &out)
	}
	if err := runSessionRevoke(context.Background(), e, st, "dv_one", "", false, time.Now()); err != nil || st.filter != (store.DeviceFilter{ID: "dv_one"}) || st.wipe {
		t.Errorf("%+v %v", st.filter, err)
	}
	st.ended = nil
	if err := runSessionRevoke(context.Background(), e, st, "dv_gone", "", false, time.Now()); err == nil {
		t.Error("ending nothing by its id passed for done")
	}
	st.over = "dv_over"
	out.Reset()
	if err := runSessionRevoke(context.Background(), e, st, "dv_over", "", true, time.Now()); err != nil || !strings.Contains(out.String(), "over already") {
		t.Errorf("erasing after the end: %v %s", err, &out)
	}
	if err := runSessionRevoke(context.Background(), e, st, "dv_gone", "", true, time.Now()); err == nil {
		t.Error("nobody was told to erase, and it passed for done")
	}
	if err := runSessionRevoke(context.Background(), e, st, "", "ana@example.test", false, time.Now()); err != nil {
		t.Errorf("a mailbox without phones is not an error: %v", err)
	}
	for _, args := range [][]string{{"revoke"}, {"revoke", "-id", "dv_a", "-account", "a@b"}, {"revoke", "-id", "ss_portal"}, {"revoke", "-id", "dv_a", "x"}, {"nope"}, {}} {
		if code, _, _ := runCLI(t, "", append([]string{"session"}, args...)...); code != exitUsage {
			t.Errorf("%v: exit %d, want %d", args, code, exitUsage)
		}
	}
}
