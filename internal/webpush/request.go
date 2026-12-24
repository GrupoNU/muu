package webpush

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"time"
)

// Urgency is the RFC 8030 §5.3 urgency of a message.
type Urgency string

// The four urgencies. Everything at UrgencyNormal and above is shown to the
// user; the other two are silent (L2-push P-7).
const (
	UrgencyVeryLow Urgency = "very-low"
	UrgencyLow     Urgency = "low"
	UrgencyNormal  Urgency = "normal"
	UrgencyHigh    Urgency = "high"
)

// Message is one encrypted message and the delivery terms the push service
// needs in the clear.
type Message struct {
	// Body comes from Encrypt.
	Body []byte
	// TTL is how long the service may hold the message for an absent device.
	TTL time.Duration
	// Urgency defaults to UrgencyNormal.
	Urgency Urgency
	// Topic, when set, lets this message replace an undelivered one.
	Topic string
}

// NewRequest builds the RFC 8030 request that delivers m to endpoint.
//
// Neither its errors nor the request's String-able parts are fit for a log: the
// endpoint is a capability, and whoever holds it can address the device.
func NewRequest(ctx context.Context, endpoint string, signer *Signer, m Message) (*http.Request, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" {
		// The parse error quotes its input.
		return nil, errors.New("webpush: the endpoint is not a URL")
	}
	authorization, err := signer.Authorization(u)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewReader(m.Body))
	if err != nil {
		return nil, errors.New("webpush: the endpoint is not usable in a request")
	}
	if m.TTL < 0 {
		return nil, fmt.Errorf("webpush: negative TTL %s", m.TTL)
	}
	req.Header.Set("Authorization", authorization)
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Content-Encoding", "aes128gcm")
	req.Header.Set("TTL", strconv.FormatInt(int64(m.TTL/time.Second), 10))
	urgency := m.Urgency
	if urgency == "" {
		urgency = UrgencyNormal
	}
	req.Header.Set("Urgency", string(urgency))
	if m.Topic != "" {
		req.Header.Set("Topic", m.Topic)
	}
	return req, nil
}
