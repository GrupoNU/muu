package config

import (
	"strings"
	"testing"
	"time"
)

func TestOAuthDefaults(t *testing.T) {
	t.Setenv("MUU_DATABASE_URL", "postgres://u:p@h/db")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	o := cfg.JMAP.OAuth
	if o.Enabled || !o.Discovery || o.LimitUnverified || o.AllowHTTP || o.AllowLoopback || len(o.Hosts) != 0 ||
		o.DevicesPerAccount != 20 || o.AccessTTL != time.Hour || o.FailureFloor != 4*time.Second {
		t.Errorf("%+v", o)
	}
}

func TestOAuthConfiguration(t *testing.T) {
	t.Setenv("MUU_DATABASE_URL", "postgres://u:p@h/db")
	t.Setenv("MUU_OAUTH", "1")
	t.Setenv("MUU_OAUTH_HOSTS", "mail.example.test, webmail.example.test ,")
	t.Setenv("MUU_OAUTH_UNVERIFIED_SIGNIN", "limited")
	t.Setenv("MUU_DEVICE_SESSIONS_PER_ACCOUNT", "3")
	t.Setenv("MUU_OAUTH_ACCESS_TTL", "10m")
	t.Setenv("MUU_SIGNIN_FAILURE_FLOOR", "5s")
	t.Setenv("MUU_DISCOVERY", "0")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	o := cfg.JMAP.OAuth
	if !o.Enabled || o.Discovery || !o.LimitUnverified || o.DevicesPerAccount != 3 || o.AccessTTL != 10*time.Minute || o.FailureFloor != 5*time.Second ||
		strings.Join(o.Hosts, "|") != "mail.example.test|webmail.example.test" {
		t.Errorf("%+v", o)
	}
}

// A value out of range stops the start and names its variable (spec §9).
func TestOAuthRefusesBadValues(t *testing.T) {
	for name, value := range map[string]string{
		"MUU_OAUTH":                       "maybe",
		"MUU_OAUTH_ALLOW_HTTP":            "maybe",
		"MUU_OAUTH_LOOPBACK":              "maybe",
		"MUU_DISCOVERY":                   "maybe",
		"MUU_OAUTH_UNVERIFIED_SIGNIN":     "full",
		"MUU_DEVICE_SESSIONS_PER_ACCOUNT": "0",
		"MUU_OAUTH_ACCESS_TTL":            "9m",
		"MUU_SIGNIN_FAILURE_FLOOR":        "100ms",
	} {
		t.Run(name, func(t *testing.T) {
			t.Setenv("MUU_DATABASE_URL", "postgres://u:p@h/db")
			t.Setenv(name, value)
			if _, err := Load(); err == nil || !strings.Contains(err.Error(), name) {
				t.Errorf("%s=%s: %v", name, value, err)
			}
		})
	}
}
