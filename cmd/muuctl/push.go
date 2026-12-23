package main

import (
	"context"
	"crypto/ecdsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/mail"
	"net/url"
	"os"
	"time"

	"github.com/GrupoNU/muu/internal/webpush"
)

// pushCommand groups the notification commands. Only the probe exists so far:
// it needs no store and no daemon, which is the point — it proves the path from
// here to a phone before anything else is built on it.
func pushCommand(ctx context.Context, e *env, args []string) error {
	if len(args) == 0 {
		return usageErrorf("push needs a subcommand (want probe)")
	}
	switch args[0] {
	case "probe":
		return pushProbe(ctx, e, args[1:])
	default:
		return usageErrorf("unknown push subcommand %q (want probe)", args[0])
	}
}

// probeSubscription is the push subscription a test app shows.
type probeSubscription struct {
	Endpoint string `json:"endpoint"`
	P256DH   string `json:"p256dh"`
	Auth     string `json:"auth"`
}

const (
	probeTimeout     = 15 * time.Second
	probeAlertTTL    = 48 * time.Hour
	probeSilentTTL   = 24 * time.Hour
	probeMaxResponse = 4 << 10
	probeAccountID   = "probe"
)

func pushProbe(ctx context.Context, e *env, args []string) error {
	fs := flag.NewFlagSet("push probe", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	var sub probeSubscription
	fs.StringVar(&sub.Endpoint, "endpoint", "", "push endpoint the device registered")
	fs.StringVar(&sub.P256DH, "p256dh", "", "the device's public key, base64url")
	fs.StringVar(&sub.Auth, "auth", "", "the device's authentication secret, base64url")
	subFile := fs.String("subscription", "", `read endpoint, p256dh and auth from a JSON file ("-" for stdin)`)
	keyFile := fs.String("vapid-key-file", "", "file holding the P-256 key that signs the request (required)")
	initKey := fs.Bool("init", false, "create -vapid-key-file, print its public key and stop")
	from := fs.String("from", "Muu <muu@example.com>", "sender the notification shows")
	subject := fs.String("subject", "Test notification", "subject the notification shows")
	silent := fs.Bool("silent", false, "send a silent counter update instead of a visible notification")
	fs.Usage = func() {
		out(e.stderr, `Usage:
  muuctl push probe -vapid-key-file FILE -init
  muuctl push probe -vapid-key-file FILE -endpoint URL -p256dh KEY -auth SECRET
  muuctl push probe -vapid-key-file FILE -subscription FILE

Encrypts one test notification and sends it to a push endpoint. It uses no
database, no account and no real mail. The first form makes the signing key and
prints the public half, which the device must register its endpoint with.

The endpoint and the auth secret address one device: treat them as private, and
prefer -subscription on a shared host, where arguments are visible in ps.

`)
		fs.PrintDefaults()
	}
	if err := fs.Parse(args); err != nil {
		return errUsage
	}
	switch {
	case fs.NArg() != 0:
		return usageErrorf("push probe takes no arguments")
	case *keyFile == "":
		return usageErrorf("push probe needs -vapid-key-file")
	case *initKey:
		return createProbeKey(e, *keyFile)
	}

	if *subFile != "" {
		if sub != (probeSubscription{}) {
			return usageErrorf("-subscription replaces -endpoint, -p256dh and -auth; use one or the other")
		}
		if err := readProbeSubscription(e, *subFile, &sub); err != nil {
			return err
		}
	}
	if sub.Endpoint == "" || sub.P256DH == "" || sub.Auth == "" {
		return usageErrorf("push probe needs an endpoint, a p256dh key and an auth secret")
	}
	target, err := checkProbeEndpoint(sub.Endpoint)
	if err != nil {
		return err
	}
	to, err := webpush.ParseRecipient(sub.P256DH, sub.Auth)
	if err != nil {
		return err
	}
	key, err := loadProbeKey(*keyFile)
	if err != nil {
		return err
	}
	signer, err := webpush.NewSigner(key)
	if err != nil {
		return err
	}

	message := webpush.Message{TTL: probeAlertTTL, Urgency: webpush.UrgencyHigh}
	var plaintext []byte
	if *silent {
		message.TTL, message.Urgency = probeSilentTTL, webpush.UrgencyLow
		plaintext, err = probeCount(time.Now())
	} else {
		plaintext, err = probeEmail(time.Now(), *from, *subject)
	}
	if err != nil {
		return err
	}
	if message.Body, err = webpush.Encrypt(plaintext, to); err != nil {
		return err
	}
	return sendProbe(ctx, e, target, sub.Endpoint, signer, message)
}

// checkProbeEndpoint accepts https, and plain http only to this machine, where
// a relay under development listens.
func checkProbeEndpoint(endpoint string) (*url.URL, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Host == "" {
		return nil, usageErrorf("the endpoint is not a URL")
	}
	if u.Scheme == "https" {
		return u, nil
	}
	ip := net.ParseIP(u.Hostname())
	if u.Scheme == "http" && (u.Hostname() == "localhost" || (ip != nil && ip.IsLoopback())) {
		return u, nil
	}
	return nil, usageErrorf("the endpoint must be https")
}

func sendProbe(ctx context.Context, e *env, target *url.URL, endpoint string, signer *webpush.Signer, m webpush.Message) error {
	ctx, cancel := context.WithTimeout(ctx, probeTimeout)
	defer cancel()
	req, err := webpush.NewRequest(ctx, endpoint, signer, m)
	if err != nil {
		return err
	}
	client := &http.Client{
		Transport: &http.Transport{
			Proxy:             http.ProxyFromEnvironment,
			ForceAttemptHTTP2: true,
			TLSClientConfig:   &tls.Config{MinVersion: tls.VersionTLS12},
		},
		// A push service has no business moving a capability somewhere else.
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
	defer client.CloseIdleConnections()

	start := time.Now()
	resp, err := client.Do(req)
	if err != nil {
		// url.Error prints the whole endpoint; its cause does not.
		var urlErr *url.Error
		if errors.As(err, &urlErr) {
			err = urlErr.Err
		}
		return fmt.Errorf("reaching %s: %w", target.Host, err)
	}
	defer func() { _ = resp.Body.Close() }()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, probeMaxResponse))
	elapsed := time.Since(start).Round(time.Millisecond)

	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		outf(e.stdout, "accepted by %s: %d in %s (%d encrypted bytes)\n",
			target.Host, resp.StatusCode, elapsed, len(m.Body))
		return nil
	}
	var problem struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(body, &problem) // another service's body need not be ours
	detail := ""
	if problem.Code != "" {
		detail = fmt.Sprintf(" (%.64q)", problem.Code)
	}
	if after := resp.Header.Get("Retry-After"); after != "" {
		detail += fmt.Sprintf(", retry after %.32q", after)
	}
	return fmt.Errorf("%s refused the notification: %d%s", target.Host, resp.StatusCode, detail)
}

// probeEmail is an EmailPush object (L2-push §6.4) about a message that does
// not exist.
func probeEmail(now time.Time, from, subject string) ([]byte, error) {
	sender, err := mail.ParseAddress(from)
	if err != nil {
		return nil, usageErrorf("-from must look like \"Name <user@example.com>\"")
	}
	stamp := now.UTC().Format(time.RFC3339)
	id := fmt.Sprintf("probe-%d", now.UnixMilli())
	return json.Marshal(map[string]any{
		"@type":     "EmailPush",
		"accountId": probeAccountID,
		"state":     id,
		"emailCount": map[string]any{
			"@type": "EmailCount", "accountId": probeAccountID, "count": 1, "updated": stamp,
		},
		"emails": []any{map[string]any{
			"id": id, "threadId": id,
			"mailboxIds": map[string]bool{"inbox": true},
			"receivedAt": stamp,
			"from":       []any{map[string]string{"name": sender.Name, "email": sender.Address}},
			"subject":    subject,
			"keywords":   map[string]bool{},
		}},
		// Grows with time, so that an app which discards repeats (§6.9) shows
		// every probe.
		"muu:seq":     now.UnixMilli(),
		"muu:omitted": 0,
	})
}

// probeCount is the silent snapshot of §6.4: nothing unread, nothing live, so
// an app that honors it clears the probe's notifications.
func probeCount(now time.Time) ([]byte, error) {
	return json.Marshal(map[string]any{
		"@type": "EmailCount", "accountId": probeAccountID, "count": 0,
		"updated":  now.UTC().Format(time.RFC3339Nano),
		"muu:live": []string{}, "muu:liveTruncated": false,
	})
}

func readProbeSubscription(e *env, path string, into *probeSubscription) error {
	r := e.stdin
	if path != "-" {
		f, err := os.Open(path) //nolint:gosec // the operator names the file
		if err != nil {
			return fmt.Errorf("reading the subscription: %w", err)
		}
		defer func() { _ = f.Close() }()
		r = f
	}
	if err := json.NewDecoder(io.LimitReader(r, 64<<10)).Decode(into); err != nil {
		return usageErrorf("the subscription is not a JSON object with endpoint, p256dh and auth")
	}
	return nil
}

const probeKeyPEMType = "PRIVATE KEY"

// createProbeKey writes a new signing key, never over an existing file: devices
// register against one key, and replacing it strands them.
func createProbeKey(e *env, path string) error {
	key, err := webpush.GenerateKey()
	if err != nil {
		return err
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return fmt.Errorf("encoding the VAPID key: %w", err)
	}
	signer, err := webpush.NewSigner(key)
	if err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600) //nolint:gosec // the operator names the file
	if err != nil {
		return fmt.Errorf("creating the VAPID key file: %w", err)
	}
	err = pem.Encode(f, &pem.Block{Type: probeKeyPEMType, Bytes: der})
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return fmt.Errorf("writing the VAPID key file: %w", err)
	}
	outln(e.stdout, signer.PublicKey())
	outln(e.stderr, "This is the public key. The device registers its endpoint with it (vapidKey).")
	return nil
}

func loadProbeKey(path string) (*ecdsa.PrivateKey, error) {
	raw, err := os.ReadFile(path) //nolint:gosec // the operator names the file
	if err != nil {
		return nil, fmt.Errorf("reading the VAPID key: %w", err)
	}
	block, _ := pem.Decode(raw)
	if block == nil || block.Type != probeKeyPEMType {
		return nil, errors.New("the VAPID key file is not a PEM private key (make one with -init)")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, errors.New("the VAPID key file does not hold a PKCS#8 key")
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, errors.New("the VAPID key is not an elliptic curve key")
	}
	return key, nil
}
