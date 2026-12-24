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
	// breakerRefused is how many different subscriptions may be refused before it
	// does the same.
	breakerRefused  = 3
	breakerPause    = 30 * time.Second
	breakerMaxPause = 5 * time.Minute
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
	// originRefuses finds fault with a notification. Several subscriptions in a
	// row that hear that, and nobody anything else, make it the origin's fault:
	// every body is of the same size and nobody but the phone can read it, so
	// there is nothing in them to refuse.
	originRefuses
	// originFull is our own quota there: relay.rate_limited_key.
	originFull
)

type origin struct {
	service  string // whose it is in the allow-list
	failures int
	refused  map[int64]bool // the subscriptions refused since the last success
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

// serves notes whose origin it is.
func (o *origins) serves(host, service string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.get(host).service = service
}

// paused lists the services with an origin that is paused, or was and has taken
// nothing since: between two pauses one request at a time finds out.
func (o *origins) paused(now time.Time) (services []string) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for _, e := range o.list {
		if now.Before(e.until) || e.pause > 0 {
			services = append(services, e.service)
		}
	}
	return services
}

// admit lets one request to host go, and then done must follow; or says when to
// ask again.
func (o *origins) admit(host string, now time.Time) (ok bool, again time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	e := o.get(host)
	if e.until.After(now.Add(maxRetryAfter)) {
		e.until = now // set by a clock that was ahead: nobody waits that long
	}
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
// asked for, with originFull. It reports whether the breaker opened now, and
// whether the refusal is one of several.
func (o *origins) done(host string, subscriptionID int64, v verdict, wait time.Duration, now time.Time) (opened, everyone bool) {
	o.mu.Lock()
	defer o.mu.Unlock()
	e := o.get(host)
	e.flying--
	switch v {
	case originWorks:
		e.failures, e.pause, e.refused = 0, 0, nil
		e.limit = min(e.limit+1, o.max)
	case originFails:
		e.failures++
		// The requests that were on their way when it opened fail too, and say
		// nothing new.
		opened = e.failures >= breakerThreshold && e.open(now)
	case originRefuses:
		if e.refused == nil {
			e.refused = make(map[int64]bool)
		}
		if len(e.refused) < breakerRefused {
			e.refused[subscriptionID] = true
		}
		if everyone = len(e.refused) >= breakerRefused; everyone {
			opened = e.open(now)
		}
	case originFull:
		if until := now.Add(wait); until.After(e.until) {
			e.until = until
		}
		e.limit = max(1, e.limit/2)
	case aboutOthers:
	}
	return opened, everyone
}

func (e *origin) open(now time.Time) bool {
	if now.Before(e.until) {
		return false
	}
	e.pause = min(max(2*e.pause, breakerPause), breakerMaxPause)
	e.until, e.limit = now.Add(e.pause), 1
	return true
}

// sweep forgets the origins there is nothing to remember about.
func (o *origins) sweep(now time.Time) {
	o.mu.Lock()
	defer o.mu.Unlock()
	for host, e := range o.list {
		if e.flying == 0 && e.failures == 0 && len(e.refused) == 0 && e.limit == o.max && !now.Before(e.until) {
			delete(o.list, host)
		}
	}
}
