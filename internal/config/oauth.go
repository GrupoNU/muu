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
	// session cannot be renewed: an app signed in now is signed out within the
	// hour.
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

	// FailureFloor is the least a failed sign-in takes, in the webmail too and
	// whether or not Enabled (MUU_SIGNIN_FAILURE_FLOOR), so that how long it took
	// says nothing.
	FailureFloor time.Duration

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

	defaultOAuthFailureFloor = 4 * time.Second
	// Dovecot itself takes about two seconds to refuse a password: a floor
	// under that would hide nothing.
	minOAuthFailureFloor = 2 * time.Second
	maxOAuthFailureFloor = 30 * time.Second
)

func loadOAuth() (OAuthConfig, error) {
	o := OAuthConfig{DevicesPerAccount: defaultDevicesPerAccount, AccessTTL: defaultOAuthAccessTTL, FailureFloor: defaultOAuthFailureFloor}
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
	if os.Getenv("MUU_OAUTH_ACCESS_TTL") != "" {
		if o.AccessTTL, err = envDuration("MUU_OAUTH_ACCESS_TTL"); err != nil {
			return OAuthConfig{}, err
		}
		if o.AccessTTL < minOAuthAccessTTL || o.AccessTTL > maxOAuthAccessTTL {
			return OAuthConfig{}, fmt.Errorf("MUU_OAUTH_ACCESS_TTL: %s must be from %s to %s",
				o.AccessTTL, minOAuthAccessTTL, maxOAuthAccessTTL)
		}
	}
	if os.Getenv("MUU_SIGNIN_FAILURE_FLOOR") != "" {
		if o.FailureFloor, err = envDuration("MUU_SIGNIN_FAILURE_FLOOR"); err != nil {
			return OAuthConfig{}, err
		}
		if o.FailureFloor < minOAuthFailureFloor || o.FailureFloor > maxOAuthFailureFloor {
			return OAuthConfig{}, fmt.Errorf("MUU_SIGNIN_FAILURE_FLOOR: %s must be from %s to %s",
				o.FailureFloor, minOAuthFailureFloor, maxOAuthFailureFloor)
		}
	}
	return o, nil
}

// String renders the settings for logging. Nothing here is a secret.
func (o OAuthConfig) String() string {
	return fmt.Sprintf("oauth=%t oauth_hosts=%s oauth_limit_unverified=%t oauth_devices_per_account=%d "+
		"oauth_access_ttl=%s oauth_failure_floor=%s oauth_discovery=%t oauth_loopback=%t oauth_allow_http=%t",
		o.Enabled, orUnset(strings.Join(o.Hosts, ",")), o.LimitUnverified, o.DevicesPerAccount,
		o.AccessTTL, o.FailureFloor, o.Discovery, o.AllowLoopback, o.AllowHTTP)
}
