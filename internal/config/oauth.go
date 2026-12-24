package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// OAuthConfig is the sign-in for native apps
// (docs/specs/L2-device-sessions.md §9).
type OAuthConfig struct {
	// Enabled turns it on (MUU_OAUTH). Off by default for as long as a
	// person cannot see and close their own devices.
	Enabled bool

	// Hosts are issuers besides the hosts a brand declares and the external
	// URL's (MUU_OAUTH_HOSTS, separated by commas).
	Hosts []string

	// LimitUnverified is MUU_OAUTH_UNVERIFIED_SIGNIN=limited: what is typed gets
	// a limited session when Muu cannot tell whether it is an app password. The
	// default, "refuse", gives none.
	LimitUnverified bool

	// DevicesPerAccount is MUU_DEVICE_SESSIONS_PER_ACCOUNT.
	DevicesPerAccount int

	// AccessTTL is how long an access token lasts (MUU_OAUTH_ACCESS_TTL). A
	// session tied to an app password uses 15 minutes at most.
	AccessTTL time.Duration

	// DeviceIdle is how long a phone may go without refreshing its session
	// (MUU_DEVICE_SESSION_IDLE), and DeviceMax how long a session lives at all
	// (MUU_DEVICE_SESSION_MAX; 0 is no limit).
	DeviceIdle time.Duration
	DeviceMax  time.Duration

	// Tombstone is how long a phone that comes back is told that its session was
	// ended, and why (MUU_SESSION_TOMBSTONE). It applies to portals' sessions
	// too, whether or not Enabled.
	Tombstone time.Duration

	// KeepOnPasswordChange is MUU_SESSIONS_REVOKE_ON_PASSWORD_CHANGE=0: sessions
	// stay open when Mailcow says that the mailbox password changed.
	KeepOnPasswordChange bool

	// AppPasswordGrace is how long a session tied to an app password goes on
	// while Mailcow does not say whether that still exists
	// (MUU_APP_PASSWORD_CHECK_GRACE).
	AppPasswordGrace time.Duration

	// RecordIP keeps the address each phone signed in from and was last seen at
	// (MUU_SESSIONS_RECORD_IP). Off by default: it is personal data, and nothing
	// that a person sees shows it.
	RecordIP bool

	// FailureFloor is the least a failed sign-in takes, in the webmail too and
	// whether or not Enabled (MUU_SIGNIN_FAILURE_FLOOR), so that how long it took
	// says nothing.
	FailureFloor time.Duration

	// Pairing lets a phone be added from the webmail with a QR code (MUU_PAIRING). On
	// by default; it needs the Mailcow key.
	Pairing bool

	// NewDeviceNotice writes to a mailbox about each new device
	// (MUU_NEW_DEVICE_NOTICE). On by default.
	NewDeviceNotice bool

	// Discovery lets anyone ask whether a mail domain signs in at a host
	// (MUU_DISCOVERY). On by default; it needs Enabled.
	Discovery bool

	// AllowLoopback accepts apps that receive their answer on the person's own
	// machine (MUU_OAUTH_LOOPBACK). For developers.
	AllowLoopback bool

	// AllowHTTP makes issuers http (MUU_OAUTH_ALLOW_HTTP). Development only.
	AllowHTTP bool
}

const (
	defaultDevicesPerAccount = 20
	maxDevicesPerAccount     = 1000

	defaultOAuthAccessTTL = time.Hour
	// The profile's own least (§6.5): an app has to be able to rely on a token
	// it just got.
	minOAuthAccessTTL = 10 * time.Minute
	maxOAuthAccessTTL = 24 * time.Hour

	day = 24 * time.Hour

	defaultDeviceIdle = 90 * day
	minDeviceIdle     = 30 * day // the profile's own least (§6.5)
	maxDeviceDuration = 10 * 365 * day

	defaultSessionTombstone = 30 * day

	defaultAppPasswordGrace = 6 * time.Hour
	minAppPasswordGrace     = time.Hour
	maxAppPasswordGrace     = 7 * day

	defaultOAuthFailureFloor = 4 * time.Second
	// Dovecot itself takes about two seconds to refuse a password: a floor
	// under that would hide nothing.
	minOAuthFailureFloor = 2 * time.Second
	maxOAuthFailureFloor = 30 * time.Second
)

func loadOAuth() (OAuthConfig, error) {
	o := OAuthConfig{
		DevicesPerAccount: defaultDevicesPerAccount, AccessTTL: defaultOAuthAccessTTL, FailureFloor: defaultOAuthFailureFloor,
		DeviceIdle: defaultDeviceIdle, Tombstone: defaultSessionTombstone, AppPasswordGrace: defaultAppPasswordGrace,
	}
	var err error
	if o.Enabled, err = ParseBool("MUU_OAUTH", false); err != nil {
		return OAuthConfig{}, err
	}
	if o.AllowHTTP, err = ParseBool("MUU_OAUTH_ALLOW_HTTP", false); err != nil {
		return OAuthConfig{}, err
	}
	if o.AllowLoopback, err = ParseBool("MUU_OAUTH_LOOPBACK", false); err != nil {
		return OAuthConfig{}, err
	}
	if o.Discovery, err = ParseBool("MUU_DISCOVERY", true); err != nil {
		return OAuthConfig{}, err
	}
	if o.NewDeviceNotice, err = ParseBool("MUU_NEW_DEVICE_NOTICE", true); err != nil {
		return OAuthConfig{}, err
	}
	if o.Pairing, err = ParseBool("MUU_PAIRING", true); err != nil {
		return OAuthConfig{}, err
	}
	for _, h := range strings.Split(os.Getenv("MUU_OAUTH_HOSTS"), ",") {
		if h = strings.TrimSpace(h); h != "" {
			o.Hosts = append(o.Hosts, h)
		}
	}
	switch v := envOr("MUU_OAUTH_UNVERIFIED_SIGNIN", "refuse"); v {
	case "refuse":
	case "limited":
		o.LimitUnverified = true
	default:
		return OAuthConfig{}, fmt.Errorf(`MUU_OAUTH_UNVERIFIED_SIGNIN: %q must be "refuse" or "limited"`, v)
	}
	if v := os.Getenv("MUU_DEVICE_SESSIONS_PER_ACCOUNT"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n < 1 || n > maxDevicesPerAccount {
			return OAuthConfig{}, fmt.Errorf("MUU_DEVICE_SESSIONS_PER_ACCOUNT: %q must be a number from 1 to %d", v, maxDevicesPerAccount)
		}
		o.DevicesPerAccount = n
	}
	if o.KeepOnPasswordChange, err = ParseBool("MUU_SESSIONS_REVOKE_ON_PASSWORD_CHANGE", true); err != nil {
		return OAuthConfig{}, err
	}
	o.KeepOnPasswordChange = !o.KeepOnPasswordChange // secret-guard:allow
	if o.RecordIP, err = ParseBool("MUU_SESSIONS_RECORD_IP", false); err != nil {
		return OAuthConfig{}, err
	}
	for _, d := range []struct {
		name     string
		to       *time.Duration
		min, max time.Duration
		// off is whether 0 is allowed, and means no limit.
		off bool
	}{
		{"MUU_OAUTH_ACCESS_TTL", &o.AccessTTL, minOAuthAccessTTL, maxOAuthAccessTTL, false},
		{"MUU_SIGNIN_FAILURE_FLOOR", &o.FailureFloor, minOAuthFailureFloor, maxOAuthFailureFloor, false},
		{"MUU_DEVICE_SESSION_IDLE", &o.DeviceIdle, minDeviceIdle, maxDeviceDuration, false},
		{"MUU_DEVICE_SESSION_MAX", &o.DeviceMax, day, maxDeviceDuration, true},
		{"MUU_SESSION_TOMBSTONE", &o.Tombstone, day, maxDeviceDuration, false},
		{"MUU_APP_PASSWORD_CHECK_GRACE", &o.AppPasswordGrace, minAppPasswordGrace, maxAppPasswordGrace, false},
	} {
		switch raw := os.Getenv(d.name); {
		case raw == "":
			continue
		case raw == "0" && d.off:
			*d.to = 0
			continue
		}
		v, err := envDuration(d.name)
		if err != nil {
			return OAuthConfig{}, err
		}
		if v < d.min || v > d.max {
			return OAuthConfig{}, fmt.Errorf("%s: %s must be from %s to %s", d.name, v, d.min, d.max)
		}
		*d.to = v
	}
	return o, nil
}

// String renders the settings for logging. Nothing here is a secret.
func (o OAuthConfig) String() string {
	return fmt.Sprintf("oauth=%t oauth_hosts=%s oauth_limit_unverified=%t oauth_devices_per_account=%d "+
		"oauth_access_ttl=%s oauth_failure_floor=%s oauth_discovery=%t oauth_loopback=%t oauth_allow_http=%t "+
		"device_session_idle=%s device_session_max=%s session_tombstone=%s sessions_revoke_on_password_change=%t "+
		"app_password_check_grace=%s sessions_record_ip=%t new_device_notice=%t pairing=%t",
		o.Enabled, orUnset(strings.Join(o.Hosts, ",")), o.LimitUnverified, o.DevicesPerAccount,
		o.AccessTTL, o.FailureFloor, o.Discovery, o.AllowLoopback, o.AllowHTTP,
		o.DeviceIdle, o.DeviceMax, o.Tombstone, !o.KeepOnPasswordChange, o.AppPasswordGrace, o.RecordIP, o.NewDeviceNotice, o.Pairing)
}
