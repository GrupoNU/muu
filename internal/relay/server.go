package relay

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/netip"
	"net/url"
	"regexp"
	"runtime/debug"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/GrupoNU/muu/internal/version"
	"github.com/GrupoNU/muu/internal/webpush"
)

// The stable codes of L2-push §10.2. A code is never renamed or reused.
const (
	codeBadRequest      = "relay.bad_request"
	codeVAPIDMissing    = "relay.vapid_missing"
	codeVAPIDInvalid    = "relay.vapid_invalid"
	codeKeyMismatch     = "relay.key_mismatch"
	codeKeyBlocked      = "relay.key_blocked"
	codeEndpointUnknown = "relay.endpoint_unknown"
	codeDeviceGone      = "relay.device_gone"
	codeTooLarge        = "relay.too_large"
	codeRateLimited     = "relay.rate_limited"
	codeRateLimitedKey  = "relay.rate_limited_key"
	codeProviderError   = "relay.provider_error"
	codeUnavailable     = "relay.unavailable"
)

const (
	pathCapsules      = "/p/"
	pathDelivery      = pathCapsules + capsuleVersion + "/"
	pathRegistrations = "/v1/registrations"
	pathStatus        = "/v1/status"

	// providerTimeout is under the ten seconds a Muu server waits, so that it
	// hears about a slow platform from the relay instead of giving up on it.
	providerTimeout = 8 * time.Second
	// The longest each platform may hold a notification.
	maxTTL    = 30 * 24 * time.Hour
	maxFCMTTL = 28 * 24 * time.Hour
	// saturatedDelivery is the Retry-After when too many are in flight.
	saturatedDelivery = 5 * time.Second
	// keyMissingRetry is the Retry-After for a capsule the relay lacks the key
	// for: long enough not to hammer it, short enough that a repair is noticed.
	keyMissingRetry = 15 * time.Minute
	sweepInterval   = time.Minute
	maxCachedTokens = 10_000

	// DefaultEndpointLifetime is how long an endpoint works.
	DefaultEndpointLifetime = 90 * 24 * time.Hour
)

// Options configures a Server. Everything without a default is required.
type Options struct {
	// PublicURL is the relay's origin as devices and servers see it. Endpoints
	// start with it, and a VAPID token must name it exactly.
	PublicURL string
	Sealer    *Sealer
	// MACKey makes revocation tokens.
	MACKey      []byte
	Revocations *Revocations
	// Providers and Apps say what the relay serves. A platform missing from
	// either cannot be registered for.
	Providers map[Platform]Provider
	Apps      map[Platform][]string

	Denied           *DenyList
	TrustedProxies   []netip.Prefix
	EndpointLifetime time.Duration // default DefaultEndpointLifetime
	MaxBody          int           // default webpush.BodySize
	Limits           Limits        // default DefaultLimits
	// Sunset, if set, is the day the relay stops working. Every response says so
	// (RFC 8594), which gives servers and apps time to tell their users.
	Sunset time.Time
	Logger *slog.Logger
	Now    func() time.Time
}

// Server is the relay's HTTP handler.
type Server struct {
	opts   Options
	origin string
	events *events
	sunset string

	quiet *quietLog

	perKey          *quotas
	perAddress      *quotas
	unseen          *quotas
	places          *placeLimiter
	silent          *silentLimiter
	registerNetwork *quotas
	registerAddress *quotas
	registerUnseen  *quotas
	invalidTokens   *quotas // per address
	invalidTotal    *quotas // per platform
	keyReports      *quotas
	paused          marks // addresses
	dead            marks // devices a platform has disowned
	cautious        marks // platforms
	inFlight        map[Platform]chan struct{}

	verifiedMu sync.Mutex
	verified   map[[sha256.Size]byte]time.Time
}

// NewServer validates opts and returns a relay.
func NewServer(opts Options) (*Server, error) {
	origin, err := publicOrigin(opts.PublicURL)
	if err != nil {
		return nil, err
	}
	if opts.Sealer == nil || len(opts.MACKey) == 0 || opts.Revocations == nil || opts.Logger == nil {
		return nil, errors.New("relay: seal keys, a MAC key, a revocation list and a logger are required")
	}
	if len(opts.Providers) == 0 {
		return nil, errors.New("relay: no push platform is configured")
	}
	if err := validateTrustedProxies(opts.TrustedProxies); err != nil {
		return nil, err
	}
	if opts.EndpointLifetime == 0 {
		opts.EndpointLifetime = DefaultEndpointLifetime
	}
	if opts.MaxBody == 0 {
		opts.MaxBody = webpush.BodySize
	}
	if opts.Limits == (Limits{}) {
		opts.Limits = DefaultLimits()
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	l := opts.Limits
	s := &Server{
		opts:            opts,
		origin:          origin,
		events:          newEvents(),
		perKey:          newQuotas(l.RequestsPerKeyBurst, time.Second/time.Duration(l.RequestsPerKeyPerSecond)),
		perAddress:      newQuotas(60*l.RequestsPerAddressPerSecond, time.Second/time.Duration(l.RequestsPerAddressPerSecond)),
		unseen:          newQuotas(10*l.RequestsUnseenPerSecond, time.Second/time.Duration(l.RequestsUnseenPerSecond)),
		quiet:           newQuietLog(opts.Logger, opts.Now),
		places:          newPlaceLimiter(),
		silent:          newSilentLimiter(),
		registerNetwork: newQuotas(l.RegistrationsPerNetworkPerHour, time.Hour/time.Duration(l.RegistrationsPerNetworkPerHour)),
		registerAddress: newQuotas(l.RegistrationsPerAddressPerHour, time.Hour/time.Duration(l.RegistrationsPerAddressPerHour)),
		registerUnseen:  newQuotas(l.RegistrationsUnseenPerMinute, time.Minute/time.Duration(l.RegistrationsUnseenPerMinute)),
		invalidTokens:   newQuotas(l.InvalidTokensPerAddressPerHour, time.Hour/time.Duration(l.InvalidTokensPerAddressPerHour)),
		invalidTotal:    newQuotas(l.InvalidTokensPerMinute, time.Minute/time.Duration(l.InvalidTokensPerMinute)),
		keyReports:      newQuotas(1, time.Hour),
		paused:          newMarks(),
		dead:            newMarks(),
		cautious:        newMarks(),
		inFlight:        make(map[Platform]chan struct{}),
		verified:        make(map[[sha256.Size]byte]time.Time),
	}
	for platform := range opts.Providers {
		s.inFlight[platform] = make(chan struct{}, l.Concurrent)
	}
	if !opts.Sunset.IsZero() {
		s.sunset = opts.Sunset.UTC().Format(http.TimeFormat)
	}
	s.collect()
	return s, nil
}

// publicOrigin accepts an https origin and nothing after it: "aud" is compared
// with it byte for byte.
func publicOrigin(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil ||
		(u.Path != "" && u.Path != "/") || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("relay: the public URL must be https://host[:port] and nothing else")
	}
	return webpush.Origin(u), nil
}

// Run does the periodic work until ctx ends: forgetting what has expired and
// reporting totals.
func (s *Server) Run(ctx context.Context) {
	ticker := time.NewTicker(sweepInterval)
	defer ticker.Stop()
	defer s.events.flush(s.opts.Logger)
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			s.sweep()
			s.events.flush(s.opts.Logger)
		}
	}
}

func (s *Server) sweep() {
	now := s.opts.Now()
	s.places.sweep(now)
	s.silent.sweep(now)
	s.opts.Revocations.sweep(now)
	s.verifiedMu.Lock()
	defer s.verifiedMu.Unlock()
	for id, until := range s.verified {
		if !until.After(now) {
			delete(s.verified, id)
		}
	}
}

// ServeHTTP implements http.Handler.
//
// It routes by hand because http.ServeMux answers an unclean path with a
// redirect, and no response of this server should move a capsule anywhere.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	defer func() {
		if v := recover(); v != nil {
			if v == http.ErrAbortHandler { //nolint:errorlint // the documented sentinel, compared as net/http does
				panic(v)
			}
			// The value may quote the request, so only its type is logged; the
			// stack holds code locations and nothing else.
			s.opts.Logger.Error("a handler panicked", "type", fmt.Sprintf("%T", v), "stack", string(debug.Stack()))
			s.events.count("panic")
			unavailable(w, saturatedDelivery)
		}
	}()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if s.sunset != "" {
		w.Header().Set("Sunset", s.sunset)
	}

	version, capsule, isDelivery := splitEndpoint(r.URL.Path)
	switch {
	case isDelivery && r.Method == http.MethodPost:
		s.events.answered(s.deliver(w, r, version, capsule))
	case isDelivery:
		methodNotAllowed(w, http.MethodPost)
	case r.URL.Path == pathRegistrations && r.Method == http.MethodPost:
		s.register(w, r)
	case r.URL.Path == pathRegistrations && r.Method == http.MethodDelete:
		s.revoke(w, r)
	case r.URL.Path == pathRegistrations:
		methodNotAllowed(w, http.MethodPost+", "+http.MethodDelete)
	case r.URL.Path == pathStatus && r.Method == http.MethodGet:
		s.status(w)
	case r.URL.Path == pathStatus:
		methodNotAllowed(w, http.MethodGet)
	default:
		problem(w, http.StatusNotFound, codeEndpointUnknown, "")
	}
}

// splitEndpoint takes the path of an endpoint of any version apart.
func splitEndpoint(path string) (version, capsule string, ok bool) {
	rest, ok := strings.CutPrefix(path, pathCapsules)
	if !ok {
		return "", "", false
	}
	version, capsule, ok = strings.Cut(rest, "/")
	return version, capsule, ok && capsuleVersionPattern.MatchString(version)
}

// delivery is what the headers of a push request say.
type delivery struct {
	class       Class
	ttl         time.Duration
	topic       string
	credentials webpush.Credentials
	// credentialsErr is a malformed VAPID header. It is reported in its turn,
	// after the capsule: L2-push §10.2 fixes the order.
	credentialsErr error
}

// topicPattern is RFC 8030 §5.4.
var topicPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,32}$`)

var errBadHeader = errors.New("relay: bad header")

func parseDelivery(h http.Header) (delivery, error) {
	for _, name := range []string{"TTL", "Urgency", "Topic", "Content-Encoding", "Authorization"} {
		if len(h.Values(name)) > 1 {
			return delivery{}, errBadHeader
		}
	}
	if !strings.EqualFold(h.Get("Content-Encoding"), "aes128gcm") {
		return delivery{}, errBadHeader
	}
	d := delivery{topic: h.Get("Topic")}

	seconds, err := strconv.ParseUint(h.Get("TTL"), 10, 63)
	if errors.Is(err, strconv.ErrRange) {
		seconds, err = math.MaxInt64, nil // RFC 8030 §5.2 lets a service shorten it
	}
	if err != nil {
		return delivery{}, errBadHeader
	}
	d.ttl = maxTTL
	if seconds < uint64(maxTTL/time.Second) {
		d.ttl = time.Duration(seconds) * time.Second //nolint:gosec // G115: bounded above
	}

	switch webpush.Urgency(h.Get("Urgency")) {
	case "", webpush.UrgencyNormal, webpush.UrgencyHigh:
		d.class = ClassVisible
	case webpush.UrgencyLow, webpush.UrgencyVeryLow:
		d.class = ClassSilent
	default:
		return delivery{}, errBadHeader
	}
	if d.topic != "" && !topicPattern.MatchString(d.topic) {
		return delivery{}, errBadHeader
	}
	d.credentials, d.credentialsErr = webpush.ParseAuthorization(h.Get("Authorization"))
	return d, nil
}

// deliver is POST /p/<version>/<capsule>: standard Web Push. The order of the checks is
// L2-push §10.2's, and its point is that nothing reaches a platform until the
// request has proved it may use this endpoint. It returns the problem code it
// answered with, or "".
func (s *Server) deliver(w http.ResponseWriter, r *http.Request, version, capsule string) string {
	now := s.opts.Now()

	if r.ContentLength > int64(s.opts.MaxBody) {
		return problem(w, http.StatusRequestEntityTooLarge, codeTooLarge, "")
	}
	d, err := parseDelivery(r.Header)
	if err != nil {
		return problem(w, http.StatusBadRequest, codeBadRequest, "")
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, int64(s.opts.MaxBody)))
	var tooLarge *http.MaxBytesError
	switch {
	case errors.As(err, &tooLarge):
		return problem(w, http.StatusRequestEntityTooLarge, codeTooLarge, "")
	case err != nil || len(body) == 0:
		return problem(w, http.StatusBadRequest, codeBadRequest, "")
	}
	if errors.Is(d.credentialsErr, webpush.ErrNoCredentials) {
		w.Header().Set("WWW-Authenticate", "vapid")
		return problem(w, http.StatusUnauthorized, codeVAPIDMissing, "")
	}

	reg, err := s.lookup(version, capsule, now)
	if errors.Is(err, errKeyMissing) {
		return s.keyMissing(w)
	}
	if err != nil {
		return problem(w, http.StatusNotFound, codeEndpointUnknown, "")
	}
	provider := s.opts.Providers[reg.platform]
	if provider == nil || !slices.Contains(s.opts.Apps[reg.platform], reg.app) {
		// An app or a platform this relay has stopped serving.
		return problem(w, http.StatusNotFound, codeEndpointUnknown, "")
	}

	switch {
	case d.credentialsErr != nil:
		return problem(w, http.StatusForbidden, codeVAPIDInvalid, "")
	case !bytes.Equal(d.credentials.Key(), reg.vapidKey):
		return problem(w, http.StatusForbidden, codeKeyMismatch, "")
	case s.opts.Denied.blocked(reg.vapidKey):
		return problem(w, http.StatusForbidden, codeKeyBlocked, "")
	case !s.verify(d.credentials, now):
		return problem(w, http.StatusForbidden, codeVAPIDInvalid, "")
	}

	target := deadKey(reg)
	if s.dead.remaining(target, now) > 0 {
		s.events.count("answered_for_the_platform")
		return problem(w, http.StatusGone, codeDeviceGone, "")
	}

	address := s.addressKey(r)
	if scope, code, wait := s.overLimit(reg, d.class, address, now); code != "" {
		s.events.rateLimited(scope)
		return retryLater(w, http.StatusTooManyRequests, code, wait)
	}
	if reg.platform == PlatformFCM {
		d.ttl = min(d.ttl, maxFCMTTL)
	}

	places := s.inFlight[reg.platform]
	select {
	case places <- struct{}{}:
		defer func() { <-places }()
	default:
		s.events.rateLimited("relay")
		return unavailable(w, saturatedDelivery)
	}

	// Not the request's own context: a sender that hangs up would otherwise look
	// like a platform that does not answer, and could have its connections closed
	// under everybody else.
	ctx, cancel := context.WithTimeout(context.WithoutCancel(r.Context()), providerTimeout)
	defer cancel()
	started := time.Now()
	result := provider.Push(ctx, Notification{
		Platform: reg.platform, App: reg.app, Token: reg.token, Slot: reg.slot,
		Sender: string(reg.vapidKey), Class: d.class, TTL: d.ttl, Topic: d.topic, Body: body,
	})
	s.events.pushed(reg.platform, d.class, result, time.Since(started))
	if result.Outcome == InvalidToken {
		s.invalidToken(reg.platform, target, address, now)
	}
	return answer(w, d, result)
}

// keyMissing answers for a capsule that names a key or a format this relay does
// not have.
//
// It is only counted. Anybody can write such a capsule, so an alarm here would be
// one that strangers can ring; the relay finds out about a lost key by itself, at
// startup (Sealer.RememberKeys).
func (s *Server) keyMissing(w http.ResponseWriter) string {
	s.events.unknownKey.Inc(nil)
	s.events.count("unknown_seal_key")
	return unavailable(w, keyMissingRetry)
}

// invalidToken remembers a token the platform has disowned, and guards the
// relay's standing with the platform: Apple disconnects a provider with too many
// of these. The address that sends them is paused, and if they come from
// everywhere the relay stops trying endpoints made since yesterday for a while.
// Older ones are not affected.
func (s *Server) invalidToken(p Platform, target, address string, now time.Time) {
	s.dead.set(target, now.Add(deadTokenMemory))
	if address != "" {
		if ok, _ := s.invalidTokens.take(address, now); !ok {
			s.paused.set(address, now.Add(invalidTokenPause))
		}
	}
	if ok, _ := s.invalidTotal.take(string(p), now); !ok {
		s.cautious.set(string(p), now.Add(caution))
		s.quiet.say(slog.LevelWarn, "flood "+string(p), "too many invalid device tokens: endpoints under a day old are held off",
			slog.String("platform", string(p)))
	}
}

// deadKey names a device token as registered. The app is part of it: a token
// presented for the wrong app is invalid there and perfectly good in its own.
func deadKey(reg registration) string {
	sum := sha256.Sum256([]byte(string(reg.platform) + "\x00" + reg.app + "\x00" + reg.token))
	return string(sum[:])
}

// answer turns a platform's outcome into the relay's response.
func answer(w http.ResponseWriter, d delivery, result Result) string {
	switch result.Outcome {
	case Accepted:
		// RFC 8030 §5.2: say how long the message will really be kept. There is
		// no Location: the message is not a resource here once it is handed on.
		w.Header().Set("TTL", strconv.FormatInt(int64(d.ttl/time.Second), 10))
		w.WriteHeader(http.StatusCreated)
		return ""
	case InvalidToken, DeviceGone:
		return problem(w, http.StatusGone, codeDeviceGone, "")
	case RateLimited:
		return retryLater(w, http.StatusTooManyRequests, codeRateLimited, result.RetryAfter)
	case Unavailable:
		return unavailable(w, result.RetryAfter)
	default:
		return problem(w, http.StatusBadGateway, codeProviderError, "")
	}
}

// lookup opens a capsule and checks that it is still in force. Every way of not
// being is errCapsule, so that the answer is not an oracle.
func (s *Server) lookup(version, capsule string, now time.Time) (registration, error) {
	reg, err := s.opts.Sealer.open(version, capsule)
	if err != nil {
		return registration{}, err
	}
	if !reg.expires.After(now) {
		return registration{}, errCapsule
	}
	if s.opts.Revocations.revoked(reg.id) {
		return registration{}, errCapsule
	}
	return reg, nil
}

// verify checks a VAPID token, remembering the good ones: a server reuses its
// token for hours, and the signature need only be checked once.
func (s *Server) verify(c webpush.Credentials, now time.Time) bool {
	// The key is part of the identity: a token is good only for the key that
	// signed it. Its length is fixed, so the two parts cannot be confused.
	id := sha256.Sum256(append(bytes.Clone(c.Key()), c.Token()...))
	s.verifiedMu.Lock()
	until, ok := s.verified[id]
	s.verifiedMu.Unlock()
	if ok && until.After(now) {
		return true
	}
	until, err := c.Verify(s.origin, now)
	if err != nil {
		return false
	}
	s.verifiedMu.Lock()
	defer s.verifiedMu.Unlock()
	if len(s.verified) >= maxCachedTokens {
		clear(s.verified)
	}
	s.verified[id] = until
	return true
}

// overLimit spends one unit of every quota that applies, and returns the name,
// the code and the wait of the first one that is exhausted.
func (s *Server) overLimit(reg registration, class Class, address string, now time.Time) (scope, code string, wait time.Duration) {
	if wait := s.paused.remaining(address, now); address != "" && wait > 0 {
		return "address_paused", codeRateLimitedKey, wait
	}
	if address == "" {
		if ok, wait := s.unseen.take("unseen", now); !ok {
			return "unseen", codeRateLimited, wait
		}
	} else if ok, wait := s.perAddress.take(address, now); !ok {
		// Not the key's code: several servers can share an address, and that code
		// makes a server hold back everything it has.
		return "address", codeRateLimited, wait
	}
	if wait := s.cautious.remaining(string(reg.platform), now); wait > 0 && now.Sub(reg.issued) < youngEndpoint {
		return "young_endpoint", codeRateLimited, wait
	}
	if ok, wait := s.perKey.take(string(reg.vapidKey), now); !ok {
		if first, _ := s.keyReports.take(string(reg.vapidKey), now); first {
			s.quiet.report("a server is over its request quota", slog.String("key_fingerprint", fingerprint(reg.vapidKey)))
		}
		return "key", codeRateLimitedKey, wait
	}

	device, account := deviceKey(reg.platform, reg.token), accountKey(reg.vapidKey, reg.slot)
	if class == ClassSilent {
		ceiling := s.opts.Limits.SilentPerAPNsDevicePerHour
		if reg.platform == PlatformFCM {
			ceiling = s.opts.Limits.SilentPerFCMDevicePerHour
		}
		if ok, wait := s.silent.take(device, account, ceiling, now); !ok {
			return "device_silent", codeRateLimited, wait
		}
		return "", "", 0
	}
	ok, wait := s.places.use(device, account, now, func(p *place) (bool, time.Duration) {
		return p.shown.take(s.opts.Limits.VisiblePerAccountBurst, time.Hour/time.Duration(s.opts.Limits.VisiblePerAccountPerHour), now)
	})
	if !ok {
		return "account", codeRateLimited, wait
	}
	return "", "", 0
}

// accountKey names one sign-in on a device: two on the same server differ in the
// slot, and a fifth one, which has to share a slot, in the server.
func accountKey(vapidKey []byte, slot byte) string { return string(vapidKey) + string(rune(slot)) }

// deviceKey identifies a device in a limiter without keeping its token there.
func deviceKey(p Platform, token string) string {
	sum := sha256.Sum256([]byte(string(p) + "\x00" + token))
	return string(sum[:])
}

func (s *Server) status(w http.ResponseWriter) {
	platforms := make([]Platform, 0, len(s.opts.Providers))
	for p := range s.opts.Providers {
		platforms = append(platforms, p)
	}
	slices.Sort(platforms)
	answer := map[string]any{
		"version":       version.Get().Version,
		"registrations": []string{capsuleVersion},
		"platforms":     platforms,
		"maxBody":       s.opts.MaxBody,
		"limits":        s.opts.Limits,
	}
	if s.sunset != "" {
		answer["sunset"] = s.opts.Sunset.UTC()
	}
	writeJSON(w, http.StatusOK, "application/json", answer)
}

// ---------------------------------------------------------------------------
// Responses
// ---------------------------------------------------------------------------

func unavailable(w http.ResponseWriter, wait time.Duration) string {
	return retryLater(w, http.StatusServiceUnavailable, codeUnavailable, wait)
}

// retryLater answers with a Retry-After of at least a second, rounded up: a
// client that comes back when told must not be early.
func retryLater(w http.ResponseWriter, status int, code string, wait time.Duration) string {
	seconds := max(1, int64((wait+time.Second-1)/time.Second))
	w.Header().Set("Retry-After", strconv.FormatInt(seconds, 10))
	return problem(w, status, code, "")
}

func methodNotAllowed(w http.ResponseWriter, allow string) {
	w.Header().Set("Allow", allow)
	problem(w, http.StatusMethodNotAllowed, codeBadRequest, "")
}

// problem writes an RFC 9457 body with a stable code. detail is fixed text,
// never anything from the request. It returns the code.
func problem(w http.ResponseWriter, status int, code, detail string) string {
	writeJSON(w, status, "application/problem+json", struct {
		Type   string `json:"type"`
		Status int    `json:"status"`
		Code   string `json:"code"`
		Detail string `json:"detail,omitempty"`
	}{"about:blank", status, code, detail})
	return code
}

func writeJSON(w http.ResponseWriter, status int, contentType string, v any) {
	w.Header().Set("Content-Type", contentType)
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v) // the client went away; nobody to tell
}
