package relay

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// Firebase Cloud Messaging, HTTP v1 (L2-push §10.5), checked against Google's
// documentation on 2026-12-23: the projects.messages reference, ErrorCode,
// "Best practices when sending FCM messages at scale" and "Using OAuth 2.0 for
// server to server applications".

const (
	fcmSendHost  = "https://fcm.googleapis.com"
	googleTokens = "https://oauth2.googleapis.com/token" //nolint:gosec // G101: a public address. secret-guard:allow
	fcmScope     = "https://www.googleapis.com/auth/firebase.messaging"

	// accessTokenMargin is how long before it expires an access token is
	// replaced.
	accessTokenMargin = 5 * time.Minute

	// fcmQuotaRetry: "exponential backoff with a minimum initial delay of 1
	// minute", when Google sends no Retry-After.
	fcmQuotaRetry = time.Minute

	// fcmCollapseKey plus the slot is the collapse key of an account. FCM keeps at
	// most four per device, which is why there are four slots. With one key for
	// the whole device, an account's update would replace another's.
	fcmCollapseKey = "muu"

	// renewalTimeout is the token service's own, not that of the notification
	// that happened to need a token.
	renewalTimeout = 10 * time.Second
)

// fcmReasons is every error code and status this provider expects to be told.
// As with APNs, anything else is logged as "other".
var fcmReasons = map[string]bool{
	"UNSPECIFIED_ERROR": true, "INVALID_ARGUMENT": true, "UNREGISTERED": true, "SENDER_ID_MISMATCH": true,
	"QUOTA_EXCEEDED": true, "UNAVAILABLE": true, "INTERNAL": true, "THIRD_PARTY_AUTH_ERROR": true,
	"THIRD_PARTY_PERMISSION_DENIED": true, "UNAUTHENTICATED": true, "PERMISSION_DENIED": true,
	"NOT_FOUND": true, "RESOURCE_EXHAUSTED": true,
}

// FCMCredential is a Google service account that may send messages.
type FCMCredential struct {
	email string
	keyID string
	key   *rsa.PrivateKey
}

// ParseFCMCredential reads the JSON key file Google issues for a service
// account.
func ParseFCMCredential(raw []byte) (FCMCredential, error) {
	var file struct {
		Type       string `json:"type"`
		Email      string `json:"client_email"`
		KeyID      string `json:"private_key_id"`
		PrivateKey string `json:"private_key"`
	}
	if err := json.Unmarshal(raw, &file); err != nil || file.Type != "service_account" || file.Email == "" {
		return FCMCredential{}, errors.New("relay: the FCM credential is not a service account key file")
	}
	block, _ := pem.Decode([]byte(file.PrivateKey))
	if block == nil {
		return FCMCredential{}, errors.New("relay: the FCM credential holds no private key")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	key, ok := parsed.(*rsa.PrivateKey)
	if err != nil || !ok {
		return FCMCredential{}, errors.New("relay: the FCM credential's key is not an RSA key")
	}
	return FCMCredential{email: file.Email, keyID: file.KeyID, key: key}, nil
}

// FCMOptions configures an FCM provider.
type FCMOptions struct {
	ProjectID string
	// Credentials are tried in order and the one Google accepts is remembered:
	// to replace one, list the new one next to it. There are one or two.
	Credentials []FCMCredential
	Logger      *slog.Logger
	Now         func() time.Time

	// Tests point these at a local server.
	sendHost string
	tokenURL string
}

// FCM delivers to Android devices.
type FCM struct {
	rotation
	opts   FCMOptions
	url    string
	client *platformClient
	tokens []*accessToken
	quiet  *quietLog
}

// projectPattern is Google's rule for project ids.
var projectPattern = regexp.MustCompile(`^[a-z][a-z0-9-]{4,28}[a-z0-9]$`)

// NewFCM returns a provider for PlatformFCM.
func NewFCM(opts FCMOptions) (*FCM, error) {
	if !projectPattern.MatchString(opts.ProjectID) {
		return nil, errors.New("relay: the FCM project id is not a Google project id")
	}
	if len(opts.Credentials) == 0 || opts.Logger == nil {
		return nil, errors.New("relay: FCM needs at least one credential and a logger")
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.sendHost == "" {
		opts.sendHost, opts.tokenURL = fcmSendHost, googleTokens
	}
	f := &FCM{
		opts:  opts,
		url:   opts.sendHost + "/v1/projects/" + opts.ProjectID + "/messages:send",
		quiet: newQuietLog(opts.Logger, opts.Now),
		client: newPlatformClient(&http.Transport{
			Proxy:               http.ProxyFromEnvironment,
			TLSClientConfig:     &tls.Config{MinVersion: tls.VersionTLS12},
			TLSHandshakeTimeout: 5 * time.Second,
			ForceAttemptHTTP2:   true,
			MaxIdleConnsPerHost: 8,
			IdleConnTimeout:     5 * time.Minute,
		}),
	}
	for _, c := range opts.Credentials {
		if c.key == nil {
			return nil, errors.New("relay: an FCM credential is empty")
		}
		f.tokens = append(f.tokens, &accessToken{credential: c})
	}
	return f, nil
}

type fcmAndroid struct {
	Priority    string `json:"priority"`
	TTL         string `json:"ttl"`
	CollapseKey string `json:"collapse_key,omitempty"`
}

type fcmMessage struct {
	Token   string            `json:"token"`
	Data    map[string]string `json:"data"`
	Android fcmAndroid        `json:"android"`
}

// fcmBody wraps an encrypted message as data and nothing but data. With a
// "notification" block Android would show the message by itself, undecrypted,
// and the app's service would never run.
func fcmBody(n Notification) ([]byte, error) {
	m := fcmMessage{
		Token: n.Token,
		Data:  map[string]string{"v": "1", "m": base64.RawURLEncoding.EncodeToString(n.Body)},
		Android: fcmAndroid{
			Priority: "HIGH",
			TTL:      strconv.FormatInt(int64(min(n.TTL, maxFCMTTL)/time.Second), 10) + "s",
		},
	}
	if n.Class == ClassSilent {
		m.Android.Priority = "NORMAL"
		m.Android.CollapseKey = fcmCollapseKey + strconv.Itoa(int(n.Slot))
	}
	return json.Marshal(map[string]fcmMessage{"message": m})
}

// fcmAnswer is one response from Google, or the kind of failure to get one.
type fcmAnswer struct {
	status     int // 0: none
	reason     string
	badToken   bool // INVALID_ARGUMENT, and it is the device token that is invalid
	aboutOne   bool // carries an FCM error code: it is about this message
	noToken    bool // Google would not give the relay an access token
	retryAfter time.Duration
}

// refusesCredential reports whether the answer is about the relay's own account.
//
// The status alone does not say. FCM answers 401 and 403 to a message whose token
// belongs to another project, or to an iPhone or a browser behind Firebase, and
// anybody can register such a token. Those carry an FCM error code; a refusal of
// the caller comes from Google's front door and does not.
func (r fcmAnswer) refusesCredential() bool {
	return r.noToken || (!r.aboutOne && (r.reason == "UNAUTHENTICATED" || r.reason == "PERMISSION_DENIED"))
}

// Push implements Provider.
func (f *FCM) Push(ctx context.Context, n Notification) Result {
	body, err := fcmBody(n)
	if err != nil {
		return Result{Outcome: Rejected, Reason: "unsendable"}
	}
	start, wait := f.state(f.opts.Now())
	if wait > 0 {
		return Result{Outcome: Unavailable, Reason: "credential_refused", RetryAfter: wait}
	}
	proven := true
	for i := range f.tokens {
		index := (start + i) % len(f.tokens)
		answer := f.tryCredential(ctx, f.tokens[index], body)
		if !answer.refusesCredential() {
			if answer.status != 0 && f.accepted(index) {
				f.opts.Logger.Warn("switched to the other FCM credential", "credential", index+1)
			}
			return f.translate(answer)
		}
		proven = proven && answer.noToken
		f.quiet.say(slog.LevelError, "credential "+strconv.Itoa(index), "Google refused an FCM credential",
			slog.Int("credential", index+1), slog.String("reason", answer.reason))
	}
	if f.refusedFor(n.Sender, f.opts.Now(), proven) {
		f.quiet.say(slog.LevelError, "paused", "no FCM credential is accepted: the platform is paused")
	}
	return Result{Outcome: Unavailable, Reason: "credential_refused", RetryAfter: credentialPause}
}

// tryCredential sends once, and once more with a new access token if Google no
// longer accepts the one it was given.
func (f *FCM) tryCredential(ctx context.Context, t *accessToken, body []byte) fcmAnswer {
	bearer, failure := f.accessToken(ctx, t, "")
	if failure != nil {
		return *failure
	}
	answer := f.post(ctx, bearer, body)
	if answer.refusesCredential() && answer.reason == "UNAUTHENTICATED" {
		if bearer, failure = f.accessToken(ctx, t, bearer); failure != nil {
			return *failure
		}
		answer = f.post(ctx, bearer, body)
	}
	return answer
}

func (f *FCM) post(ctx context.Context, bearer string, body []byte) fcmAnswer {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, f.url, bytes.NewReader(body))
	if err != nil {
		return fcmAnswer{reason: "request"}
	}
	req.Header.Set("Authorization", "Bearer "+bearer)
	req.Header.Set("Content-Type", "application/json")
	resp, err := f.client.Do(req)
	f.client.observe(err == nil)
	if err != nil {
		return fcmAnswer{reason: networkFailure(err)}
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode == http.StatusOK {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10)) // so the connection is reused
		return fcmAnswer{status: resp.StatusCode}
	}
	return parseFCMError(resp, f.opts.Now())
}

func parseFCMError(resp *http.Response, now time.Time) fcmAnswer {
	var said struct {
		Error struct {
			Status  string `json:"status"`
			Details []struct {
				ErrorCode       string `json:"errorCode"`
				FieldViolations []struct {
					Field string `json:"field"`
				} `json:"fieldViolations"`
			} `json:"details"`
		} `json:"error"`
	}
	_ = json.NewDecoder(io.LimitReader(resp.Body, 16<<10)).Decode(&said) // no reason is "other"

	answer := fcmAnswer{status: resp.StatusCode, reason: "other", retryAfter: retryAfter(resp.Header, now)}
	if fcmReasons[said.Error.Status] {
		answer.reason = said.Error.Status
	}
	for _, d := range said.Error.Details {
		answer.aboutOne = answer.aboutOne || d.ErrorCode != ""
		if fcmReasons[d.ErrorCode] {
			answer.reason = d.ErrorCode // more precise than the status
		}
		for _, v := range d.FieldViolations {
			if v.Field == "message.token" {
				answer.badToken = true
			}
		}
	}
	return answer
}

func (f *FCM) translate(r fcmAnswer) Result {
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
	case r.reason == "UNREGISTERED":
		return Result{Outcome: DeviceGone, Reason: r.reason}
	case r.reason == "SENDER_ID_MISMATCH", r.reason == "INVALID_ARGUMENT" && r.badToken,
		r.reason == "THIRD_PARTY_AUTH_ERROR", r.reason == "THIRD_PARTY_PERMISSION_DENIED":
		// The last two belong to iPhones and browsers reached through Firebase. No
		// Android device this relay serves has such a token.
		return Result{Outcome: InvalidToken, Reason: r.reason}
	case r.status == http.StatusTooManyRequests:
		return Result{Outcome: RateLimited, Reason: r.reason, RetryAfter: wait(fcmQuotaRetry)}
	case r.status == http.StatusNotFound:
		// Not UNREGISTERED: it is the project that Google does not find. Telling
		// senders the device is gone would destroy every subscription they have.
		f.quiet.say(slog.LevelError, "project", "Google does not know the relay's FCM project", slog.String("reason", r.reason))
		return Result{Outcome: Unavailable, Reason: r.reason, RetryAfter: credentialPause}
	case r.status >= 500:
		return Result{Outcome: Unavailable, Reason: r.reason, RetryAfter: wait(noAnswerRetry)}
	default:
		return Result{Outcome: Rejected, Reason: r.reason}
	}
}

// TokenAge implements Provider.
func (f *FCM) TokenAge(Platform) (time.Duration, bool) {
	now := f.opts.Now()
	active, _ := f.state(now)
	t := f.tokens[active]
	t.mu.Lock()
	defer t.mu.Unlock()
	return now.Sub(t.issued), t.value != ""
}

// ---------------------------------------------------------------------------
// Access tokens
// ---------------------------------------------------------------------------

// accessToken is a credential's current OAuth token.
type accessToken struct {
	credential FCMCredential

	mu      sync.Mutex
	value   string
	issued  time.Time
	expiry  time.Time
	renewal *renewal // the one in progress, if any
}

// renewal is a request for a new token that several notifications may wait for.
type renewal struct {
	done    chan struct{}
	failure *fcmAnswer // set before done is closed
}

// accessToken returns a usable token, or the answer to act on instead. refused is
// a token Google has turned down, or "".
//
// A token near its end is replaced while it is still used, so that nobody waits.
// The replacement runs on its own time: tied to the notification that asked for
// it, it would die with it, and every other one waiting would start over.
func (f *FCM) accessToken(ctx context.Context, t *accessToken, refused string) (string, *fcmAnswer) {
	now := f.opts.Now()
	t.mu.Lock()
	usable := t.value != "" && t.value != refused && t.expiry.After(now)
	if usable && t.expiry.Sub(now) > accessTokenMargin {
		defer t.mu.Unlock()
		return t.value, nil
	}
	if t.renewal == nil {
		t.renewal = &renewal{done: make(chan struct{})}
		go f.runRenewal(context.WithoutCancel(ctx), t, t.renewal, now)
	}
	value, current := t.value, t.renewal
	t.mu.Unlock()
	if usable {
		return value, nil
	}

	select {
	case <-current.done:
	case <-ctx.Done():
		return "", &fcmAnswer{reason: "timeout"}
	}
	if current.failure != nil {
		return "", current.failure
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.value, nil
}

func (f *FCM) runRenewal(ctx context.Context, t *accessToken, r *renewal, now time.Time) {
	ctx, cancel := context.WithTimeout(ctx, renewalTimeout)
	defer cancel()
	r.failure = f.renew(ctx, t, now)
	t.mu.Lock()
	t.renewal = nil
	t.mu.Unlock()
	close(r.done)
}

// renew exchanges an assertion signed with the service account's key for an
// access token (RFC 7523, as Google describes it).
func (f *FCM) renew(ctx context.Context, t *accessToken, now time.Time) *fcmAnswer {
	assertion, err := signAssertion(t.credential, f.opts.tokenURL, now)
	if err != nil {
		return &fcmAnswer{status: http.StatusUnauthorized, reason: "signing", noToken: true}
	}
	form := url.Values{"grant_type": {"urn:ietf:params:oauth:grant-type:jwt-bearer"}, "assertion": {assertion}}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, f.opts.tokenURL, strings.NewReader(form.Encode()))
	if err != nil {
		return &fcmAnswer{reason: "request"}
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	resp, err := f.client.Do(req)
	f.client.observe(err == nil)
	if err != nil {
		return &fcmAnswer{reason: networkFailure(err)}
	}
	defer func() { _ = resp.Body.Close() }()
	switch {
	case resp.StatusCode == http.StatusTooManyRequests || resp.StatusCode >= 500:
		return &fcmAnswer{status: http.StatusServiceUnavailable, reason: "UNAVAILABLE", retryAfter: retryAfter(resp.Header, now)}
	case resp.StatusCode != http.StatusOK:
		return &fcmAnswer{status: http.StatusUnauthorized, reason: "UNAUTHENTICATED", noToken: true}
	}
	var granted struct {
		Value   string `json:"access_token"`
		Seconds int    `json:"expires_in"`
	}
	if err := json.NewDecoder(io.LimitReader(resp.Body, 16<<10)).Decode(&granted); err != nil || granted.Value == "" || granted.Seconds <= 0 {
		return &fcmAnswer{status: http.StatusServiceUnavailable, reason: "UNAVAILABLE"}
	}
	t.mu.Lock()
	defer t.mu.Unlock()
	t.value, t.issued, t.expiry = granted.Value, now, now.Add(time.Duration(granted.Seconds)*time.Second)
	return nil
}

func signAssertion(c FCMCredential, audience string, now time.Time) (string, error) {
	header, err := json.Marshal(map[string]string{"alg": "RS256", "typ": "JWT", "kid": c.keyID})
	if err != nil {
		return "", err
	}
	claims, err := json.Marshal(map[string]any{
		"iss": c.email, "scope": fcmScope, "aud": audience,
		"iat": now.Unix(), "exp": now.Add(time.Hour).Unix(),
	})
	if err != nil {
		return "", err
	}
	enc := base64.RawURLEncoding
	input := enc.EncodeToString(header) + "." + enc.EncodeToString(claims)
	digest := sha256.Sum256([]byte(input))
	signature, err := rsa.SignPKCS1v15(rand.Reader, c.key, crypto.SHA256, digest[:])
	if err != nil {
		return "", err
	}
	return input + "." + enc.EncodeToString(signature), nil
}
