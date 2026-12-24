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

func TestDeviceSessionConfiguration(t *testing.T) {
	t.Setenv("MUU_DATABASE_URL", "postgres://u:p@h/db")
	load := func() OAuthConfig {
		t.Helper()
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		return cfg.JMAP.OAuth
	}
	if o := load(); o.DeviceIdle != 2160*time.Hour || o.DeviceMax != 0 || o.Tombstone != 720*time.Hour ||
		o.AppPasswordGrace != 6*time.Hour || o.KeepOnPasswordChange || o.RecordIP || !o.NewDeviceNotice || !o.Pairing {
		t.Errorf("%+v", o)
	}
	for name, value := range map[string]string{
		"MUU_DEVICE_SESSION_IDLE": "720h", "MUU_DEVICE_SESSION_MAX": "4320h", "MUU_SESSION_TOMBSTONE": "240h",
		"MUU_APP_PASSWORD_CHECK_GRACE": "2h", "MUU_SESSIONS_REVOKE_ON_PASSWORD_CHANGE": "0", "MUU_SESSIONS_RECORD_IP": "1",
		"MUU_NEW_DEVICE_NOTICE": "0", "MUU_PAIRING": "0",
	} {
		t.Setenv(name, value)
	}
	if o := load(); o.DeviceIdle != 720*time.Hour || o.DeviceMax != 4320*time.Hour || o.Tombstone != 240*time.Hour ||
		o.AppPasswordGrace != 2*time.Hour || !o.KeepOnPasswordChange || !o.RecordIP || o.NewDeviceNotice || o.Pairing {
		t.Errorf("%+v", o)
	}
	t.Setenv("MUU_DEVICE_SESSION_MAX", "0")
	if o := load(); o.DeviceMax != 0 {
		t.Errorf("0 is no limit: %s", o.DeviceMax)
	}
}

// A value out of range stops the start and names its variable (spec §9).
func TestOAuthRefusesBadValues(t *testing.T) {
	for name, value := range map[string]string{
		"MUU_OAUTH":                              "maybe",
		"MUU_OAUTH_ALLOW_HTTP":                   "maybe",
		"MUU_OAUTH_LOOPBACK":                     "maybe",
		"MUU_DISCOVERY":                          "maybe",
		"MUU_OAUTH_UNVERIFIED_SIGNIN":            "full",
		"MUU_DEVICE_SESSIONS_PER_ACCOUNT":        "0",
		"MUU_OAUTH_ACCESS_TTL":                   "9m",
		"MUU_DEVICE_SESSION_IDLE":                "719h",
		"MUU_DEVICE_SESSION_MAX":                 "1h",
		"MUU_SESSION_TOMBSTONE":                  "0",
		"MUU_APP_PASSWORD_CHECK_GRACE":           "10m",
		"MUU_SESSIONS_RECORD_IP":                 "maybe",
		"MUU_NEW_DEVICE_NOTICE":                  "maybe",
		"MUU_PAIRING":                            "maybe",
		"MUU_SESSIONS_REVOKE_ON_PASSWORD_CHANGE": "maybe",
		"MUU_SIGNIN_FAILURE_FLOOR":               "100ms",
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
