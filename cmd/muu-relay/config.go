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

	apnsTeam   string
	apnsKeys   []relay.APNsKey
	apnsTopics []string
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
		addr:            l.optional("RELAY_ADDR", ":8080"),
		publicURL:       l.required("RELAY_PUBLIC_URL"),
		revocationsFile: l.required("RELAY_REVOCATIONS_FILE"),
		apnsTeam:        l.required("RELAY_APNS_TEAM_ID"),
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
	if list := l.required("RELAY_APNS_TOPICS"); list != "" {
		c.apnsTopics, err = relay.ParseApps(list)
		l.fail("RELAY_APNS_TOPICS", err)
	}

	if list := l.required("RELAY_APNS_KEYS"); list != "" {
		l.apnsKeyList(&c, list)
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

func (l *loader) apnsKeyList(c *config, list string) {
	entries := strings.Split(list, ",")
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
}

// unknown reports the RELAY_ variables nothing read. A misspelled limit, or a
// setting for something this version does not do yet (FCM, metrics), would
// otherwise be believed to be in force.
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
