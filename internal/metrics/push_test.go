package metrics

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

func TestPushMetrics(t *testing.T) {
	t.Parallel()
	m := New()
	p := m.NewPush([]string{"relay"})
	p.CandidateError()
	p.Sent("visible", "relay", "ok")
	p.Latency("visible", -time.Second) // two clocks that disagree
	p.Suppressed("read")
	p.Dropped("too_large")
	p.Verified("ok")
	p.Destroyed("gone")
	known := true
	p.Collect(PushSources{
		Subscriptions: func() ([]Sample, bool) {
			return []Sample{{Labels: Labels{"state": "active", "service": "relay"}, Value: 3}}, true
		},
		Queue:   func() (int64, time.Duration, bool) { return 2, time.Minute, known },
		Paused:  func() map[string]bool { return map[string]bool{"relay": true, "other": false} },
		Sunsets: func() map[string]time.Time { return map[string]time.Time{"relay": time.Unix(1_900_000_000, 0)} },
	})
	exposition := func() string {
		var b bytes.Buffer
		if err := m.Registry().Write(&b); err != nil {
			t.Fatal(err)
		}
		return b.String()
	}
	got := exposition()
	for _, want := range []string{
		"muu_push_candidate_errors_total 1",
		`muu_push_sent_total{class="visible",result="ok",service="relay"} 1`,
		`muu_push_sent_total{class="silent",result="auth",service="relay"} 0`,
		`muu_push_latency_seconds_sum{class="visible"} 0`,
		`muu_push_suppressed_total{reason="read"} 1`,
		`muu_push_dropped_total{reason="bad_request"} 0`,
		`muu_push_dropped_total{reason="too_large"} 1`,
		`muu_push_verifications_total{result="ok"} 1`,
		`muu_push_subscriptions_destroyed_total{reason="gone"} 1`,
		`muu_push_subscriptions{service="relay",state="active"} 3`,
		"muu_push_pending 2",
		"muu_push_oldest_pending_seconds 60",
		`muu_push_origin_breaker_open{service="other"} 0`,
		`muu_push_origin_breaker_open{service="relay"} 1`,
		`muu_push_relay_sunset_timestamp_seconds{service="relay"} 1.9e+09`,
	} {
		if !strings.Contains(got, want+"\n") {
			t.Errorf("%q is not in the exposition", want)
		}
	}
	// A database that does not answer is not an empty queue.
	known = false
	if strings.Contains(exposition(), "muu_push_pending 0") {
		t.Error("an unknown queue is exported as empty")
	}
}
