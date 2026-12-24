package metrics

import (
	"maps"
	"slices"
	"time"
)

// Push is what is measured of server push (docs/specs/L2-push.md §15). Its
// families are registered when push is on, so that an installation without it
// exports nothing new. Every label is one of a fixed set, or the name of a
// service in the operator's allow-list.
type Push struct {
	reg             *Registry
	candidateErrors *Counter
	sent            *Counter
	latency         *Histogram
	suppressed      *Counter
	dropped         *Counter
	verifications   *Counter
	destroyed       *Counter
}

// pushLatencyBuckets are seconds, from a mail in hand to one that waited out an
// outage.
var pushLatencyBuckets = []float64{0.25, 0.5, 1, 2, 5, 10, 30, 60, 300, 900, 3600, 6 * 3600}

// NewPush registers the counters. What an alert watches is there from the start,
// at zero, or its first increase would go unseen.
func (m *Metrics) NewPush(services []string) *Push {
	r := m.reg
	p := &Push{
		reg: r,
		candidateErrors: r.Counter("muu_push_candidate_errors_total",
			"New mail that was stored but could not be recorded for notification."),
		sent: r.Counter("muu_push_sent_total",
			"Requests that carried a notification, by class, push service and result."),
		latency: r.Histogram("muu_push_latency_seconds",
			"From a mail reaching the store to the push service taking its notification.", pushLatencyBuckets),
		suppressed: r.Counter("muu_push_suppressed_total",
			"Mails a subscription was not told about, by reason."),
		dropped: r.Counter("muu_push_dropped_total",
			"Notifications given up because the push service refuses them, by reason."),
		verifications: r.Counter("muu_push_verifications_total",
			"Endpoint verifications by result."),
		destroyed: r.Counter("muu_push_subscriptions_destroyed_total",
			"Subscriptions destroyed, by reason."),
	}
	p.candidateErrors.Add(nil, 0)
	for _, reason := range []string{"bad_request", "too_large"} {
		p.dropped.Add(Labels{"reason": reason}, 0)
	}
	for _, service := range services {
		for _, class := range []string{"visible", "silent"} {
			for _, result := range []string{"ok", "gone", "rejected", "auth", "rate_limited", "rate_limited_key", "error"} {
				p.sent.Add(Labels{"class": class, "service": service, "result": result}, 0)
			}
		}
	}
	return p
}

// CandidateError counts a mail nobody was told about for a fault of ours. This
// and the methods below are push.Recorder.
func (p *Push) CandidateError() { p.candidateErrors.Inc(nil) }

// Sent counts a request.
func (p *Push) Sent(class, service, result string) {
	p.sent.Inc(Labels{"class": class, "service": service, "result": result})
}

// Latency observes how long a mail took to be told.
func (p *Push) Latency(class string, d time.Duration) {
	p.latency.ObserveDuration(Labels{"class": class}, max(0, d))
}

// Suppressed counts a mail nobody was told about.
func (p *Push) Suppressed(reason string) { p.suppressed.Inc(Labels{"reason": reason}) }

// Dropped counts a notification given up.
func (p *Push) Dropped(reason string) { p.dropped.Inc(Labels{"reason": reason}) }

// Verified counts what came of an endpoint's verification.
func (p *Push) Verified(result string) { p.verifications.Inc(Labels{"result": result}) }

// Destroyed counts a subscription destroyed.
func (p *Push) Destroyed(reason string) { p.destroyed.Inc(Labels{"reason": reason}) }

// PushSources is where the gauges are read from when they are scraped. One that
// does not know (ok is false) leaves its family out: that is not zero.
type PushSources struct {
	// Subscriptions counts them, by the labels state and service.
	Subscriptions func() (samples []Sample, ok bool)
	// Queue is how much there is to tell and how long the oldest of it has
	// waited.
	Queue func() (pending int64, oldest time.Duration, ok bool)
	// Paused says of each service whether requests to it are paused.
	Paused func() map[string]bool
	// Sunsets are the announced retirement dates, by service.
	Sunsets func() map[string]time.Time
}

// Collect registers the gauges.
func (p *Push) Collect(from PushSources) {
	p.reg.Gauge("muu_push_subscriptions", "Push subscriptions by state and service.").SetCollector(func() []Sample {
		samples, _ := from.Subscriptions()
		return samples
	})
	p.reg.Gauge("muu_push_pending", "Notifications waiting to be sent.").SetCollector(func() []Sample {
		n, _, ok := from.Queue()
		if !ok {
			return nil
		}
		return []Sample{{Value: float64(n)}}
	})
	p.reg.Gauge("muu_push_oldest_pending_seconds",
		"How long the oldest of them has waited, leaving out what waits for one phone's own trouble.").SetCollector(func() []Sample {
		_, oldest, ok := from.Queue()
		if !ok {
			return nil
		}
		return []Sample{{Value: oldest.Seconds()}}
	})
	p.reg.Gauge("muu_push_origin_breaker_open",
		"1 while requests to a push service are paused because it fails, until it takes one again.").SetCollector(func() []Sample {
		paused := from.Paused()
		var samples []Sample
		for _, service := range slices.Sorted(maps.Keys(paused)) {
			s := Sample{Labels: Labels{"service": service}}
			if paused[service] {
				s.Value = 1
			}
			samples = append(samples, s)
		}
		return samples
	})
	p.reg.Gauge("muu_push_relay_sunset_timestamp_seconds",
		"The date a push service has announced for its retirement. Absent without one.").SetCollector(func() []Sample {
		dates := from.Sunsets()
		var samples []Sample
		for _, service := range slices.Sorted(maps.Keys(dates)) {
			samples = append(samples, Sample{Labels: Labels{"service": service}, Value: float64(dates[service].Unix())})
		}
		return samples
	})
}
