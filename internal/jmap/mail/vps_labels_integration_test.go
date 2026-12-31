package mail_test

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/imap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/label"
	"github.com/GrupoNU/muu/internal/sieve"
	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
)

// Labels with the names that people give them, against a real Dovecot and its Sieve: put
// by hand and by a filter, taken off, renamed, searched, seen and put by another IMAP
// client, and still there after Dovecot starts again and counts its keywords anew.
//
// Besides the variables of vpsIMAPConfig:
//
//	MUU_SIEVE_TEST_HOST  the ManageSieve of the same mailbox, port 4190
//	MUU_LMTP_TEST_ADDR   host:port of its LMTP, for a message to go through the filters
//	MUU_LMTP_TEST_TO     the address it is delivered to
//	MUU_RESTART_TEST_DIR optional: the test leaves a file "please" there, and waits for
//	                     somebody to start Dovecot again and take it away
func TestVPSIntegrationLabelNames(t *testing.T) {
	cfg := vpsIMAPConfig(t)
	sieveHost, lmtp, to := os.Getenv("MUU_SIEVE_TEST_HOST"), os.Getenv("MUU_LMTP_TEST_ADDR"), os.Getenv("MUU_LMTP_TEST_TO")
	if sieveHost == "" || lmtp == "" || to == "" {
		t.Skip("set MUU_SIEVE_TEST_HOST, MUU_LMTP_TEST_ADDR and MUU_LMTP_TEST_TO to run against a real Pigeonhole")
	}
	f := newFixture(t)
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	check := func(what string, err error) {
		t.Helper()
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
	}

	check("credentials", f.store.SetAccountCredentials(ctx, f.account.ID, cfg.Username, []byte("x")))
	account, err := f.store.GetAccount(ctx, f.account.ID)
	check("account", err)
	dial := func() imap.Client {
		t.Helper()
		c := imap.New(logger)
		check("connecting", c.Connect(ctx, cfg))
		return c
	}
	connector := syncengine.ConnectorFunc(func(_ context.Context, _ store.Account, n int) (clients []imap.Client, err error) {
		for range n {
			c := imap.New(logger)
			if err := c.Connect(ctx, cfg); err != nil {
				return nil, err
			}
			clients = append(clients, c)
		}
		return clients, nil
	})
	connect := func(cctx context.Context, _ store.Account) (sieve.Client, error) {
		c := sieve.New(logger)
		return c, c.Connect(cctx, sieve.Config{Host: sieveHost, Username: cfg.Username, Password: cfg.Password, TLSServerName: cfg.TLSServerName})
	}
	c, err := connect(ctx, account)
	check("sieve", err)
	defer func() { _ = c.Close() }()
	// Nothing of another run filters what this one delivers.
	check("no script", c.SetActive(ctx, ""))
	for _, name := range []string{sieve.ManagedScriptName, sieve.BackupPrefix + sieve.ManagedScriptName + "-labels"} {
		_ = c.DeleteScript(ctx, name)
	}
	exec, err := syncengine.NewWriteExecutor(f.store, connector, syncengine.WriteOptions{Logger: logger})
	check("writer", err)
	defer exec.Close()
	writer, err := mail.NewWriterAdapter(exec)
	check("writer", err)
	f.deps.Writer, f.deps.Mailboxer = writer, writer

	first := dial()
	defer func() { _ = first.Close() }()
	syncer, err := syncengine.New(f.store, f.blobs, []imap.Client{first}, syncengine.Options{Logger: logger, Connections: 1})
	check("syncer", err)
	_, err = syncer.Run(ctx, account)
	check("first sync", err)
	watcher, err := syncengine.NewPushWatcher(f.store, f.blobs, syncengine.WatcherOptions{
		Options: syncengine.Options{Logger: logger, Connections: 1}, Connector: connector, ReconcileInterval: -1,
	})
	check("watcher", err)
	watching, stop := context.WithCancel(ctx)
	watched := make(chan struct{})
	go func() { defer close(watched); _ = watcher.Watch(watching, account) }()
	defer func() { stop(); <-watched }()

	inbox, err := f.store.GetMailboxByName(ctx, account.ID, "INBOX")
	check("INBOX", err)
	// deliver sends a message through LMTP and the filters, and waits for Muu to have it.
	sent := 0
	deliver := func() (id string, uid imap.UID) {
		t.Helper()
		sent++
		subject := fmt.Sprintf("labels %d %d", time.Now().UnixNano(), sent)
		check("LMTP", lmtpDeliver(ctx, lmtp, to, string(w1Message(subject))))
		waitFor(t, "a delivered message", 30*time.Second, func() bool {
			var n int64
			err := f.store.Pool().QueryRow(ctx, `SELECT m.id, ms.uid FROM messages m JOIN message_state ms ON ms.message_id = m.id
				WHERE m.account_id = $1 AND ms.mailbox_id = $2 AND m.subject = $3`, account.ID, inbox.ID, subject).Scan(&n, &uid)
			id = mail.EncodeEmailID(n)
			return err == nil
		})
		return id, uid
	}
	// Another IMAP client, that knows nothing of Muu.
	other := dial()
	defer func() { _ = other.Close() }()
	onServer := func(uid imap.UID) []string {
		t.Helper()
		_, keywords, ok := rawMessageFlags(ctx, t, other, "INBOX", uid)
		if !ok {
			t.Fatal("the message is not there")
		}
		// As any client has to: a mailbox spells a keyword as the first that used it, and
		// the script of an earlier Muu says "Clients".
		keywords = store.FoldKeywords(keywords)
		slices.Sort(keywords)
		return keywords
	}
	set := func(id, patch string) map[string]any {
		t.Helper()
		return f.callQuery(t, "Email/set", fmt.Sprintf(`{"accountId":%q,"update":{%q:%s}}`, f.accountID(), id, patch))
	}
	mustSet := func(id, patch string) {
		t.Helper()
		if out := set(id, patch); out["notUpdated"] != nil {
			t.Fatalf("%s: %v", patch, out["notUpdated"])
		}
	}
	finds := func(name, id string) bool {
		t.Helper()
		out := f.callQuery(t, "Email/query", fmt.Sprintf(`{"accountId":%q,"filter":{"hasKeyword":%q}}`, f.accountID(), label.Keyword(name)))
		ids, _ := out["ids"].([]any)
		return slices.Contains(ids, any(id))
	}
	keywordsOf := func(names ...string) (out []string) {
		for _, name := range names {
			out = append(out, label.Keyword(name))
		}
		slices.Sort(out)
		return slices.Compact(out)
	}

	names := []string{"Facturación", "Órdenes", "Ordenes", "Clientes nuevos", "Ñandú", "Pingüino", "💡 Ideas", "work/clients", `50% (viejo)`}

	// By hand, all of them, and seen by the other client.
	id, uid := deliver()
	for _, name := range names {
		mustSet(id, fmt.Sprintf(`{%q:true}`, "keywords/"+strings.ReplaceAll(label.Keyword(name), "/", "~1")))
		if !finds(name, id) {
			t.Errorf("%s was put and a search does not find it", name)
		}
	}
	if got, want := onServer(uid), keywordsOf(names...); !slices.Equal(got, want) {
		t.Fatalf("the server has %q, want %q", got, want)
	}
	// Taken off, and renamed.
	mustSet(id, `{"keywords/`+label.Keyword("Órdenes")+`":null}`)
	mustSet(id, `{"keywords/`+label.Keyword("Facturación")+`":null,"keywords/`+label.Keyword("Facturación 2027")+`":true}`)
	left := append(slices.Clone(names[2:]), "Facturación 2027")
	if got, want := onServer(uid), keywordsOf(left...); !slices.Equal(got, want) {
		t.Fatalf("after taking one off and renaming another the server has %q, want %q", got, want)
	}
	if finds("Órdenes", id) || finds("Facturación", id) || !finds("facturación 2027", id) || !finds("Ordenes", id) {
		t.Error("a search does not say what the message has")
	}
	// What cannot be a keyword is refused here, and says what is wrong.
	for _, bad := range []string{"$label:Facturación", "$label:Clientes nuevos", label.Keyword("Contrataciones de años añejísimos")} {
		out := set(id, fmt.Sprintf(`{%q:true}`, "keywords/"+bad))
		raw, _ := json.Marshal(out["notUpdated"])
		if !strings.Contains(string(raw), "invalidProperties") || !strings.Contains(string(raw), "keyword") {
			t.Errorf("%s: %s, want it refused with a reason", bad, raw)
		}
	}

	// Put by the other client, in capitals: Muu says it as its own.
	if _, err := other.SelectQResync(ctx, "INBOX", 0, 0); err != nil {
		t.Fatal(err)
	}
	_, err = other.StoreFlags(ctx, []imap.UID{uid}, imap.FlagDelta{Op: imap.FlagsAdd, Flags: []string{"$label:A^C3^B1O"}}, 0)
	check("the other client", err)
	waitFor(t, "the label of the other client", 30*time.Second, func() bool { return finds("Año", id) })

	// A script that Muu wrote before names were escaped puts nothing.
	adapter, err := mail.NewSieveAdapter(mail.SieveAdapterConfig{Store: f.store, Blobs: f.blobs, Connect: connect})
	check("sieve adapter", err)
	labels := []string{"Órdenes", "Ordenes", "Clientes nuevos", "💡 Ideas", "Clients", "ÓRDENES"}
	rule := mail.FilterRuleValue{ID: "r1", Type: "filter", Enabled: true, Subject: []string{"labels"}, Labels: labels}
	check("saving a filter", adapter.PutFilters(ctx, account.ID, []mail.FilterRuleValue{rule}, mail.ForwardAllValue{}))
	script, err := c.GetScript(ctx, sieve.ManagedScriptName)
	check("reading the script", err)
	lines := strings.Split(string(script), "\r\n")
	for i, line := range lines {
		if strings.HasPrefix(line, "    addflag ") {
			lines[i] = `    addflag ["$label:` + strings.Join(labels, `", "$label:`) + `"];`
		}
	}
	earlier := strings.Join(lines, "\r\n")
	_, err = c.PutScript(ctx, sieve.ManagedScriptName, []byte(earlier))
	check("the script of an earlier Muu", err)
	_, uid = deliver()
	t.Logf("with the earlier script a message gets %q", onServer(uid))

	// Nobody's preferences name such a label: it stays. Then they do, and it is corrected.
	check("correcting", adapter.CorrectLabels(ctx))
	if script, _ = c.GetScript(ctx, sieve.ManagedScriptName); string(script) != earlier {
		t.Error("a script was written of an account that has no such label")
	}
	prefs := store.DefaultPrefs()
	prefs.Labels = map[string]store.LabelPrefs{"$label:Órdenes": {Color: "blue", Visibility: "show"}}
	_, err = f.store.PutPrefs(ctx, account.ID, prefs)
	check("preferences", err)
	for range 2 {
		check("correcting", adapter.CorrectLabels(ctx))
	}
	if script, _ = c.GetScript(ctx, sieve.BackupPrefix+sieve.ManagedScriptName+"-labels"); string(script) != earlier {
		t.Error("the earlier script was not kept")
	}
	id, uid = deliver()
	if got, want := onServer(uid), keywordsOf(labels...); !slices.Equal(got, want) {
		t.Errorf("the filter put %q, want %q", got, want)
	}
	for _, name := range labels {
		if !finds(name, id) {
			t.Errorf("the filter put %s and a search does not find it", name)
		}
	}
	filters, err := adapter.GetFilters(ctx, account.ID)
	check("reading the filters", err)
	if len(filters.Rules) != 1 || !slices.Equal(filters.Rules[0].Labels, labels) {
		t.Errorf("the settings show %+v, want the names as they were typed", filters.Rules)
	}

	dir := os.Getenv("MUU_RESTART_TEST_DIR")
	if dir == "" {
		return
	}
	check("asking", os.WriteFile(dir+"/please", nil, 0o600))
	waitFor(t, "Dovecot to start again", time.Minute, func() bool { _, err := os.Stat(dir + "/please"); return err != nil })
	other = dial()
	if got, want := onServer(uid), keywordsOf(labels...); !slices.Equal(got, want) {
		t.Errorf("after starting again the server has %q, want %q", got, want)
	}
	waitFor(t, "a write after starting again", time.Minute, func() bool {
		return set(id, `{"keywords/`+label.Keyword("Clientes nuevos")+`":null}`)["notUpdated"] == nil
	})
	if got, want := onServer(uid), keywordsOf("Órdenes", "Ordenes", "💡 Ideas", "Clients"); !slices.Equal(got, want) {
		t.Errorf("then one is taken off, and it has %q, want %q", got, want)
	}
}

// lmtpDeliver hands a message over to a local delivery server (RFC 2033).
func lmtpDeliver(ctx context.Context, addr, to, message string) error {
	conn, err := (&net.Dialer{Timeout: 10 * time.Second}).DialContext(ctx, "tcp", addr)
	if err != nil {
		return err
	}
	defer func() { _ = conn.Close() }()
	r := bufio.NewReader(conn)
	for _, step := range []struct{ say, want string }{
		{"", "220"}, {"LHLO test", "250"}, {"MAIL FROM:<shop@sender.example>", "250"}, {"RCPT TO:<" + to + ">", "250"},
		{"DATA", "354"}, {message + "\r\n.", "250"}, {"QUIT", "221"},
	} {
		if step.say != "" {
			if _, err := io.WriteString(conn, step.say+"\r\n"); err != nil {
				return err
			}
		}
		for {
			line, err := r.ReadString('\n')
			if err != nil {
				return err
			}
			if !strings.HasPrefix(line, step.want) {
				return fmt.Errorf("%.20q got %q", step.say, line)
			}
			if len(line) < 4 || line[3] != '-' {
				break
			}
		}
	}
	return nil
}
