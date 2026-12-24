package main

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
)

type fakeSigninStore struct {
	rows  []store.SigninSeen
	audit []store.AuditLine
}

func (*fakeSigninStore) GetAccountByEmailFold(_ context.Context, email string) (store.Account, error) {
	if !strings.EqualFold(email, "user@example.test") {
		return store.Account{}, store.ErrNotFound
	}
	return store.Account{ID: 7, Email: "user@example.test"}, nil
}

func (s *fakeSigninStore) ForgetSigninSeen(_ context.Context, id int64) ([]store.SigninSeen, error) {
	if id != 7 {
		return nil, nil
	}
	rows := s.rows
	s.rows = nil
	return rows, nil
}

func (s *fakeSigninStore) AppendAudit(_ context.Context, l store.AuditLine) error {
	s.audit = append(s.audit, l)
	return nil
}

func TestSigninForget(t *testing.T) {
	t.Parallel()
	gone := time.Date(2026, 12, 20, 9, 0, 0, 0, time.UTC)
	st := &fakeSigninStore{rows: []store.SigninSeen{{AccountID: 7, AppPasswordID: 12, LastSeenAt: gone, UnlistedSince: &gone}}}
	var stdout bytes.Buffer
	e := &env{stdout: &stdout, stderr: &stdout, logger: slog.New(slog.DiscardHandler)}

	if err := runSigninForget(t.Context(), e, st, "User@Example.test"); err != nil {
		t.Fatal(err)
	}
	if out := stdout.String(); !strings.Contains(out, "app password 12") || !strings.Contains(out, "since 2026-12-20") {
		t.Errorf("output: %s", out)
	}
	if len(st.audit) != 1 || st.audit[0].Action != "signin.forget" || st.audit[0].Address != "user@example.test" {
		t.Errorf("audit: %+v", st.audit)
	}
	stdout.Reset()
	if err := runSigninForget(t.Context(), e, st, "user@example.test"); err != nil || !strings.Contains(stdout.String(), "Nothing") {
		t.Errorf("second run: %v %s", err, stdout.String())
	}
	if err := runSigninForget(t.Context(), e, st, "other@example.test"); err == nil {
		t.Error("an unknown mailbox was accepted")
	}
}
