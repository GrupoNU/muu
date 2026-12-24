package relay

import (
	"context"
	"log/slog"
	"sync"
	"time"
)

const (
	// credentialPause keeps a relay whose credentials are refused from hammering
	// the platform with every notification it is given.
	credentialPause = time.Minute

	// refusalsBeforePause is how many different servers must be refused, with
	// nothing accepted in between, before the whole platform is paused.
	//
	// Pausing stops everybody's notifications, and what a platform answers to
	// ONE message can depend on what that message says. So one answer is never
	// enough, and neither are many answers to the same server.
	refusalsBeforePause = 3
)

// rotation remembers which of several credentials a platform accepts, and holds
// the platform off for a while when it accepts none.
type rotation struct {
	mu          sync.Mutex
	active      int
	pausedUntil time.Time
	refused     map[string]bool // servers refused since the last thing accepted
}

func (r *rotation) state(now time.Time) (active int, wait time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.active, max(0, r.pausedUntil.Sub(now))
}

// accepted records that the platform took the credential at index. An answer
// about the device or the message counts: it was authenticated first.
func (r *rotation) accepted(index int) (switched bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	switched = r.active != index
	r.active = index
	clear(r.refused)
	return switched
}

// refusedFor records that no credential was accepted for a message of sender,
// and reports whether that is enough to pause the platform. proven means that the
// relay could not even get or renew its own token, which no message can cause.
func (r *rotation) refusedFor(sender string, now time.Time, proven bool) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.refused == nil {
		r.refused = make(map[string]bool)
	}
	r.refused[sender] = true
	if !proven && len(r.refused) < refusalsBeforePause {
		return false
	}
	clear(r.refused)
	r.pausedUntil = now.Add(credentialPause)
	return true
}

// quietLog writes each distinct problem at most once a minute. The counters have
// the totals; a log line per notification would be a way to fill a disk.
type quietLog struct {
	logger *slog.Logger
	now    func() time.Time
	recent *quotas

	mu      sync.Mutex
	reports allowance
}

func newQuietLog(logger *slog.Logger, now func() time.Time) *quietLog {
	return &quietLog{logger: logger, now: now, recent: newQuotas(1, time.Minute)}
}

// say logs msg unless the same key was logged in the last minute. key and attrs
// are the caller's own words, never a request's.
func (q *quietLog) say(level slog.Level, key, msg string, attrs ...slog.Attr) {
	if ok, _ := q.recent.take(key, q.now()); ok {
		q.logger.LogAttrs(context.Background(), level, msg, attrs...)
	}
}

// report writes a line that says something different each time, such as whose
// quota ran out, up to ten in a burst and then one every six seconds.
func (q *quietLog) report(msg string, attrs ...slog.Attr) {
	q.mu.Lock()
	ok, _ := q.reports.take(10, 6*time.Second, q.now())
	q.mu.Unlock()
	if ok {
		q.logger.LogAttrs(context.Background(), slog.LevelWarn, msg, attrs...)
	}
}
