package relay

import (
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/GrupoNU/muu/internal/metrics"
)

// events is the only way anything that happened leaves the relay: as a number.
//
// Each event raises a counter for Prometheus (L2-push §15) and one for a summary
// that is logged once a minute, for whoever runs a relay without Prometheus. A
// line per request would say when each notification passed, which the relay
// promises not to record even with everything else left out.
//
// No label comes from a request. Every value is a constant of this package, a
// platform it knows or a reason on a platform's documented list.
type events struct {
	registry *metrics.Registry

	requests      *metrics.Counter
	pushes        *metrics.Counter
	latency       *metrics.Histogram
	limited       *metrics.Counter
	registrations *metrics.Counter
	unknownKey    *metrics.Counter

	mu     sync.Mutex
	counts map[string]int
}

func newEvents() *events {
	r := metrics.NewRegistry()
	return &events{
		registry: r,
		requests: r.Counter("relay_requests_total",
			"Push requests answered, by result: accepted, or the problem code without its prefix."),
		pushes: r.Counter("relay_provider_requests_total",
			"Notifications handed to a platform, by platform, result and the platform's own reason."),
		latency: r.Histogram("relay_provider_latency_seconds",
			"Time a platform took to answer, by platform.", nil),
		limited: r.Counter("relay_rate_limited_total",
			"Requests refused by a quota of the relay, by quota."),
		registrations: r.Counter("relay_registrations_total",
			"Registration requests, by platform and result."),
		unknownKey: r.Counter("relay_unknown_seal_key_total",
			"Requests naming a seal key or a format this relay does not have. Anybody can cause these."),
	}
}

func (e *events) count(name string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if e.counts == nil {
		e.counts = make(map[string]int)
	}
	e.counts[name]++
}

// answered records the final answer to a push request. code is "" if it was
// accepted.
func (e *events) answered(code string) {
	result := "accepted"
	if code != "" {
		result = strings.TrimPrefix(code, "relay.")
	}
	e.requests.Inc(metrics.Labels{"result": result})
	e.count("push." + result)
}

// pushed records what a platform made of a notification.
func (e *events) pushed(p Platform, class Class, result Result, took time.Duration) {
	e.pushes.Inc(metrics.Labels{"provider": string(p), "result": result.Outcome.String(), "reason": result.Reason})
	e.latency.ObserveDuration(metrics.Labels{"provider": string(p)}, took)
	name := string(p) + "." + class.String() + "." + result.Outcome.String()
	if result.Reason != "" {
		name += "." + result.Reason
	}
	e.count(name)
}

func (e *events) rateLimited(scope string) {
	e.limited.Inc(metrics.Labels{"scope": scope})
	e.count("limited." + scope)
}

// registered records a registration. A platform this relay does not know is
// whatever the client wrote, so it is recorded as "unknown".
func (e *events) registered(p Platform, result string) {
	platform := "unknown"
	if _, known := platformCodes[p]; known {
		platform = string(p)
	}
	e.registrations.Inc(metrics.Labels{"platform": platform, "result": result})
	e.count("register." + platform + "." + result)
}

// flush logs the counts since the last flush, if there are any.
func (e *events) flush(logger *slog.Logger) {
	e.mu.Lock()
	counts := e.counts
	e.counts = nil
	e.mu.Unlock()
	if len(counts) == 0 {
		return
	}
	attrs := make([]slog.Attr, 0, len(counts))
	for name, n := range counts {
		attrs = append(attrs, slog.Int(name, n))
	}
	slices.SortFunc(attrs, func(a, b slog.Attr) int { return strings.Compare(a.Key, b.Key) })
	logger.Info("activity since the last report", slog.Any("counts", slog.GroupValue(attrs...)))
}
