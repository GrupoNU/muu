package main

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/store"
)

type fakeEpochs struct {
	now   store.Epoch
	audit []store.AuditLine
}

func (f *fakeEpochs) Epoch(context.Context) (store.Epoch, error) { return f.now, nil }

func (f *fakeEpochs) RenewEpoch(_ context.Context, r store.Renewal) (string, error) {
	if r.Was != f.now.Epoch || r.Renewals != f.now.Renewals {
		panic("not what was read")
	}
	f.now = store.Epoch{Epoch: "new", Renewals: r.Renewals + 1}
	return "new", nil
}

func (f *fakeEpochs) CountHeldSends(context.Context) (int, error) { return 3, nil }

func (f *fakeEpochs) AppendAudit(_ context.Context, l store.AuditLine) error {
	f.audit = append(f.audit, l)
	return nil
}

func TestEpochShowsAndRenews(t *testing.T) {
	st := &fakeEpochs{now: store.Epoch{Epoch: "old", Renewals: 2, Moved: true}}
	var stdout, stderr bytes.Buffer
	e := &env{stdout: &stdout, stderr: &stderr, logger: slog.New(slog.NewTextHandler(&stderr, nil))}
	if err := runEpoch(t.Context(), e, st, false); err != nil {
		t.Fatal(err)
	}
	if got := stdout.String(); !strings.Contains(got, "old") || !strings.Contains(got, "2 times") || !strings.Contains(got, "not the one") {
		t.Errorf("show says %q", got)
	}
	if len(st.audit) != 0 || st.now.Epoch != "old" {
		t.Error("show changed something")
	}
	stdout.Reset()
	if err := runEpoch(t.Context(), e, st, true); err != nil {
		t.Fatal(err)
	}
	if got := stdout.String(); !strings.Contains(got, "was old and is now new") || !strings.Contains(got, "3 messages") {
		t.Errorf("renew says %q", got)
	}
	if len(st.audit) != 1 || st.audit[0].Action != "epoch.renew" {
		t.Errorf("audited %+v", st.audit)
	}
}

func TestEpochUsage(t *testing.T) {
	t.Setenv("MUU_DATABASE_URL", "")
	for _, args := range [][]string{{"epoch"}, {"epoch", "x"}, {"epoch", "show", "x"}, {"epoch", "renew", "now"}} {
		if code, _, _ := runCLI(t, "", args...); code != exitUsage {
			t.Errorf("%v: exit %d, want %d", args, code, exitUsage)
		}
	}
	if code, stdout, _ := runCLI(t, "", "epoch", "help"); code != exitOK || !strings.Contains(stdout, "COPY OF THE DISK") {
		t.Errorf("help: exit %d, %q", code, stdout)
	}
}
