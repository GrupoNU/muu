package push

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/http/httptrace"
	"net/netip"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/GrupoNU/muu/internal/netguard"
)

const (
	// maxAnswer is how much of a push service's answer is read. Only the code in
	// it is used, and none of it reaches the client that made the subscription.
	maxAnswer = 4 << 10
	// maxRetryAfter is the longest a service can hold a subscription back.
	maxRetryAfter = time.Hour
)

var errNotAllowed = errors.New("push: the host is not in the allow-list")

// newHTTPClient makes the client push requests go through (L2-push §9.2). It
// connects only to hosts of the allow-list, checks every address they resolve
// to each time it connects, and follows no redirect. It ignores the proxy of
// the environment, which would connect somewhere on its behalf unchecked.
func newHTTPClient(allow Allowlist, timeout time.Duration, lookup func(context.Context, string) ([]netip.Addr, error)) *http.Client {
	return &http.Client{
		Timeout: timeout,
		Transport: &http.Transport{
			Proxy: nil,
			DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
				host, port, err := net.SplitHostPort(addr)
				if err != nil {
					return nil, errNotAllowed
				}
				// Again, and not only when the subscription was made: the list may
				// have been shortened since.
				entry, ok := allow.match(host, port)
				if !ok {
					return nil, errNotAllowed
				}
				dialer := netguard.Dialer{Lookup: lookup, Vet: netguard.VetPublic}
				if entry.private {
					dialer.Vet = netguard.VetPrivate
				}
				return dialer.DialContext(ctx, network, addr)
			},
			TLSClientConfig:        &tls.Config{MinVersion: tls.VersionTLS12},
			TLSHandshakeTimeout:    5 * time.Second,
			ForceAttemptHTTP2:      true,
			MaxIdleConnsPerHost:    2,
			IdleConnTimeout:        90 * time.Second,
			MaxResponseHeaderBytes: 16 << 10,
		},
		// Where a push service would send a notification is not its decision.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// answer is what a push service said, or why it said nothing.
type answer struct {
	// status is 0 when there was no answer.
	status int
	// code is the machine-readable code of our relay's problem documents.
	code string
	// retryAfter is 0 when the service did not ask for a wait.
	retryAfter time.Duration
	// failure is a fixed word for the log. Errors of net and net/http name the
	// host and, in net/http's case, quote the whole URL.
	failure string
	// sent is whether the request reached the service, all or in part. If not,
	// it was certainly not taken.
	sent bool
	// everyone means that the service is refusing the notifications of several
	// subscriptions and accepting none: this one is not at fault.
	everyone bool
}

// The codes of our relay that change what is done (L2-push §10.2), and the
// failures that say nothing about the service.
const (
	codeKeyMismatch    = "relay.key_mismatch"
	codeRateLimitedKey = "relay.rate_limited_key"

	failureEncrypt    = "encrypt"
	failureRequest    = "request"
	failureNotAllowed = "not_allowed"
)

func (a answer) accepted() bool { return a.status >= 200 && a.status < 300 }

// refusesUs says that the service does not accept this installation's
// signature. A key that is only wrong for one endpoint is not that.
func (a answer) refusesUs() bool {
	return a.status == http.StatusUnauthorized || a.status == http.StatusForbidden && a.code != codeKeyMismatch
}

// rejects says the fault is in the notification: any refusal without a meaning
// of its own, and what could not even be sent.
func (a answer) rejects() bool {
	if a.everyone {
		return false
	}
	switch a.status {
	case 0:
		return a.failure == failureEncrypt || a.failure == failureRequest
	case http.StatusUnauthorized, http.StatusForbidden, http.StatusNotFound, http.StatusGone, http.StatusTooManyRequests:
		return false
	}
	return !a.accepted() && a.status < 500
}

// verdict is what the answer says about the origin (§8.3).
func (a answer) verdict() verdict {
	switch {
	case a.accepted():
		return originWorks
	case a.status == http.StatusTooManyRequests && a.code == codeRateLimitedKey:
		return originFull
	case a.refusesUs():
		return originFails
	case a.status == http.StatusServiceUnavailable && a.retryAfter > 0:
		// The phone's platform is down, not the service: an outage of Apple's
		// must not pause the Androids.
		return aboutOthers
	case a.status >= 500:
		return originFails
	case a.status == 0 && a.failure != "" && a.failure != failureNotAllowed && !a.rejects():
		return originFails
	case a.rejects() && a.sent:
		return originRefuses
	}
	return aboutOthers
}

// waitOr is the wait the service asked for, or else.
func (a answer) waitOr(otherwise time.Duration) time.Duration {
	if a.retryAfter > 0 {
		return a.retryAfter
	}
	return otherwise
}

// word describes the answer for a log.
func (a answer) word() string {
	if a.status == 0 {
		return a.failure
	}
	return strconv.Itoa(a.status)
}

func (s *Service) post(service string, req *http.Request) answer {
	var sent atomic.Bool
	req = req.WithContext(httptrace.WithClientTrace(req.Context(), &httptrace.ClientTrace{
		WroteHeaderField: func(string, []string) { sent.Store(true) },
		WroteHeaders:     func() { sent.Store(true) },
	}))
	resp, err := s.client.Do(req)
	if err != nil {
		return answer{failure: failureWord(err), sent: sent.Load()}
	}
	defer func() { _ = resp.Body.Close() }()
	s.noteSunset(service, resp.Header)
	body, _ := io.ReadAll(io.LimitReader(resp.Body, maxAnswer))
	a := answer{status: resp.StatusCode, sent: true, retryAfter: retryAfter(resp.Header, s.opts.Now())}
	if !a.accepted() {
		var problem struct {
			Code string `json:"code"`
		}
		_ = json.Unmarshal(body, &problem) // another service's body need not be ours
		a.code = problem.Code
	}
	return a
}

// failureWord names an error without quoting it.
func failureWord(err error) string {
	var (
		dns     *net.DNSError
		cert    *tls.CertificateVerificationError
		timeout net.Error
	)
	switch {
	case errors.Is(err, errNotAllowed):
		return failureNotAllowed
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &timeout) && timeout.Timeout():
		return "timeout"
	case errors.As(err, &dns):
		return "dns"
	case errors.As(err, &cert):
		return "tls"
	default:
		return "network"
	}
}

func retryAfter(h http.Header, now time.Time) time.Duration {
	value := h.Get("Retry-After")
	wait := time.Duration(0)
	if seconds, err := strconv.Atoi(value); err == nil {
		wait = time.Duration(min(max(seconds, 0), int(maxRetryAfter/time.Second))) * time.Second
	} else if at, err := http.ParseTime(value); err == nil {
		wait = at.Sub(now)
	}
	return min(max(0, wait), maxRetryAfter)
}
