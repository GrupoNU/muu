package relay

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

// Apple Push Notification service (L2-push §10.5). The numbers and names here
// were checked against Apple's documentation on 2026-12-23: "Sending
// notification requests to APNs", "Establishing a token-based connection to
// APNs", "Handling notification responses from APNs", "Pushing background
// updates to your app" and "Modifying content in newly delivered
// notifications".

const (
	apnsProduction = "https://api.push.apple.com"
	apnsSandbox    = "https://api.sandbox.push.apple.com"

	// Apple refuses a provider token older than an hour, and complains about a
	// new one sooner than twenty minutes after the last.
	providerTokenRefresh = 50 * time.Minute
	providerTokenMinAge  = 20 * time.Minute

	// apnsPingAfter: "you may send a HTTP2 PING frame after an hour of
	// inactivity".
	apnsPingAfter = time.Hour

	// apnsMaxPayload is the whole JSON document.
	apnsMaxPayload = 4096
	// MaxAPNsBody is the largest message that fits in it, once in base64 and
	// wrapped.
	MaxAPNsBody = 2900

	// apnsServerErrorRetry: "After 15 minutes, you can retry JSON payloads that
	// receive response status codes that begin with 5XX." Nothing Apple writes
	// makes a shorter wait safe, so it is a floor.
	apnsServerErrorRetry = 15 * time.Minute
	// apnsDeviceRetry is ours: Apple says to retry TooManyRequests "with a
	// delay" and gives no number.
	apnsDeviceRetry = time.Minute
	// noAnswerRetry is for a request a platform never answered, which is not
	// what Apple's fifteen minutes are about.
	noAnswerRetry = 30 * time.Second

	// MaxAPNsKeys is two keys for each of two environments: what it takes to
	// rotate one environment without letting go of the other.
	MaxAPNsKeys = 4
)

// apnsReasons is every reason Apple documents. Only these are logged as they
// come: anything else is "other", so that what a remote server says can never
// become text in the log.
var apnsReasons = map[string]bool{
	"BadCollapseId": true, "BadDeviceToken": true, "BadExpirationDate": true, "BadMessageId": true,
	"BadPriority": true, "BadTopic": true, "DeviceTokenNotForTopic": true, "DuplicateHeaders": true,
	"IdleTimeout": true, "InvalidPushType": true, "MissingDeviceToken": true, "MissingTopic": true,
	"PayloadEmpty": true, "TopicDisallowed": true, "BadCertificate": true, "BadCertificateEnvironment": true,
	"ExpiredProviderToken": true, "Forbidden": true, "InvalidProviderToken": true, "MissingProviderToken": true,
	"UnrelatedKeyIdInToken": true, "BadEnvironmentKeyIdInToken": true, "BadPath": true, "MethodNotAllowed": true,
	"ExpiredToken": true, "Unregistered": true, "PayloadTooLarge": true, "TooManyProviderTokenUpdates": true,
	"TooManyRequests": true, "InternalServerError": true, "ServiceUnavailable": true, "Shutdown": true,
}

// apnsCredentialReasons are the answers about the relay's own token or key. Apple
// decides them before it looks at the message, so no message can cause one.
//
// The other 403, Forbidden ("The specified action is not allowed"), is not here:
// Apple lists it with the answers that are about one notification.
var apnsCredentialReasons = map[string]bool{
	"BadCertificate": true, "BadCertificateEnvironment": true, "ExpiredProviderToken": true,
	"InvalidProviderToken": true, "MissingProviderToken": true, "UnrelatedKeyIdInToken": true,
	"BadEnvironmentKeyIdInToken": true,
}

// APNsKey is one of the team's APNs signing keys.
type APNsKey struct {
	ID  string
	Key *ecdsa.PrivateKey
}

// ParseAPNsKey reads the .p8 file Apple issues: a PKCS#8 P-256 key in PEM.
func ParseAPNsKey(p8 []byte) (*ecdsa.PrivateKey, error) {
	block, _ := pem.Decode(p8)
	if block == nil {
		return nil, errors.New("relay: the APNs key is not a .p8 file")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, errors.New("relay: the APNs key does not hold a PKCS#8 key")
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, errors.New("relay: the APNs key is not a P-256 key")
	}
	return key, nil
}

// APNsOptions configures an APNs provider.
type APNsOptions struct {
	TeamID string
	// Keys are tried in order, and each environment remembers the first one
	// Apple accepts there. Apple restricts new keys to one environment, so
	// nobody has to say which is for which, and a key is replaced by listing
	// the new one next to the old.
	Keys   []APNsKey
	Logger *slog.Logger
	Now    func() time.Time

	roots *x509.CertPool // tests only; nil is the system's
}

// APNs delivers to Apple's production and sandbox services.
type APNs struct {
	opts         APNsOptions
	keys         []*apnsCredential
	environments map[Platform]*apnsEnvironment // one connection pool per key in each
	quiet        *quietLog
}

// apnsCredential is a signing key, its current token and its own connections.
// The connections are not shared between keys because Apple ties each one to the
// key of its first request, and answers UnrelatedKeyIdInToken to any other.
type apnsCredential struct {
	id      string
	team    string
	key     *ecdsa.PrivateKey
	clients map[Platform]*platformClient

	mu     sync.Mutex
	bearer string
	issued time.Time
}

type apnsEnvironment struct {
	rotation
	host string
}

// NewAPNs returns a provider for PlatformAPNs and PlatformAPNsSandbox.
func NewAPNs(opts APNsOptions) (*APNs, error) {
	if len(opts.TeamID) != 10 {
		return nil, errors.New("relay: the APNs team id is ten characters")
	}
	if len(opts.Keys) == 0 || len(opts.Keys) > MaxAPNsKeys || opts.Logger == nil {
		return nil, fmt.Errorf("relay: APNs needs a logger and between one and %d keys", MaxAPNsKeys)
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	a := &APNs{opts: opts, quiet: newQuietLog(opts.Logger, opts.Now), environments: map[Platform]*apnsEnvironment{
		PlatformAPNs:        {host: apnsProduction},
		PlatformAPNsSandbox: {host: apnsSandbox},
	}}
	for _, k := range opts.Keys {
		if len(k.ID) != 10 || k.Key == nil {
			return nil, errors.New("relay: an APNs key needs its ten-character id")
		}
		c := &apnsCredential{id: k.ID, team: opts.TeamID, key: k.Key, clients: make(map[Platform]*platformClient)}
		for platform := range a.environments {
			c.clients[platform] = newAPNsClient(opts.roots)
		}
		a.keys = append(a.keys, c)
	}
	return a, nil
}

// newAPNsClient speaks HTTP/2 or nothing; net/http's own implementation is
// enough.
func newAPNsClient(roots *x509.CertPool) *platformClient {
	var protocols http.Protocols
	protocols.SetHTTP2(true)
	return newPlatformClient(&http.Transport{
		Proxy:               http.ProxyFromEnvironment,
		TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12, RootCAs: roots},
		TLSHandshakeTimeout: 5 * time.Second,
		Protocols:           &protocols,
		HTTP2:               &http.HTTP2Config{SendPingTimeout: apnsPingAfter},
	})
}

// token returns the provider token to use, signing a new one when it is time.
//
// expired is a token Apple has just called expired, or "". That one is replaced
// ahead of time, unless it is so young that Apple would object to the
// replacement; then there is no usable token and token reports false. Requests
// that were in flight together share one replacement.
func (c *apnsCredential) token(now time.Time, expired string) (string, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	age := now.Sub(c.issued)
	early := c.bearer == expired
	if c.bearer != "" && age < providerTokenRefresh && (!early || age < providerTokenMinAge) {
		return c.bearer, !early, nil
	}
	header, err := json.Marshal(map[string]string{"alg": "ES256", "kid": c.id})
	if err != nil {
		return "", false, err
	}
	claims, err := json.Marshal(map[string]any{"iss": c.team, "iat": now.Unix()})
	if err != nil {
		return "", false, err
	}
	enc := base64.RawURLEncoding
	input := enc.EncodeToString(header) + "." + enc.EncodeToString(claims)
	signature, err := webpush.SignES256(c.key, input)
	if err != nil {
		return "", false, err
	}
	c.bearer, c.issued = input+"."+signature, now
	return c.bearer, true, nil
}

type apnsAlert struct {
	TitleLocKey string `json:"title-loc-key"`
	LocKey      string `json:"loc-key"`
}

type apnsAPS struct {
	Alert            *apnsAlert `json:"alert,omitempty"`
	MutableContent   int        `json:"mutable-content,omitempty"`
	Sound            string     `json:"sound,omitempty"`
	ContentAvailable int        `json:"content-available,omitempty"`
}

type apnsPayload struct {
	APS apnsAPS `json:"aps"`
	Muu struct {
		Version int    `json:"v"`
		Message string `json:"m"`
	} `json:"muu"`
}

// apnsBody wraps an encrypted message.
//
// A visible one carries an alert with nothing in it but the names of strings the
// app holds: that is what the phone shows if the app's extension cannot decrypt,
// and Apple runs the extension only for a payload with an alert AND
// mutable-content. A silent one may contain only content-available.
func apnsBody(n Notification) ([]byte, error) {
	var p apnsPayload
	if n.Class == ClassSilent {
		p.APS = apnsAPS{ContentAvailable: 1}
	} else {
		p.APS = apnsAPS{
			Alert:          &apnsAlert{TitleLocKey: "push_fallback_title", LocKey: "push_fallback_body"},
			MutableContent: 1,
			Sound:          "default",
		}
	}
	p.Muu.Version = 1
	p.Muu.Message = base64.RawURLEncoding.EncodeToString(n.Body)
	body, err := json.Marshal(p)
	if err == nil && len(body) > apnsMaxPayload {
		err = errors.New("relay: the message does not fit an APNs payload")
	}
	return body, err
}

func apnsHeaders(n Notification, now time.Time) http.Header {
	h := http.Header{}
	h.Set("Content-Type", "application/json")
	h.Set("Apns-Topic", n.App)
	if n.Class == ClassSilent {
		h.Set("Apns-Push-Type", "background")
		h.Set("Apns-Priority", "5") // 10 is an error for a background notification
	} else {
		h.Set("Apns-Push-Type", "alert")
		h.Set("Apns-Priority", "10")
	}
	expiration := int64(0) // one attempt, not stored
	if n.TTL > 0 {
		expiration = now.Add(n.TTL).Unix()
	}
	h.Set("Apns-Expiration", strconv.FormatInt(expiration, 10))
	if n.Topic != "" {
		h.Set("Apns-Collapse-Id", n.Topic)
	}
	return h
}

// apnsAnswer is one response from Apple, or the kind of failure to get one.
type apnsAnswer struct {
	status     int // 0: none
	reason     string
	retryAfter time.Duration
	bearer     string // the provider token the request carried
	// stale means a token signed a moment ago is already expired for Apple, or
	// could not be signed: the fault is here, whatever the message was.
	stale bool
}

// refusesCredential reports whether the answer is about the relay's own key.
func (r apnsAnswer) refusesCredential() bool {
	return r.stale || apnsCredentialReasons[r.reason]
}

// Push implements Provider.
func (a *APNs) Push(ctx context.Context, n Notification) Result {
	env := a.environments[n.Platform]
	body, err := apnsBody(n)
	if env == nil || err != nil {
		return Result{Outcome: Rejected, Reason: "unsendable"}
	}
	start, wait := env.state(a.opts.Now())
	if wait > 0 {
		return Result{Outcome: Unavailable, Reason: "credential_refused", RetryAfter: wait}
	}

	proven := true
	for i := range a.keys {
		index := (start + i) % len(a.keys)
		answer := a.tryKey(ctx, a.keys[index], env, n, body)
		if !answer.refusesCredential() {
			if answer.status != 0 && env.accepted(index) {
				a.opts.Logger.Warn("switched to another APNs key", "platform", string(n.Platform), "key", index+1)
			}
			return a.translate(answer, n)
		}
		proven = proven && answer.stale
		// The relay's problem, not the sender's: the log says it at once instead
		// of in the next summary.
		a.quiet.say(slog.LevelError, fmt.Sprint(n.Platform, index), "Apple refused an APNs key",
			slog.String("platform", string(n.Platform)), slog.Int("key", index+1), slog.String("reason", answer.reason))
	}
	if env.refusedFor(n.Sender, a.opts.Now(), proven) {
		a.quiet.say(slog.LevelError, "paused "+string(n.Platform), "no APNs key is accepted: the platform is paused",
			slog.String("platform", string(n.Platform)))
	}
	return Result{Outcome: Unavailable, Reason: "credential_refused", RetryAfter: credentialPause}
}

// TokenAge implements Provider, for the key the environment is using.
func (a *APNs) TokenAge(p Platform) (time.Duration, bool) {
	env := a.environments[p]
	if env == nil {
		return 0, false
	}
	now := a.opts.Now()
	active, _ := env.state(now)
	c := a.keys[active]
	c.mu.Lock()
	defer c.mu.Unlock()
	return now.Sub(c.issued), c.bearer != ""
}

// tryKey sends once with a key, and once more if Apple calls its token expired
// and it is old enough to renew.
func (a *APNs) tryKey(ctx context.Context, c *apnsCredential, env *apnsEnvironment, n Notification, body []byte) apnsAnswer {
	answer := a.post(ctx, c, env, n, body, "")
	if answer.reason == "ExpiredProviderToken" {
		answer = a.post(ctx, c, env, n, body, answer.bearer)
		answer.stale = answer.stale || answer.reason == "ExpiredProviderToken"
	}
	if answer.refusesCredential() {
		// "Close all connections to APNs, fix the problem, and then open new
		// connections."
		c.clients[n.Platform].CloseIdleConnections()
	}
	return answer
}

func (a *APNs) post(ctx context.Context, c *apnsCredential, env *apnsEnvironment, n Notification, body []byte, expired string) apnsAnswer {
	now := a.opts.Now()
	bearer, usable, err := c.token(now, expired)
	if err != nil {
		return apnsAnswer{status: http.StatusForbidden, reason: "signing", stale: true}
	}
	if !usable {
		return apnsAnswer{status: http.StatusForbidden, reason: "ExpiredProviderToken"}
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, env.host+"/3/device/"+n.Token, bytes.NewReader(body))
	if err != nil {
		return apnsAnswer{reason: "request"}
	}
	req.Header = apnsHeaders(n, now)
	req.Header.Set("Authorization", "bearer "+bearer)

	client := c.clients[n.Platform]
	resp, err := client.Do(req)
	client.observe(err == nil)
	if err != nil {
		// The error names the URL, and the URL is the device.
		return apnsAnswer{reason: networkFailure(err)}
	}
	defer func() { _ = resp.Body.Close() }()
	answer := apnsAnswer{status: resp.StatusCode, bearer: bearer}
	if resp.StatusCode == http.StatusOK {
		return answer
	}
	var said struct {
		Reason string `json:"reason"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 4<<10)).Decode(&said) // no reason is "other"
	answer.reason = "other"
	if apnsReasons[said.Reason] {
		answer.reason = said.Reason
	}
	answer.retryAfter = retryAfter(resp.Header, now)
	return answer
}

func (a *APNs) translate(r apnsAnswer, n Notification) Result {
	wait := func(otherwise time.Duration) time.Duration {
		if r.retryAfter > 0 {
			return r.retryAfter
		}
		return otherwise
	}
	switch {
	case r.status == http.StatusOK:
		return Result{Outcome: Accepted}
	case r.status == 0:
		return Result{Outcome: Unavailable, Reason: r.reason, RetryAfter: noAnswerRetry}
	case r.status == http.StatusGone:
		return Result{Outcome: DeviceGone, Reason: r.reason}
	case r.reason == "BadDeviceToken" || r.reason == "DeviceTokenNotForTopic":
		return Result{Outcome: InvalidToken, Reason: r.reason}
	case r.reason == "TopicDisallowed" || r.reason == "BadTopic" || r.reason == "TooManyProviderTokenUpdates":
		// The key does not cover this app, or was renewed too often: both are
		// the relay's configuration, and not something a sender can act on.
		a.quiet.say(slog.LevelError, "configuration "+string(n.Platform)+r.reason, "Apple refused the relay's APNs configuration",
			slog.String("platform", string(n.Platform)), slog.String("reason", r.reason))
		return Result{Outcome: Unavailable, Reason: r.reason, RetryAfter: wait(credentialPause)}
	case r.status == http.StatusTooManyRequests:
		return Result{Outcome: RateLimited, Reason: r.reason, RetryAfter: wait(apnsDeviceRetry)}
	case r.status >= 500:
		return Result{Outcome: Unavailable, Reason: r.reason, RetryAfter: max(r.retryAfter, apnsServerErrorRetry)}
	default:
		return Result{Outcome: Rejected, Reason: r.reason}
	}
}

// ParseApps reads a comma-separated list of app identifiers.
func ParseApps(list string) ([]string, error) {
	var topics []string
	for topic := range strings.SplitSeq(list, ",") {
		if topic = strings.TrimSpace(topic); topic == "" {
			continue
		}
		if len(topic) > maxAppSize {
			return nil, fmt.Errorf("relay: an app identifier is longer than %d characters", maxAppSize)
		}
		topics = append(topics, topic)
	}
	if len(topics) == 0 {
		return nil, errors.New("relay: no app identifiers")
	}
	return topics, nil
}
