package config

import (
	"testing"
	"time"
)

func TestLoadPush(t *testing.T) {
	names := []string{"MUU_PUSH_ENABLED", "MUU_PUSH_ALLOW", "MUU_PUSH_CONTENT", "MUU_PUSH_ALERT_TTL",
		"MUU_PUSH_SILENT_TTL", "MUU_PUSH_SILENT_MIN_INTERVAL", "MUU_PUSH_CATCHUP_MAX_AGE", "MUU_PUSH_FRESH_WINDOW", "MUU_PUSH_BULK_THRESHOLD", "MUU_PUSH_SEND_TIMEOUT", "MUU_PUSH_DEAD_AFTER", "MUU_PUSH_WORKERS"}
	for _, name := range names {
		t.Setenv(name, "")
	}
	got, err := LoadPush()
	want := PushConfig{Allow: "@relay", Content: "summary", AlertTTL: 48 * time.Hour, CatchUpMaxAge: 24 * time.Hour,
		SilentTTL: 24 * time.Hour, SilentInterval: 5 * time.Minute,
		FreshWindow: 10 * time.Minute, BulkThreshold: 20, SendTimeout: 10 * time.Second,
		DeadAfter: 720 * time.Hour, Workers: 8}
	if err != nil || got != want {
		t.Errorf("defaults = %+v, %v; want %+v", got, err, want)
	}
	if got.String() != "" {
		t.Errorf("push off is mentioned: %q", got.String())
	}
	for name, bad := range map[string][]string{
		"MUU_PUSH_ENABLED":             {"maybe"},
		"MUU_PUSH_CONTENT":             {"all", "Summary"},
		"MUU_PUSH_ALERT_TTL":           {"1s", "9999h", "x"},
		"MUU_PUSH_SILENT_TTL":          {"1s"},
		"MUU_PUSH_SILENT_MIN_INTERVAL": {"1s"},
		"MUU_PUSH_CATCHUP_MAX_AGE":     {"1s", "9999h"},
		"MUU_PUSH_FRESH_WINDOW":        {"1s", "48h"},
		"MUU_PUSH_BULK_THRESHOLD":      {"-1", "x"},
		"MUU_PUSH_SEND_TIMEOUT":        {"1ms", "1h"},
		"MUU_PUSH_DEAD_AFTER":          {"1h"},
		"MUU_PUSH_WORKERS":             {"-1", "65"},
	} {
		for _, v := range bad {
			t.Setenv(name, v)
			if _, err := LoadPush(); err == nil {
				t.Errorf("%s=%s was accepted", name, v)
			}
		}
		t.Setenv(name, "")
	}
}
