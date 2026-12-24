package main

import (
	"errors"
	"fmt"
	"net/netip"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/relay"
	"github.com/GrupoNU/muu/internal/webpush"
)

const defaultAddr = ":8080"

type config struct {
	addr             string
	publicURL        string
	sealer           *relay.Sealer
	macKey           []byte
	revocationsFile  string
	endpointLifetime time.Duration
	maxBody          int
	denied           *relay.DenyList
	trustedProxies   []netip.Prefix

	sunset       time.Time
	metricsAddr  string
	metricsToken string

	// Each platform is optional; at least one is needed. An empty list of apps
	// means the platform is not configured.
	apnsTeam       string
	apnsKeys       []relay.APNsKey
	apnsTopics     []string
	fcmProject     string
	fcmCredentials []relay.FCMCredential
	fcmPackages    []string
}

// loader reads variables and remembers what is wrong, so that an operator hears
// about every problem at once.
type loader struct {
	values map[string]string
	read   map[string]bool
	errs   []error
}

func (l *loader) optional(name, fallback string) string {
	l.read[name] = true
	if v := strings.TrimSpace(l.values[name]); v != "" {
		return v
	}
	return fallback
}

func (l *loader) required(name string) string {
	v := l.optional(name, "")
	if v == "" {
		l.errs = append(l.errs, fmt.Errorf("%s is required", name))
	}
	return v
}

func (l *loader) fail(name string, err error) {
	if err != nil {
		l.errs = append(l.errs, fmt.Errorf("%s: %w", name, err))
	}
}

// file returns the content of the file a variable names, or "" if there is
// nothing to read or it cannot be read; either has been reported.
func (l *loader) file(name, path string) string {
	if path == "" {
		return ""
	}
	raw, err := os.ReadFile(path) //nolint:gosec // the operator names the file
	l.fail(name, err)
	return string(raw)
}

func loadConfig(environ []string) (config, error) {
	l := &loader{values: map[string]string{}, read: map[string]bool{}}
	for _, entry := range environ {
		name, value, _ := strings.Cut(entry, "=")
		l.values[name] = value
	}
	if strings.Contains(l.values["GODEBUG"], "http2debug") {
		return config{}, errHTTP2Debug
	}

	c := config{
		addr:            l.optional("RELAY_ADDR", defaultAddr),
		publicURL:       l.required("RELAY_PUBLIC_URL"),
		revocationsFile: l.required("RELAY_REVOCATIONS_FILE"),
		metricsAddr:     l.optional("RELAY_METRICS_ADDR", ""),
	}

	var err error
	if text := l.file("RELAY_SEAL_KEYS_FILE", l.required("RELAY_SEAL_KEYS_FILE")); text != "" {
		c.sealer, err = relay.ParseSealKeys(text)
		l.fail("RELAY_SEAL_KEYS_FILE", err)
	}
	if text := l.file("RELAY_MAC_KEY_FILE", l.required("RELAY_MAC_KEY_FILE")); text != "" {
		c.macKey, err = relay.ParseKey(text)
		l.fail("RELAY_MAC_KEY_FILE", err)
	}
	if text := l.file("RELAY_DENY_KEYS_FILE", l.optional("RELAY_DENY_KEYS_FILE", "")); text != "" {
		c.denied, err = relay.ParseDenyList(text)
		l.fail("RELAY_DENY_KEYS_FILE", err)
	}

	l.metricsToken(&c)
	apns, fcm := l.apns(&c), l.fcm(&c)
	if !apns && !fcm {
		l.errs = append(l.errs, errors.New("no push platform is configured: set the RELAY_APNS_ or the RELAY_FCM_ variables"))
	}
	if day := l.optional("RELAY_SUNSET", ""); day != "" {
		c.sunset, err = time.Parse(time.DateOnly, day)
		if err != nil {
			err = errors.New("want a date like 2027-12-31")
		}
		l.fail("RELAY_SUNSET", err)
	}

	c.endpointLifetime, err = time.ParseDuration(l.optional("RELAY_ENDPOINT_LIFETIME", relay.DefaultEndpointLifetime.String()))
	if err == nil && c.endpointLifetime < time.Hour {
		err = errors.New("must be at least an hour")
	}
	l.fail("RELAY_ENDPOINT_LIFETIME", err)

	c.maxBody, err = strconv.Atoi(l.optional("RELAY_MAX_BODY", strconv.Itoa(webpush.BodySize)))
	if err == nil && (c.maxBody < webpush.BodySize || c.maxBody > relay.MaxAPNsBody) {
		err = fmt.Errorf("must be between %d, what a Muu server sends, and %d, what fits in APNs", webpush.BodySize, relay.MaxAPNsBody)
	}
	l.fail("RELAY_MAX_BODY", err)

	for entry := range strings.SplitSeq(l.optional("RELAY_TRUSTED_PROXIES", ""), ",") {
		if entry = strings.TrimSpace(entry); entry == "" {
			continue
		}
		prefix, err := netip.ParsePrefix(entry)
		if err != nil {
			err = errors.New("want networks like 10.0.0.0/8, comma separated")
		}
		l.fail("RELAY_TRUSTED_PROXIES", err)
		c.trustedProxies = append(c.trustedProxies, prefix)
	}

	l.unknown()
	return c, errors.Join(l.errs...)
}

// group reports whether any of names is set, and if one is, requires the rest: a
// platform with half its settings is a mistake, not a platform turned off.
func (l *loader) group(names ...string) bool {
	set := slices.ContainsFunc(names, func(name string) bool { return l.optional(name, "") != "" })
	if set {
		for _, name := range names {
			l.required(name)
		}
	}
	return set
}

func (l *loader) apns(c *config) bool {
	if !l.group("RELAY_APNS_TEAM_ID", "RELAY_APNS_KEYS", "RELAY_APNS_TOPICS") {
		return false
	}
	c.apnsTeam = l.optional("RELAY_APNS_TEAM_ID", "")
	l.apps(&c.apnsTopics, "RELAY_APNS_TOPICS")

	entries := strings.Split(l.optional("RELAY_APNS_KEYS", ""), ",")
	if len(entries) > relay.MaxAPNsKeys {
		l.fail("RELAY_APNS_KEYS", fmt.Errorf("at most %d keys", relay.MaxAPNsKeys))
	}
	for _, entry := range entries {
		id, path, ok := strings.Cut(strings.TrimSpace(entry), ":")
		if !ok || path == "" {
			l.fail("RELAY_APNS_KEYS", errors.New("want <key id>:<file>, comma separated"))
			continue
		}
		if text := l.file("RELAY_APNS_KEYS", path); text != "" {
			key, err := relay.ParseAPNsKey([]byte(text))
			l.fail("RELAY_APNS_KEYS", err)
			c.apnsKeys = append(c.apnsKeys, relay.APNsKey{ID: id, Key: key})
		}
	}
	return true
}

func (l *loader) fcm(c *config) bool {
	second := l.optional("RELAY_FCM_SECONDARY_CREDENTIALS_FILE", "")
	if !l.group("RELAY_FCM_PROJECT_ID", "RELAY_FCM_CREDENTIALS_FILE", "RELAY_FCM_PACKAGES") {
		if second != "" {
			l.fail("RELAY_FCM_SECONDARY_CREDENTIALS_FILE", errors.New("FCM itself is not configured"))
		}
		return false
	}
	c.fcmProject = l.optional("RELAY_FCM_PROJECT_ID", "")
	l.apps(&c.fcmPackages, "RELAY_FCM_PACKAGES")
	l.fcmCredential(c, "RELAY_FCM_CREDENTIALS_FILE", l.optional("RELAY_FCM_CREDENTIALS_FILE", ""))
	l.fcmCredential(c, "RELAY_FCM_SECONDARY_CREDENTIALS_FILE", second)
	return true
}

func (l *loader) fcmCredential(c *config, name, path string) {
	if text := l.file(name, path); text != "" {
		credential, err := relay.ParseFCMCredential([]byte(text))
		l.fail(name, err)
		c.fcmCredentials = append(c.fcmCredentials, credential)
	}
}

func (l *loader) apps(into *[]string, name string) {
	if list := l.optional(name, ""); list != "" {
		apps, err := relay.ParseApps(list)
		l.fail(name, err)
		*into = apps
	}
}

// minMetricsToken is what deploy/README.md asks of muud's own metrics token.
const minMetricsToken = 32

func (l *loader) metricsToken(c *config) {
	path := l.optional("RELAY_METRICS_TOKEN_FILE", "")
	if c.metricsAddr == "" && path == "" {
		return
	}
	if c.metricsAddr == "" || path == "" {
		l.errs = append(l.errs, errors.New("RELAY_METRICS_ADDR and RELAY_METRICS_TOKEN_FILE go together"))
		return
	}
	c.metricsToken = strings.TrimSpace(l.file("RELAY_METRICS_TOKEN_FILE", path))
	if len(c.metricsToken) < minMetricsToken {
		l.fail("RELAY_METRICS_TOKEN_FILE", fmt.Errorf("the token needs at least %d characters", minMetricsToken))
	}
}

// unknown reports the RELAY_ variables nothing read. A misspelled setting, or
// one for something this version does not do, would otherwise be believed to be
// in force.
func (l *loader) unknown() {
	var names []string
	for name := range l.values {
		if strings.HasPrefix(name, "RELAY_") && !l.read[name] {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	for _, name := range names {
		l.errs = append(l.errs, fmt.Errorf("%s is not a setting of this version", name))
	}
}
