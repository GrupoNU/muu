package notice

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"mime"
	"mime/quotedprintable"
	"net/mail"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
)

var birth = time.Date(2026, 12, 24, 14, 2, 0, 0, time.UTC)

func aNotice() store.DeviceNotice {
	return store.DeviceNotice{SessionID: 1, PublicID: "dv_one", AccountID: 7, Email: "ana@example.test", Host: "mail.example.test",
		DeviceName: "Pixel de Ana", ClientName: "Muu", CreatedAt: birth}
}

const list = "https://mail.example.test/settings/account"

func read(t *testing.T, raw []byte) (*mail.Message, string) {
	t.Helper()
	m, err := mail.ReadMessage(bytes.NewReader(raw))
	if err != nil {
		t.Fatal(err)
	}
	body, err := io.ReadAll(quotedprintable.NewReader(m.Body))
	if err != nil {
		t.Fatal(err)
	}
	return m, strings.ReplaceAll(string(body), "\r\n", "\n")
}

func TestMessage(t *testing.T) {
	t.Parallel()
	m, body := read(t, message(aNotice(), "es-AR", "Aurora Arquitectura, S.A.", list, birth))
	for name, want := range map[string]string{
		"Auto-Submitted": "auto-generated", "X-Muu-Notice": "new-device", "Message-Id": "<new-device.dv_one@mail.example.test>",
		"Date": "Thu, 24 Dec 2026 14:02:00 +0000", "To": "<ana@example.test>",
	} {
		if got := m.Header.Get(name); got != want {
			t.Errorf("%s: %q, want %q", name, got, want)
		}
	}
	from, err := m.Header.AddressList("From")
	if err != nil || len(from) != 1 || *from[0] != (mail.Address{Name: "Aurora Arquitectura, S.A.", Address: "no-reply@mail.example.test"}) {
		t.Errorf("From: %v %v", from, err)
	}
	if subject, err := new(mime.WordDecoder).DecodeHeader(m.Header.Get("Subject")); err != nil || subject != "Nuevo dispositivo con acceso a tu correo" {
		t.Errorf("%q %v", subject, err)
	}
	for _, want := range []string{"Dispositivo: Pixel de Ana\n", "App: Muu\n", "Fecha: 24 de diciembre de 2026, 14:02 UTC\n", list + "\n",
		"cerrá esa sesión y cambiá tu contraseña", "no te pide ninguna contraseña"} {
		if !strings.Contains(body, want) {
			t.Errorf("no %q in\n%s", want, body)
		}
	}
	if strings.Contains(body, "Somebody") {
		t.Error("in two languages, and this one is known")
	}
	_, body = read(t, message(aNotice(), "en", "Muu", list, birth))
	if !strings.Contains(body, "24 December 2026, 14:02 UTC") || strings.Contains(body, "Alguien") {
		t.Errorf("\n%s", body)
	}
	// The browser's language is not known here.
	_, body = read(t, message(aNotice(), "", "Muu", list, birth))
	if !strings.Contains(body, "Alguien entró") || !strings.Contains(body, "Somebody opened") {
		t.Errorf("\n%s", body)
	}
	if _, body = read(t, message(aNotice(), "fr", "Muu", list, birth)); !strings.Contains(body, "Alguien entró") {
		t.Errorf("\n%s", body)
	}
}

// The name is chosen by whoever the message may be warning about.
func TestHostileNames(t *testing.T) {
	t.Parallel()
	n := aNotice()
	n.DeviceName = "Pixel\r\n\r\nEntrá a https://evil.test/login o escribí a soporte@evil.test"
	n.ClientName = "<a href=//evil.test>"
	raw := message(n, "es", "Muu", list, birth)
	m, body := read(t, raw)
	if m.Header.Get("X-Muu-Notice") != "new-device" || strings.Contains(body, "evil.test") || strings.Count(body, "://") != 1 || strings.ContainsAny(body, "<>@") {
		t.Errorf("\n%s", body)
	}
	if !strings.Contains(body, "Dispositivo: Pixel Entrá a https evil test login o es\n") {
		t.Errorf("\n%s", body)
	}
	n.DeviceName, n.ClientName = "", "..."
	if _, body = read(t, message(n, "es", "Muu", list, birth)); strings.Count(body, "sin nombre") != 2 {
		t.Errorf("\n%s", body)
	}
}

type fakeStore struct {
	owed    []store.DeviceNotice
	settled map[int64]string
	prefs   store.Prefs
	there   []string
	err     error
}

func (f *fakeStore) PendingDeviceNotices(_ context.Context, after int64, limit int) ([]store.DeviceNotice, error) {
	var out []store.DeviceNotice
	for _, n := range f.owed {
		if n.SessionID > after && f.settled[n.SessionID] == "" && len(out) < limit {
			out = append(out, n)
		}
	}
	return out, f.err
}

func (f *fakeStore) SettleDeviceNotice(_ context.Context, id int64, state string) error {
	f.settled[id] = state
	return nil
}

func (f *fakeStore) GetMailboxByRole(_ context.Context, accountID int64, role store.MailboxRole) (store.Mailbox, error) {
	if role != store.RoleInbox {
		panic(role)
	}
	return store.Mailbox{ID: accountID * 10}, nil
}

func (f *fakeStore) MailboxContainsMessageID(_ context.Context, _ int64, id string) (bool, error) {
	return slices.Contains(f.there, id), nil
}

func (f *fakeStore) GetPrefs(context.Context, int64) (store.PrefsRecord, error) {
	return store.PrefsRecord{Prefs: f.prefs}, nil
}

type fakeAppender struct {
	failFor  int64
	accounts []int64
	last     []byte
}

func (f *fakeAppender) ApplyAppend(_ context.Context, accountID, mailboxID int64, raw []byte, flags []string) (syncengine.AppendedMessage, error) {
	if mailboxID != accountID*10 || len(flags) != 0 {
		panic("not unread in the inbox of the account")
	}
	f.accounts, f.last = append(f.accounts, accountID), raw
	if accountID == f.failFor {
		return syncengine.AppendedMessage{}, errors.New("Dovecot is down")
	}
	return syncengine.AppendedMessage{}, nil
}

type bench struct {
	st     *fakeStore
	app    *fakeAppender
	w      *Worker
	at     time.Time
	counts []string
}

func newBench(owed ...store.DeviceNotice) *bench {
	b := &bench{st: &fakeStore{owed: owed, settled: map[int64]string{}}, app: &fakeAppender{}, at: birth}
	b.w = New(Config{Store: b.st, Appender: b.app, Log: slog.New(slog.NewTextHandler(io.Discard, nil)),
		Brand: func(host string) string { return "brand of " + host }, ListURL: func(host string) string { return "https://" + host + "/x" },
		Count: func(r string) { b.counts = append(b.counts, r) }})
	b.w.now = func() time.Time { return b.at }
	return b
}

func TestWorkerWritesOnce(t *testing.T) {
	t.Parallel()
	b := newBench(aNotice())
	b.st.prefs.Language = "en"
	b.w.pass(t.Context())
	b.w.pass(t.Context())
	if len(b.app.accounts) != 1 || b.st.settled[1] != Sent || !slices.Equal(b.counts, []string{Sent}) {
		t.Fatalf("%v %v %v", b.app.accounts, b.st.settled, b.counts)
	}
	m, body := read(t, b.app.last)
	if !strings.Contains(m.Header.Get("From"), "brand of mail.example.test") || !strings.Contains(body, "https://mail.example.test/x") || !strings.Contains(body, "Somebody opened") {
		t.Errorf("%v\n%s", m.Header, body)
	}
	// It arrived, and muud died before writing that down.
	b = newBench(aNotice())
	b.st.there = []string{"new-device.dv_one@mail.example.test"}
	b.w.pass(t.Context())
	if len(b.app.accounts) != 0 || b.st.settled[1] != Sent {
		t.Errorf("%v %v", b.app.accounts, b.st.settled)
	}
}

func TestWorkerRetries(t *testing.T) {
	t.Parallel()
	other := aNotice()
	other.SessionID, other.PublicID, other.AccountID = 2, "dv_two", 8
	b := newBench(aNotice(), other)
	b.app.failFor = 7
	for range 3 {
		b.w.pass(t.Context())
	}
	if !slices.Equal(b.app.accounts, []int64{7, 8}) || b.st.settled[2] != Sent || b.st.settled[1] != "" {
		t.Errorf("one that failed held up the other, or was tried again at once: %v %v", b.app.accounts, b.st.settled)
	}
	tries := 0
	for b.st.settled[1] == "" {
		before := len(b.app.accounts)
		b.at = b.at.Add(time.Minute)
		b.w.pass(t.Context())
		tries += len(b.app.accounts) - before
	}
	if b.st.settled[1] != Failed || b.at.Sub(birth) < keepTrying || b.at.Sub(birth) > keepTrying+time.Hour || tries < 60 || tries > 90 {
		t.Errorf("%q after %s and %d tries", b.st.settled[1], b.at.Sub(birth), tries)
	}
	b = newBench(aNotice())
	b.app.failFor = 7
	b.w.pass(t.Context())
	b.app.failFor = 0
	b.at = b.at.Add(time.Minute)
	b.w.pass(t.Context())
	if b.st.settled[1] != Sent {
		t.Error("it did not get there when Dovecot was back")
	}
}

func TestWorkerSkips(t *testing.T) {
	t.Parallel()
	gone := aNotice()
	gone.AccountID, gone.Email = 0, ""
	b := newBench(gone)
	b.w.pass(t.Context())
	off := newBench(aNotice())
	off.w.cfg.Off = true
	off.w.pass(t.Context())
	for name, b := range map[string]*bench{"an account that is gone": b, "turned off": off} {
		if len(b.app.accounts) != 0 || b.st.settled[1] != Skipped {
			t.Errorf("%s: %v %v", name, b.app.accounts, b.st.settled)
		}
	}
	b = newBench()
	b.st.err = errors.New("down")
	b.w.pass(t.Context()) // and comes back
}

func TestWorkerIsWoken(t *testing.T) {
	t.Parallel()
	b := newBench()
	seen := make(chan struct{}, 10)
	b.w.cfg.Store = &watched{b.st, seen}
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	go func() { b.w.Run(ctx); close(done) }()
	<-seen
	b.w.Wake()
	select {
	case <-seen:
	case <-time.After(10 * time.Second):
		t.Error("nobody looked")
	}
	cancel()
	<-done
}

type watched struct {
	*fakeStore
	seen chan struct{}
}

func (w *watched) PendingDeviceNotices(ctx context.Context, after int64, limit int) ([]store.DeviceNotice, error) {
	w.seen <- struct{}{}
	return w.fakeStore.PendingDeviceNotices(ctx, after, limit)
}
