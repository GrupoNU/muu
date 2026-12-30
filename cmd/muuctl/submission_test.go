package main

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/submit"
)

// Usage errors come before anything is opened, and a Message-ID is one.
func TestMarkSentTakesOnlyANumber(t *testing.T) {
	t.Setenv("MUU_DATABASE_URL", "")
	for _, args := range [][]string{
		{}, {"x"}, {"mark-sent"}, {"mark-sent", "1", "2"}, {"mark-sent", "0"}, {"mark-sent", "s1"}, {"mark-sent", "1 OR 1=1"},
		{"mark-sent", "x'OR(message_rfc_id)<>'@a"}, {"mark-sent", "99999999999999999999"},
	} {
		if code, _, _ := runCLI(t, "", append([]string{"submission"}, args...)...); code != exitUsage {
			t.Errorf("%q: exit %d, want %d", args, code, exitUsage)
		}
	}
}

func TestMarkSent(t *testing.T) {
	dsn := os.Getenv("MUU_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("MUU_TEST_DATABASE_URL is not set")
	}
	db, err := sql.Open("pgx", dsn)
	if err != nil {
		t.Fatal(err)
	}
	if err := store.Migrate(t.Context(), db); err != nil {
		t.Fatal(err)
	}
	_ = db.Close()
	t.Setenv("MUU_DATABASE_URL", dsn)
	st, err := store.Open(t.Context(), store.Config{DSN: dsn, ApplicationName: programName})
	if err != nil {
		t.Fatal(err)
	}
	defer st.Close()
	acct, err := st.CreateAccount(t.Context(), store.Account{Email: fmt.Sprintf("mark-%d@example.test", time.Now().UnixNano()), IMAPHost: "h", IMAPPort: 143})
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = st.DeleteAccount(t.Context(), acct.ID, time.Now()) }()

	n := 0
	in := func(set string) store.SendIntent {
		t.Helper()
		n++
		payload, err := json.Marshal(submit.IntentEnvelope{RcptTo: []string{"dest\x1b[2J@example.test"}})
		if err != nil {
			t.Fatal(err)
		}
		// What a terminal would obey, in 7 bits, in 8 bits, and by hiding.
		id := fmt.Sprintf("x'OR(message_rfc_id)<>'\x1b]0;t\a\u009b2J\u202e%d.%d@a", acct.ID, n)
		made, err := st.EnqueueSendIntent(t.Context(), acct.ID, int64(n), id, payload, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if _, err := st.Pool().Exec(t.Context(), `UPDATE intents SET `+set+` WHERE id = $1`, made.ID); err != nil {
			t.Fatal(err)
		}
		return made
	}
	accepted := func(of store.SendIntent) bool {
		t.Helper()
		now, err := st.SendIntentByID(t.Context(), of.ID)
		if err != nil {
			t.Fatal(err)
		}
		return now.AcceptedReply == "recorded by hand"
	}
	mark := func(answer string, of store.SendIntent) (int, string) {
		t.Helper()
		code, stdout, stderr := runCLI(t, answer, "submission", "mark-sent", fmt.Sprint(of.ID))
		for _, r := range stdout + stderr {
			if r != '\n' && (r < ' ' || r > '~') {
				t.Fatalf("%U reaches the terminal:\n%q", r, stdout+stderr)
			}
		}
		return code, stdout + stderr
	}

	stranded, waiting := in(`state = 'in_flight', attempts = 1`), in(`state = 'queued'`)
	others := map[string]store.SendIntent{
		"waiting to be sent":     waiting,
		"it waited in a backup":  in(`state = 'queued', held_since = now()`),
		"it was given up":        in(`state = 'failed'`),
		"it was canceled":        in(`state = 'canceled'`),
		"it is recorded already": in(`state = 'in_flight', accepted_at = now(), accepted_reply = '250'`),
	}
	for why, of := range others {
		if code, said := mark("sent\n", of); code != exitFailure || !strings.Contains(said, why) || accepted(of) {
			t.Errorf("%s: exit %d, %s", why, code, said)
		}
	}
	if code, said := mark("sent\n", store.SendIntent{ID: 1<<53 + 1}); code != exitFailure || !strings.Contains(said, "there is no submission") {
		t.Errorf("one that is not there: exit %d, %s", code, said)
	}
	for _, answer := range []string{"", "\n", "y\n", "yes\n"} {
		if code, said := mark(answer, stranded); code != exitFailure || accepted(stranded) {
			t.Errorf("the answer %q: exit %d, %s", answer, code, said)
		}
	}

	muud, err := store.Open(t.Context(), store.Config{DSN: dsn, ApplicationName: "muud"})
	if err != nil {
		t.Fatal(err)
	}
	code, said := mark("sent\n", stranded)
	muud.Close()
	if code != exitFailure || !strings.Contains(said, `"muud" is connected`) || accepted(stranded) {
		t.Errorf("with muud running: exit %d, %s", code, said)
	}
	// Its sessions end a moment after it closes them.
	for range 100 {
		names, _, err := st.OtherPrograms(t.Context(), programName)
		if err != nil {
			t.Fatal(err)
		}
		if len(names) == 0 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}

	// Something else that watches the database does not stand in the way.
	watcher, err := store.Open(t.Context(), store.Config{DSN: dsn, ApplicationName: "exporter"})
	if err != nil {
		t.Fatal(err)
	}
	defer watcher.Close()
	code, said = mark("sent\n", stranded)
	if !strings.Contains(said, `connected to the database: "exporter"`) {
		t.Errorf("it does not say who else is there: %s", said)
	}
	if code != exitOK || !accepted(stranded) || !strings.Contains(said, acct.Email) || !strings.Contains(said, `"dest\x1b[2J@example.test"`) {
		t.Errorf("exit %d, %s", code, said)
	}
	if accepted(waiting) {
		t.Error("another message was recorded as well")
	}
	if code, said := mark("sent\n", stranded); code != exitFailure || !strings.Contains(said, "recorded already") {
		t.Errorf("a second time: exit %d, %s", code, said)
	}

	// A name in the connection string is everybody's.
	t.Setenv("MUU_DATABASE_URL", dsn+"&application_name=same")
	if code, said := mark("\n", in(`state = 'in_flight'`)); code != exitFailure || !strings.Contains(said, "cannot be told") {
		t.Errorf("without names: exit %d, %s", code, said)
	}
}
