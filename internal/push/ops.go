package push

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/GrupoNU/muu/internal/crypto"
	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/webpush"
)

// What an operator can see and try (L2-push §15).

// Recorder counts what happens. Every word it is given is one of a fixed set, or
// the name of a service in the allow-list: never something a client or a push
// service chose.
type Recorder interface {
	// CandidateError is a mail that was stored and could not be recorded as
	// news.
	CandidateError()
	// Sent is a request that carried a notification and what came of it.
	Sent(class, service, result string)
	// Latency is how long after reaching the store a mail was taken by the push
	// service.
	Latency(class string, d time.Duration)
	// Suppressed is a mail that a subscription was not told about.
	Suppressed(reason string)
	// Dropped is a notification given up because the service refuses it.
	Dropped(reason string)
	Verified(result string)
	Destroyed(reason string)
}

type nopRecorder struct{}

func (nopRecorder) CandidateError()               {}
func (nopRecorder) Sent(string, string, string)   {}
func (nopRecorder) Latency(string, time.Duration) {}
func (nopRecorder) Suppressed(string)             {}
func (nopRecorder) Dropped(string)                {}
func (nopRecorder) Verified(string)               {}
func (nopRecorder) Destroyed(string)              {}

func (c class) String() string {
	if c == silent {
		return "silent"
	}
	return "visible"
}

// result is the word for an answer in the metrics.
func (a answer) result() string {
	_, condemned := a.condemns()
	switch {
	case a.accepted():
		return "ok"
	case condemned:
		return "gone"
	case a.refusesUs():
		return "auth"
	case a.verdict() == originFull:
		return "rate_limited_key"
	case a.status == http.StatusTooManyRequests:
		return "rate_limited"
	case a.everyone, a.rejects():
		return "rejected"
	}
	return "error"
}

func (s *Service) destroyedFor(reasons []string) {
	for _, r := range reasons {
		s.opts.Recorder.Destroyed(r)
	}
}

// noteSunset remembers the date a service announces that it will be gone
// (RFC 8594).
func (s *Service) noteSunset(service string, header http.Header) {
	at, err := http.ParseTime(header.Get("Sunset"))
	s.mu.Lock()
	known, was := s.sunsets[service]
	if err != nil {
		delete(s.sunsets, service)
	} else {
		s.sunsets[service] = at
	}
	s.mu.Unlock()
	if err == nil && (!was || !known.Equal(at)) {
		s.log.Warn("push: the push service announces its retirement; after that date nobody will be notified through it",
			"service", service, "date", at.UTC().Format(time.DateOnly))
	}
}

// Sunsets are the retirement dates that services have announced, by service.
func (s *Service) Sunsets() map[string]time.Time {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]time.Time, len(s.sunsets))
	for k, v := range s.sunsets {
		out[k] = v
	}
	return out
}

// Paused says of each service in the allow-list whether requests to it are
// paused, or were and none has succeeded since.
func (s *Service) Paused() map[string]bool {
	out := make(map[string]bool, len(s.opts.Allow))
	for _, e := range s.opts.Allow {
		out[e.service] = false
	}
	for _, service := range s.origins.paused(s.opts.Now()) {
		out[service] = true
	}
	return out
}

// TestOptions is what Test needs of the daemon's configuration.
type TestOptions struct {
	Store       *store.Store
	Keyring     *crypto.Keyring
	Allow       Allowlist
	SendTimeout time.Duration
}

// TestResult is what came of the test of one subscription.
type TestResult struct {
	ID      string
	Service string
	State   string
	// Outcome is "accepted", or why not: in the words of the log, which quote
	// nothing a push service said.
	Outcome  string
	Accepted bool
	Took     time.Duration
}

// Test sends every subscription of an account a notification that says it is a
// test, without the queue, the breaker or the budget, and changes nothing but
// the number of the last notification. It is for "muuctl push test".
func Test(ctx context.Context, o TestOptions, accountID int64) ([]TestResult, error) {
	if o.Store == nil || o.Keyring == nil || o.SendTimeout <= 0 {
		return nil, errors.New("push: a store, a keyring and a timeout are required")
	}
	s := &Service{
		opts: Options{Store: o.Store, Keyring: o.Keyring, Allow: o.Allow, SendTimeout: o.SendTimeout, Now: time.Now,
			Sessions: store.SessionDirectory{Store: o.Store}, Recorder: nopRecorder{}},
		log:     slog.New(slog.DiscardHandler),
		client:  newHTTPClient(o.Allow, o.SendTimeout, nil),
		keys:    map[int64]*vapidKey{},
		sunsets: map[string]time.Time{},
	}
	defer s.client.CloseIdleConnections()
	return s.test(ctx, accountID)
}

func (s *Service) test(ctx context.Context, accountID int64) ([]TestResult, error) {
	subs, err := s.opts.Store.PushSubscriptionsOfAccount(ctx, accountID)
	if err != nil {
		return nil, err
	}
	out := make([]TestResult, 0, len(subs))
	for _, p := range subs {
		r := TestResult{ID: encodeID(p.ID), Service: p.Service, State: p.State}
		start := time.Now()
		r.Outcome, r.Accepted = s.testOne(ctx, &p, accountID)
		r.Took = time.Since(start)
		out = append(out, r)
	}
	return out, nil
}

func (s *Service) testOne(ctx context.Context, p *store.PushSubscription, accountID int64) (outcome string, accepted bool) {
	if p.State != store.PushActive && p.State != store.PushSuspended {
		return "not sent: the subscription is " + p.State, false
	}
	// The rules about who may be told hold for a test as well.
	if ok, err := s.reaches(ctx, p.SessionID, accountID); err != nil {
		return "not sent: checking the session failed", false
	} else if !ok {
		return "not sent: the device is not signed in to this account any more", false
	}
	t, _, what, err := s.reach(ctx, p)
	if err != nil {
		return "not sent: " + what + " failed", false
	}
	seq, err := s.opts.Store.NextPushNumber(ctx, p.ID)
	if err != nil {
		return "not sent: taking a number failed", false
	}
	t.urgency = webpush.UrgencyHigh
	now := s.opts.Now().UTC()
	id := mail.EncodeEmailID(0) // of no mail: opening it finds nothing
	body := marshal(emailPush{Type: "EmailPush", AccountID: jmap.EncodeAccountID(accountID), State: "test", Seq: seq,
		Emails: []json.RawMessage{marshal(map[string]any{"id": id, "threadId": mail.EncodeThreadID(0),
			"mailboxIds": map[string]bool{}, "receivedAt": now.Format(time.RFC3339),
			"from": []any{map[string]string{"name": "Muu", "email": p.Address}}, "subject": "Test notification"})}})
	a := s.request(ctx, t, body, s.opts.SendTimeout+time.Minute)
	if a.accepted() {
		return "accepted", true
	}
	outcome = "refused: " + a.word()
	if code := knownCode(a.code); code != "" {
		outcome += " " + code
	}
	return outcome, false
}
