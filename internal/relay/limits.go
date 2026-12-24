package relay

import (
	"sync"
	"time"
)

// Limits are the relay's quotas (L2-push §10.6). They live in memory: the first
// version is a single instance, where that is exact.
type Limits struct {
	VisiblePerEndpointBurst   int `json:"visiblePerEndpointBurst"`
	VisiblePerEndpointPerHour int `json:"visiblePerEndpointPerHour"`
	// A server may show VisiblePerServerPerHour on a device. All of them together
	// share VisiblePerDevicePerHour, and a server is never pushed under its equal
	// part of it by the others: see fairLimiter.
	VisiblePerServerPerHour int `json:"visiblePerServerPerHour"`
	VisiblePerDevicePerHour int `json:"visiblePerDevicePerHour"`
	// Silent notifications belong to the device, and its accounts share them.
	// Apple: "don't try to send more than two or three per hour", so three is
	// the ceiling whatever the number of accounts. FCM refills its collapsible
	// ones every three minutes, twenty an hour.
	SilentPerAPNsDevicePerHour int `json:"silentPerApnsDevicePerHour"`
	SilentPerFCMDevicePerHour  int `json:"silentPerFcmDevicePerHour"`
	RequestsPerKeyPerSecond    int `json:"requestsPerKeyPerSecond"`
	RequestsPerKeyBurst        int `json:"requestsPerKeyBurst"`

	RegistrationsPerAddressPerHour int `json:"registrationsPerAddressPerHour"`
	RegistrationsPerNetworkPerHour int `json:"registrationsPerNetworkPerHour"` // an IPv6 /48
	RegistrationsPerServerPerHour  int `json:"registrationsPerServerPerHour"`  // for one device
	RegistrationsPerDevicePerHour  int `json:"registrationsPerDevicePerHour"`

	// InvalidTokensPerAddressPerHour protects the relay's connection to Apple,
	// which is dropped after too many BadDeviceToken answers. Going over it
	// pauses the address, never the key: see §10.6 for why.
	InvalidTokensPerAddressPerHour int `json:"-"`
	// InvalidTokensPerMinute is for each platform, whoever sends them. Going over
	// it makes the relay cautious for a while: see invalidToken. It is well over
	// what one address can send, so that one address cannot cause it. Apple does
	// not publish how many it tolerates; the figure is ours.
	InvalidTokensPerMinute int `json:"-"`

	// Concurrent bounds the deliveries in flight to each platform; beyond it the
	// answer is 503. It is not shared, so that a platform that hangs takes only
	// its own places.
	Concurrent int `json:"-"`
}

// DefaultLimits are the published values.
func DefaultLimits() Limits {
	return Limits{
		VisiblePerEndpointBurst:        20,
		VisiblePerEndpointPerHour:      60,
		VisiblePerServerPerHour:        120,
		VisiblePerDevicePerHour:        240,
		SilentPerAPNsDevicePerHour:     3,
		SilentPerFCMDevicePerHour:      12,
		RequestsPerKeyPerSecond:        5,
		RequestsPerKeyBurst:            300,
		RegistrationsPerAddressPerHour: 10,
		RegistrationsPerNetworkPerHour: 100,
		RegistrationsPerServerPerHour:  6,
		RegistrationsPerDevicePerHour:  24,
		InvalidTokensPerAddressPerHour: 100,
		InvalidTokensPerMinute:         300,
		Concurrent:                     128,
	}
}

const (
	// invalidTokenPause is how long an address over that limit is held off.
	invalidTokenPause = 10 * time.Minute
	// deadTokenMemory is how long the relay answers for the platform about a
	// token it has called invalid. Junk is then asked about once, not every time.
	deadTokenMemory = time.Hour
	// caution is how long the relay stays wary after a flood of invalid tokens,
	// and youngEndpoint is what it is wary of: endpoints made since yesterday,
	// which is what a flood is made of.
	caution       = 10 * time.Minute
	youngEndpoint = 24 * time.Hour
	// maxTracked bounds each limiter's memory. A full limiter refuses new keys
	// rather than forgetting old ones, which would be a way around it. All of
	// them full is TestLimitersFitInTheContainer.
	maxTracked = 1 << 16
	// saturatedRetry is what a full limiter answers.
	saturatedRetry = time.Minute
)

// bucketLimiter allows a burst and then a steady rate, per key.
type bucketLimiter struct {
	burst float64
	every time.Duration // one token

	mu      sync.Mutex
	buckets map[string]bucket
	swept   time.Time
}

type bucket struct {
	tokens float64
	at     time.Time
}

func newBucketLimiter(burst int, every time.Duration) *bucketLimiter {
	return &bucketLimiter{burst: float64(burst), every: every, buckets: make(map[string]bucket)}
}

func (l *bucketLimiter) level(b bucket, now time.Time) float64 {
	return min(l.burst, b.tokens+float64(now.Sub(b.at))/float64(l.every))
}

// take spends one token of key, or says how long until there is one.
func (l *bucketLimiter) take(key string, now time.Time) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	b, ok := l.buckets[key]
	if !ok {
		if len(l.buckets) >= maxTracked && !l.sweepLocked(now) {
			return false, saturatedRetry
		}
		b = bucket{tokens: l.burst, at: now}
	}
	tokens := l.level(b, now)
	if tokens < 1 {
		return false, time.Duration((1 - tokens) * float64(l.every))
	}
	l.buckets[key] = bucket{tokens: tokens - 1, at: now}
	return true, 0
}

func (l *bucketLimiter) sweep(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweepLocked(now)
}

// sweepLocked forgets full buckets, which are the same as none, and reports
// whether there is room. It runs at most once a second, so a limiter under
// attack does not spend its time here.
func (l *bucketLimiter) sweepLocked(now time.Time) bool {
	if now.Sub(l.swept) >= time.Second {
		l.swept = now
		for key, b := range l.buckets {
			if l.level(b, now) >= l.burst {
				delete(l.buckets, key)
			}
		}
	}
	return len(l.buckets) < maxTracked
}

// windowLimiter allows at most n events in ANY period, per key. It remembers
// each one, so there is no window boundary to straddle.
type windowLimiter struct {
	n      int
	period time.Duration

	mu     sync.Mutex
	events map[string][]time.Time
	swept  time.Time
}

func newWindowLimiter(n int, period time.Duration) *windowLimiter {
	return &windowLimiter{n: n, period: period, events: make(map[string][]time.Time)}
}

// take records one event of key, or says how long until it may happen. A
// refused event is not recorded.
func (l *windowLimiter) take(key string, now time.Time) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	events, ok := l.events[key]
	if !ok && len(l.events) >= maxTracked && !l.sweepLocked(now) {
		return false, saturatedRetry
	}
	for len(events) > 0 && now.Sub(events[0]) >= l.period {
		events = events[1:]
	}
	if len(events) >= l.n {
		l.events[key] = events
		return false, events[0].Add(l.period).Sub(now)
	}
	l.events[key] = append(events, now)
	return true, 0
}

func (l *windowLimiter) sweep(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweepLocked(now)
}

func (l *windowLimiter) sweepLocked(now time.Time) bool {
	if now.Sub(l.swept) >= time.Second {
		l.swept = now
		for key, events := range l.events {
			if now.Sub(events[len(events)-1]) >= l.period {
				delete(l.events, key)
			}
		}
	}
	return len(l.events) < maxTracked
}

// pauses holds keys off until a moment.
type pauses struct {
	mu    sync.Mutex
	until map[string]time.Time
}

func newPauses() *pauses { return &pauses{until: make(map[string]time.Time)} }

// set holds key off. When there is no room it does nothing: these are
// protections on top of the quotas, which refuse.
func (p *pauses) set(key string, until time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if _, ok := p.until[key]; ok || len(p.until) < maxTracked {
		p.until[key] = until
	}
}

func (p *pauses) remaining(key string, now time.Time) time.Duration {
	p.mu.Lock()
	defer p.mu.Unlock()
	return max(0, p.until[key].Sub(now))
}

func (p *pauses) sweep(now time.Time) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for key, until := range p.until {
		if !until.After(now) {
			delete(p.until, key)
		}
	}
}
