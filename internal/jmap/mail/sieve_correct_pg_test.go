package mail_test

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/sieve"
	"github.com/GrupoNU/muu/internal/store"
)

// deaf is a mail server that takes the connection and does not answer.
type deaf struct{ *memSieveClient }

func (deaf) ListScripts(ctx context.Context) ([]sieve.ScriptInfo, error) {
	<-ctx.Done()
	return nil, ctx.Err()
}

// At the start of muud each account that needs it is corrected, whatever happens with the
// others: one whose mail server is not there, one that does not answer, one that has no
// such label and one that is disabled. What it does with a script is in
// internal/sieve/correct_test.go.
func TestCorrectLabelsGoesThroughTheAccounts(t *testing.T) {
	f := newFixture(t)
	defer mail.CorrectionPatienceForTest(300 * time.Millisecond)()

	const wrong, right = `"$label:Órdenes"`, `"$label:^c3^b3rdenes"`
	servers := map[int64]*memSieveClient{}
	var failing, silent int64
	connect := func(_ context.Context, account store.Account) (sieve.Client, error) {
		server, ours := servers[account.ID]
		switch {
		case !ours:
			return nil, errors.New("an account of another test")
		case account.ID == failing:
			return nil, errors.New("connection refused")
		case account.ID == silent:
			return deaf{server}, nil
		}
		return server, nil
	}
	pushed := &pushes{}
	adapter, err := mail.NewSieveAdapter(mail.SieveAdapterConfig{Store: f.store, Blobs: f.blobs, Connect: connect, Observer: pushed})
	if err != nil {
		t.Fatal(err)
	}
	account := func(name, key string) int64 {
		t.Helper()
		a, err := f.store.CreateAccount(f.ctx, store.Account{Email: fmt.Sprintf("%s-%d@example.test", name, time.Now().UnixNano()), IMAPHost: "dovecot.internal"})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = f.store.DeleteAccount(context.Background(), a.ID, time.Now()) })
		servers[a.ID] = newMemSieveClient()
		rule := mail.FilterRuleValue{ID: "r1", Type: "filter", Enabled: true, From: []string{"shop@sender.example"}, Labels: []string{"Órdenes"}}
		if err := adapter.PutFilters(f.ctx, a.ID, []mail.FilterRuleValue{rule}, mail.ForwardAllValue{}); err != nil {
			t.Fatal(err)
		}
		script := string(servers[a.ID].scripts[sieve.ManagedScriptName])
		if !strings.Contains(script, right) {
			t.Fatalf("the script does not say %s:\n%s", right, script)
		}
		servers[a.ID].scripts[sieve.ManagedScriptName] = []byte(strings.Replace(script, right, wrong, 1))
		prefs := store.DefaultPrefs()
		prefs.Labels = map[string]store.LabelPrefs{key: {Color: "blue", Visibility: "show"}}
		if _, err := f.store.PutPrefs(f.ctx, a.ID, prefs); err != nil {
			t.Fatal(err)
		}
		return a.ID
	}
	failing, silent = -1, -1
	refused, quiet := account("refused", "$label:Órdenes"), account("quiet", "$label:Órdenes")
	other, disabled := account("other", "$label:Clients"), account("disabled", "$label:Órdenes")
	good := account("good", "$label:Órdenes")
	failing, silent = refused, quiet
	if err := f.store.SetAccountState(f.ctx, disabled, store.AccountDisabled); err != nil {
		t.Fatal(err)
	}
	pushed.results = nil

	for range 2 {
		if err := adapter.CorrectLabels(f.ctx); err != nil {
			t.Fatal(err)
		}
	}
	for name, id := range map[string]int64{"refused": refused, "quiet": quiet, "other": other, "disabled": disabled} {
		if server := servers[id]; len(server.scripts) != 1 || !strings.Contains(string(server.scripts[sieve.ManagedScriptName]), wrong) {
			t.Errorf("%s: %q, want it as it was", name, server.scripts)
		}
	}
	server := servers[good]
	if server.active != sieve.ManagedScriptName || !strings.Contains(string(server.scripts[sieve.ManagedScriptName]), right) ||
		!strings.Contains(string(server.scripts["muu-backup-muu-labels"]), wrong) {
		t.Errorf("good: active %q, %q; want it corrected and the earlier one kept", server.active, server.scripts)
	}
	if n := pushed.count("ok"); n != 1 {
		t.Errorf("%d corrections were counted, want one", n)
	}

	// muud stops meanwhile.
	stopped, cancel := context.WithCancel(f.ctx)
	cancel()
	if err := adapter.CorrectLabels(stopped); err == nil {
		t.Error("it went on after being told to stop")
	}
}

type pushes struct{ results []string }

func (p *pushes) ScriptPushed(result string)  { p.results = append(p.results, result) }
func (p *pushes) VerificationMailSent(string) {}
func (p *pushes) VacationConfigured(bool)     {}

func (p *pushes) count(result string) (n int) {
	for _, one := range p.results {
		if one == result {
			n++
		}
	}
	return n
}
