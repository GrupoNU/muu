package config

import (
	"fmt"
	"time"
)

// PushConfig is server push (docs/specs/L2-push.md §14). The variables of the
// parts that do not exist yet arrive with them.
type PushConfig struct {
	// Enabled turns everything on (MUU_PUSH_ENABLED): the capabilities, the
	// methods and the deliveries. Off for now, because nothing can use it: phones
	// cannot sign in yet, and no release names the publisher's relay. When both
	// are there the default is to be on (decision D-P1).
	Enabled bool
	// Allow is the list of push services that may be connected to
	// (MUU_PUSH_ALLOW), as written; internal/push parses it.
	Allow string
	// Content is what a notification may say (MUU_PUSH_CONTENT): "summary", the
	// sender and the subject, or "none".
	Content string
	// AlertTTL is how long a push service may hold a notification for a phone
	// that is off (MUU_PUSH_ALERT_TTL).
	AlertTTL time.Duration
	// SilentTTL is the same for a counter (MUU_PUSH_SILENT_TTL).
	SilentTTL time.Duration
	// SilentInterval is how long a change waits before its counter is sent
	// (MUU_PUSH_SILENT_MIN_INTERVAL).
	SilentInterval time.Duration
	// CatchUpMaxAge is the age past which a mail is not notified, after an
	// outage or an import (MUU_PUSH_CATCHUP_MAX_AGE).
	CatchUpMaxAge time.Duration
	// FreshWindow is the age past which mails are joined in one notification
	// (MUU_PUSH_FRESH_WINDOW).
	FreshWindow time.Duration
	// BulkThreshold is how many mails arriving together in a folder are joined in
	// one notification (MUU_PUSH_BULK_THRESHOLD).
	BulkThreshold int
	// SendTimeout bounds one request (MUU_PUSH_SEND_TIMEOUT).
	SendTimeout time.Duration
	// DeadAfter is how long a subscription may fail without a pause before it is
	// destroyed (MUU_PUSH_DEAD_AFTER).
	DeadAfter time.Duration
	// Workers is how many requests may be on their way at once
	// (MUU_PUSH_WORKERS).
	Workers int
}

// The content policies, which internal/push restates; a test pins them.
const (
	PushContentSummary = "summary"
	PushContentNone    = "none"
)

// LoadPush reads the MUU_PUSH_* variables, for muud and for "muuctl push test".
func LoadPush() (PushConfig, error) {
	p := PushConfig{
		Allow:   envOr("MUU_PUSH_ALLOW", "@relay"),
		Content: envOr("MUU_PUSH_CONTENT", PushContentSummary),
	}
	var err error
	if p.Enabled, err = ParseBool("MUU_PUSH_ENABLED", false); err != nil {
		return PushConfig{}, err
	}
	if p.Content != PushContentSummary && p.Content != PushContentNone {
		return PushConfig{}, fmt.Errorf("MUU_PUSH_CONTENT: want summary or none, got %q", p.Content)
	}
	for _, f := range []struct {
		key           string
		dst           *time.Duration
		def, min, max time.Duration
	}{
		// FCM holds a message for four weeks at most.
		{"MUU_PUSH_ALERT_TTL", &p.AlertTTL, 48 * time.Hour, time.Minute, 28 * 24 * time.Hour},
		{"MUU_PUSH_SILENT_TTL", &p.SilentTTL, 24 * time.Hour, time.Minute, 28 * 24 * time.Hour},
		{"MUU_PUSH_SILENT_MIN_INTERVAL", &p.SilentInterval, 5 * time.Minute, time.Minute, 24 * time.Hour},
		{"MUU_PUSH_CATCHUP_MAX_AGE", &p.CatchUpMaxAge, 24 * time.Hour, time.Minute, 7 * 24 * time.Hour},
		{"MUU_PUSH_FRESH_WINDOW", &p.FreshWindow, 10 * time.Minute, time.Minute, 24 * time.Hour},
		{"MUU_PUSH_SEND_TIMEOUT", &p.SendTimeout, 10 * time.Second, time.Second, time.Minute},
		{"MUU_PUSH_DEAD_AFTER", &p.DeadAfter, 30 * 24 * time.Hour, 24 * time.Hour, 365 * 24 * time.Hour},
	} {
		v, err := envDuration(f.key)
		if err != nil {
			return PushConfig{}, err
		}
		if v == 0 {
			v = f.def
		}
		if v < f.min || v > f.max {
			return PushConfig{}, fmt.Errorf("%s: %s is not between %s and %s", f.key, v, f.min, f.max)
		}
		*f.dst = v
	}
	if p.BulkThreshold, err = envPositiveInt("MUU_PUSH_BULK_THRESHOLD"); err != nil {
		return PushConfig{}, err
	}
	if p.BulkThreshold == 0 {
		p.BulkThreshold = 20
	}
	if p.Workers, err = envPositiveInt("MUU_PUSH_WORKERS"); err != nil {
		return PushConfig{}, err
	}
	if p.Workers == 0 {
		p.Workers = 8
	}
	if p.Workers > 64 {
		return PushConfig{}, fmt.Errorf("MUU_PUSH_WORKERS: %d is more than 64", p.Workers)
	}
	return p, nil
}

// String renders the settings for logging, and nothing while push is off.
func (p PushConfig) String() string {
	if !p.Enabled {
		return ""
	}
	return fmt.Sprintf(" push_enabled=true push_allow=%s push_content=%s push_alert_ttl=%s push_silent_ttl=%s push_silent_min_interval=%s push_catchup_max_age=%s push_fresh_window=%s push_bulk_threshold=%d push_send_timeout=%s push_dead_after=%s push_workers=%d",
		p.Allow, p.Content, p.AlertTTL, p.SilentTTL, p.SilentInterval, p.CatchUpMaxAge, p.FreshWindow, p.BulkThreshold, p.SendTimeout, p.DeadAfter, p.Workers)
}
