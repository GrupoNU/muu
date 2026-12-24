package push

import (
	"sync"
	"time"
)

// The breaker of each push service (L2-push §8.3). When a service fails, every
// subscription behind it would otherwise spend a timeout of its own on finding
// out. It lives in memory: a restart finds out again, once.

const (
	// breakerThreshold failures in a row, by whichever subscriptions, stop the
	// requests to an origin.
	breakerThreshold = 5
	breakerPause     = 30 * time.Second
	breakerMaxPause  = 5 * time.Minute
	// crowded is when to come back if the origin has as many requests on their
	// way as it may.
	crowded = time.Second
)

// verdict is what an answer says about the origin. Most say nothing: they are
// about one subscription or one notification.
type verdict int

const (
	aboutOthers verdict = iota
	originWorks
	originFails
	// originFull is our own quota there: relay.rate_limited_key.
	originFull
)

type origin struct {
	failures int
	pause    time.Duration
	until    time.Time
	// limit is how many requests may be on their way. It falls to one when the
	// breaker opens and grows by one with each success.
	limit  int
	flying int
}

type origins struct {
	max int

	mu   sync.Mutex
	list map[string]*origin
}

func newOrigins(workers int) *origins {
	return &origins{max: workers, list: make(map[string]*origin)}
}

func (o *origins) get(host string) *origin {
	e := o.list[host]
	if e == nil {
		e = &origin{limit: o.max}
		o.list[host] = e
	}
	return e
}

// admit lets one request to host go, and then done must follow; or says when to
// ask again.
func (o *origins) admit(host string, now time.Time) (ok bool, again time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	e := o.get(host)
	switch {
	case now.Before(e.until):
		return false, e.until
	case e.flying >= e.limit:
		return false, now.Add(crowded)
	}
	e.flying++
	return true, time.Time{}
}

// done records what became of an admitted request. wait is how long the service
// asked for, with originFull. It reports whether the breaker opened now.
func (o *origins) done(host string, v verdict, wait time.Duration, now time.Time) (opened bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	e := o.get(host)
	e.flying--
	switch v {
	case originWorks:
		e.failures, e.pause = 0, 0
		e.limit = min(e.limit+1, o.max)
	case originFails:
		e.failures++
		// The requests that were on their way when it opened fail too, and say
		// nothing new.
		if e.failures >= breakerThreshold && !now.Before(e.until) {
			e.pause = min(max(2*e.pause, breakerPause), breakerMaxPause)
			e.until, e.limit, opened = now.Add(e.pause), 1, true
		}
	case originFull:
		if until := now.Add(wait); until.After(e.until) {
			e.until = until
		}
		e.limit = max(1, e.limit/2)
	case aboutOthers:
	}
	return opened
}

// sweep forgets the origins there is nothing to remember about.
func (o *origins) sweep(now time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for host, e := range o.list {
		if e.flying == 0 && e.failures == 0 && e.limit == o.max && !now.Before(e.until) {
			delete(o.list, host)
		}
	}
}
