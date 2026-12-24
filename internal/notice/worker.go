package notice

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
)

const (
	// interval is how often what is owed is looked for, besides at each sign-in.
	interval = 30 * time.Second
	// page is how many are read at a time.
	page = 100
	// keepTrying is how long after the sign-in a notice still makes sense.
	keepTrying = 3 * 24 * time.Hour
	// attemptTimeout bounds one message.
	attemptTimeout = time.Minute

	firstRetry = time.Minute
	lastRetry  = time.Hour
)

// The results, which are the states of the row and the labels of
// muu_new_device_notice_total.
const (
	Sent    = "sent"
	Failed  = "failed"
	Skipped = "skipped"
)

// Store is what the worker reads and writes. *store.Store satisfies it.
type Store interface {
	PendingDeviceNotices(ctx context.Context, afterID int64, limit int) ([]store.DeviceNotice, error)
	SettleDeviceNotice(ctx context.Context, sessionID int64, state string) error
	GetMailboxByRole(ctx context.Context, accountID int64, role store.MailboxRole) (store.Mailbox, error)
	MailboxContainsMessageID(ctx context.Context, mailboxID int64, messageID string) (bool, error)
	GetPrefs(ctx context.Context, accountID int64) (store.PrefsRecord, error)
}

// Appender puts a message in a mailbox. *sync.WriteExecutor satisfies it.
type Appender interface {
	ApplyAppend(ctx context.Context, accountID, mailboxID int64, raw []byte, flags []string) (syncengine.AppendedMessage, error)
}

var (
	_ Store    = (*store.Store)(nil)
	_ Appender = (*syncengine.WriteExecutor)(nil)
)

// Config configures a Worker. Everything but Count is required.
type Config struct {
	Store    Store
	Appender Appender
	// Off settles what is owed without writing anything
	// (MUU_NEW_DEVICE_NOTICE=0), so that turning it on again does not tell of
	// what is long past.
	Off bool
	// Brand is the name a host goes by, and ListURL where its "Your devices" is.
	Brand   func(host string) string
	ListURL func(host string) string
	// Count is told each result. Optional.
	Count func(result string)
	Log   *slog.Logger
}

// Worker writes the notices that sessions were born owing.
type Worker struct {
	cfg  Config
	wake chan struct{}
	now  func() time.Time
	// retries is when each that failed is tried again. In memory: after a restart
	// all are tried at once, and one that did arrive is recognized.
	retries map[int64]retry
}

type retry struct {
	at   time.Time
	wait time.Duration
}

// New makes a Worker.
func New(cfg Config) *Worker {
	return &Worker{cfg: cfg, wake: make(chan struct{}, 1), now: time.Now, retries: map[int64]retry{}}
}

// Wake has it look now. It never blocks.
func (w *Worker) Wake() {
	select {
	case w.wake <- struct{}{}:
	default:
	}
}

// Run works until ctx ends.
func (w *Worker) Run(ctx context.Context) {
	t := time.NewTicker(interval)
	defer t.Stop()
	for {
		w.pass(ctx)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-w.wake:
		}
	}
}

// pass goes once over everything that is owed. One that fails does not hold up the
// others.
func (w *Worker) pass(ctx context.Context) {
	var after int64
	for ctx.Err() == nil {
		owed, err := w.cfg.Store.PendingDeviceNotices(ctx, after, page)
		if err != nil {
			w.warn(ctx, "reading the notices of new devices failed", err)
			return
		}
		for _, n := range owed {
			after = n.SessionID
			w.one(ctx, n)
		}
		if len(owed) < page {
			return
		}
	}
}

func (w *Worker) one(ctx context.Context, n store.DeviceNotice) {
	now := w.now()
	if w.cfg.Off || n.AccountID == 0 {
		w.settle(ctx, n, Skipped)
		return
	}
	if r, ok := w.retries[n.SessionID]; ok && now.Before(r.at) {
		return
	}
	// Also about a session that is over by now: whoever took everything and left
	// is who this is for.
	if now.Sub(n.CreatedAt) > keepTrying {
		w.cfg.Log.Error("notice: a mailbox could not be told of a new device, and will not be", "account_id", n.AccountID, "device", n.PublicID)
		w.settle(ctx, n, Failed)
		return
	}
	attempt, cancel := context.WithTimeout(ctx, attemptTimeout)
	defer cancel()
	if err := w.write(attempt, n, now); err != nil {
		r := w.retries[n.SessionID]
		r.wait = min(max(2*r.wait, firstRetry), lastRetry)
		r.at = now.Add(r.wait)
		w.retries[n.SessionID] = r
		w.warn(ctx, "a mailbox could not be told of a new device; it will be tried again", err, "account_id", n.AccountID, "device", n.PublicID)
		return
	}
	w.settle(ctx, n, Sent)
}

func (w *Worker) write(ctx context.Context, n store.DeviceNotice, now time.Time) error {
	inbox, err := w.cfg.Store.GetMailboxByRole(ctx, n.AccountID, store.RoleInbox)
	if err != nil {
		return fmt.Errorf("finding the inbox: %w", err)
	}
	if there, err := w.cfg.Store.MailboxContainsMessageID(ctx, inbox.ID, messageID(n)); err != nil || there {
		return err
	}
	lang := ""
	switch p, err := w.cfg.Store.GetPrefs(ctx, n.AccountID); {
	case err == nil:
		lang = p.Prefs.Language
	case !errors.Is(err, store.ErrPrefsUnknownVersion):
		return err
	}
	_, err = w.cfg.Appender.ApplyAppend(ctx, n.AccountID, inbox.ID, message(n, lang, w.cfg.Brand(n.Host), w.cfg.ListURL(n.Host), now), nil)
	return err
}

func (w *Worker) settle(ctx context.Context, n store.DeviceNotice, state string) {
	delete(w.retries, n.SessionID)
	if err := w.cfg.Store.SettleDeviceNotice(ctx, n.SessionID, state); err != nil {
		w.warn(ctx, "recording a notice failed", err, "device", n.PublicID)
		return
	}
	if w.cfg.Count != nil {
		w.cfg.Count(state)
	}
}

// warn logs a failure, unless it is only the daemon stopping.
func (w *Worker) warn(ctx context.Context, msg string, err error, attrs ...any) {
	if ctx.Err() == nil {
		w.cfg.Log.Warn("notice: "+msg, append(attrs, "error", err)...)
	}
}
