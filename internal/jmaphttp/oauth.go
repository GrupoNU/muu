package jmaphttp

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/branding"
	"github.com/GrupoNU/muu/internal/oauth"
	"github.com/GrupoNU/muu/internal/session"
	"github.com/GrupoNU/muu/internal/store"
)

// The authorization server for native apps (epic M1;
// docs/specs/L2-device-sessions.md §5.1 to §5.9): metadata per host, client
// registration, the sign-in page (signin.go, signin_page.go), the code it ends
// in, and the session an app gets for it (oauth_token.go), which it uses with a
// proof for each request (device.go). The protocol rules live in
// internal/oauth; this is their HTTP.
//
// # Where it exists
//
// An issuer is a name an app trusts with a password, so the set of them is
// closed: the hosts that declare mail domains in their branding, the host of
// the configured external URL, and the ones the operator lists. On any other
// Host, on a port that is not 443, and with the feature off, every one of these
// routes is the generic 404, byte for byte. The scheme never comes from a
// header: it is https.
//
// # No CORS
//
// The profile is for native apps (§1.2), and whatever a page on another origin
// could read or send here would be an attack on the person signing in. The
// CORS policy of the JMAP routes, even "*", does not reach these.

// PathOAuthStylesheet is the sign-in page's one subresource besides the brand's
// logo. It is a file because the page's policy allows no inline style.
const PathOAuthStylesheet = "/oauth/signin.css"

// maxRegistrationBody bounds a registration; what is accepted of it is 2 KiB.
const maxRegistrationBody = 8 * 1024

// Per client IP. Neither registering nor opening the page writes anything; what
// each uses up is randomness for the sealed value it returns.
const (
	registrationsPerMinute = 30
	pagesPerMinute         = 30
)

// DefaultDevicesPerAccount is how many devices one mailbox may have signed in.
const DefaultDevicesPerAccount = 20

// OAuthStore is the persistence the sign-in needs. *store.Store satisfies it.
type OAuthStore interface {
	CreateOAuthCode(ctx context.Context, c store.OAuthCode) error
	// CountLiveDevices is how many device sessions of an account are alive.
	CountLiveDevices(ctx context.Context, accountID int64, now time.Time) (int, error)

	// GetOAuthCode returns a code whatever its state, or store.ErrNotFound.
	GetOAuthCode(ctx context.Context, hash []byte) (store.OAuthCode, error)
	// ExchangeOAuthCode uses a code up for a session, or changes nothing.
	ExchangeOAuthCode(ctx context.Context, g store.DeviceGrant) (store.Session, error)

	// The two lookups return a device session whatever its state, and
	// store.ErrNotFound for a session of another kind.
	GetDeviceSession(ctx context.Context, tokenHash []byte) (store.Session, error)
	GetDeviceSessionByID(ctx context.Context, id int64) (store.Session, error)
	TouchDevice(ctx context.Context, id int64, now time.Time, ip string) error
	// UpdateDevice has decide say what becomes of a session, and writes it, one
	// decision at a time. ConfirmDevice records that a session's newest access
	// token is in use, and reports whether it still works.
	UpdateDevice(ctx context.Context, id session.DeviceID, now time.Time, decide func(store.Device) (store.DeviceChange, error)) error
	ConfirmDevice(ctx context.Context, tokenHash []byte, now, previousUntil, idleUntil time.Time) (bool, error)
	// EndDevices ends the live device sessions a filter names and returns them.
	EndDevices(ctx context.Context, f store.DeviceFilter, reason string, wipe bool, actor string, now time.Time) ([]int64, error)
	// ListDevices lists the device sessions of one account, live ones first.
	ListDevices(ctx context.Context, accountID int64, now time.Time) ([]store.SessionLine, error)
	// DevicePasswordMarkers lists the markers its live sessions were born under.
	DevicePasswordMarkers(ctx context.Context, accountID int64) ([]string, error)
	// OrderWipe has a device whose session is over erase its mail, and reports
	// whether it is there and has the order.
	OrderWipe(ctx context.Context, accountID int64, id session.DeviceID, actor string, now time.Time) (bool, error)
	// MarkWipeSignaled records the first time a device was told to erase.
	MarkWipeSignaled(ctx context.Context, sessionID int64, now time.Time) error
	RevokeSessions(ctx context.Context, f store.SessionFilter, reason string, wipe bool, now time.Time) (int64, error)
}

// OAuthRecorder counts what the authorization server did. Optional.
type OAuthRecorder interface {
	// IncOAuthAuthorize counts one submitted or refused page; result is one of
	// the OAuthResult constants.
	IncOAuthAuthorize(result string)
	// IncOAuthToken counts one token request, and IncDPoPProof one proof
	// (oauth_token.go has their labels).
	IncOAuthToken(grant, result string)
	IncDPoPProof(where, result string)
	// IncSessionCredentialCheck counts one question about the credentials of a session
	// (sessions_end.go has the labels).
	IncSessionCredentialCheck(what, result string)
	// IncOAuthRefreshReuse counts one session ended because its refresh tokens
	// were copied, by the rule that noticed (oauth_refresh.go).
	IncOAuthRefreshReuse(rule string)
	// IncPairing counts one step of adding a phone by QR (pairing.go).
	IncPairing(result string)
}

// The closed label set of muu_oauth_authorize_total, pinned against
// internal/metrics by a test in cmd/muud.
const (
	OAuthResultOK                 = "ok"
	OAuthResultInvalidCredentials = "invalid_credentials" // #nosec G101 -- a metric label, not a credential
	OAuthResultRateLimited        = "rate_limited"
	OAuthResultAccount            = "account"
	OAuthResultAppPassword        = "app_password"
	OAuthResultUnverifiable       = "unverifiable"
	OAuthResultClientInvalid      = "client_invalid"
	OAuthResultBackend            = "backend"
)

// OAuthConfig configures the authorization server. Nil in Config means there is
// none.
type OAuthConfig struct {
	Store OAuthStore

	// ClientKey and TransactionKey are Keyring.Derive(oauth.ClientKeyLabel) and
	// Keyring.Derive(oauth.TransactionKeyLabel).
	ClientKey      []byte
	TransactionKey []byte

	// Sealer seals what the refresh tokens of a session are derived from.
	Sealer Sealer

	// AccessTTL is how long an access token lasts; zero means DefaultAccessTTL.
	AccessTTL time.Duration

	// Standing says what became of the credentials a session was born from. Nil —
	// no Mailcow API key — is never knowing.
	Standing CredentialStanding
	// KeepOnPasswordChange leaves sessions open when the mailbox password changes
	// (MUU_SESSIONS_REVOKE_ON_PASSWORD_CHANGE=0).
	KeepOnPasswordChange bool
	// AppPasswordGrace is how long a session tied to an app password goes on
	// being refreshed while nobody can say whether that still holds. Zero means
	// DefaultAppPasswordGrace.
	AppPasswordGrace time.Duration

	// DeviceIdle is how long a session lives without a refresh (zero means
	// store.DefaultDeviceIdle), and DeviceMax how long at all (zero means no
	// limit).
	DeviceIdle time.Duration
	DeviceMax  time.Duration

	// ClockDoubtful reports that the clock may be wrong by days. Meanwhile no
	// session is told that it ran out. Nil is never.
	ClockDoubtful func() bool

	// RecordIP keeps the address each device was created from and last seen at.
	RecordIP bool

	// Hosts are issuers besides the ones a brand declares and the external
	// URL's (MUU_OAUTH_HOSTS).
	Hosts []string

	// Classifier examines the secret between the two LOGINs. Nil — no Mailcow
	// API key — makes every sign-in unverifiable.
	Classifier SecretExaminer

	// LimitUnverified gives an unverifiable secret a limited session instead of
	// none (MUU_OAUTH_UNVERIFIED_SIGNIN=limited).
	LimitUnverified bool

	// DevicesPerAccount: zero means the default.
	DevicesPerAccount int

	// AllowLoopback accepts apps that receive their answer on the person's own
	// machine (oauth.ClientPolicy).
	AllowLoopback bool

	// AllowHTTP makes the issuer http, on whatever port the request names.
	// Development only.
	AllowHTTP bool

	// Discovery answers whether a domain signs in at a host (discovery.go). Nil
	// means it does not (MUU_DISCOVERY=0).
	Discovery *DiscoveryConfig

	// Pairing lets a phone be added from the webmail with a QR code (MUU_PAIRING). It
	// needs Classifier. PairingAudit records it; optional.
	Pairing      bool
	PairingAudit PairingAuditor

	// Notices tells the other devices of a mailbox about a new one. Nil — no
	// server push — tells nobody.
	Notices session.NoticeSink
	// NewDevice is called after a device session began, for whoever has to write
	// to its owner. Optional; it must not block.
	NewDevice func()

	// Recorder is optional.
	Recorder OAuthRecorder

	now        func() time.Time
	ownSchemes []string
}

// oauthAPI is the assembled feature; a nil one is the feature off.
type oauthAPI struct {
	store        OAuthStore
	clients      *oauth.Clients
	transactions *oauth.Transactions
	hosts        map[string]bool
	allowHTTP    bool
	registration *ipRateLimiter
	pages        *ipRateLimiter
	discoveries  *ipRateLimiter
	discovery    *DiscoveryConfig
	signin       *appSignin
	brands       signinBrands
	recorder     OAuthRecorder
	branding     *brandingStore

	// The token endpoint and the DPoP scheme. Their nonces differ: one is only
	// good where it was given (RFC 9449 §9).
	sealer         Sealer
	accessTTL      time.Duration
	idle           time.Duration
	maxLife        time.Duration
	recordIP       bool
	doubtful       func() bool
	standing       CredentialStanding
	keepOnChange   bool
	grace          time.Duration
	unanswered     unanswered
	notices        session.NoticeSink
	newDevice      func()
	pairings       *oauth.Pairings // nil without pairing
	pairingRate    *ipRateLimiter
	pairingAudit   PairingAuditor
	tokenRequests  *ipRateLimiter
	unknownTokens  *ipRateLimiter
	refreshes      *ipRateLimiter
	tokenNonces    *oauth.Nonces
	resourceNonces *oauth.Nonces
	tokenProofs    *oauth.Replays
	resourceProofs *oauth.Replays

	log *slog.Logger
	now func() time.Time
}

func newOAuthAPI(cfg *Config, auth *Authenticator, brands *brandingStore) (*oauthAPI, error) {
	c := cfg.OAuth
	if c == nil {
		return nil, nil //nolint:nilnil // "no such feature" is the default, not an error
	}
	if c.Store == nil || c.Sealer == nil {
		return nil, errors.New("jmaphttp: OAuthConfig requires a Store and a Sealer")
	}
	if len(cfg.TrustedProxies) == 0 || auth.failureShare == nil {
		return nil, errors.New("MUU_OAUTH=1 needs MUU_TRUSTED_PROXIES, the network of the reverse proxy in front " +
			"of muud (deploy/README.md section 6.4). Without it every visitor looks like the same address, and " +
			"twenty wrong passwords from anyone would keep everybody from signing in")
	}
	ownSchemes := c.ownSchemes
	if ownSchemes == nil {
		ownSchemes = oauth.OwnSchemes()
	}
	clients, err := oauth.NewClients(c.ClientKey, oauth.ClientPolicy{
		OwnSchemes: ownSchemes, Loopback: c.AllowLoopback,
	})
	if err != nil {
		return nil, err
	}
	transactions, err := oauth.NewTransactions(c.TransactionKey)
	if err != nil {
		return nil, err
	}
	tokenNonces, err := oauth.NewNonces()
	if err != nil {
		return nil, err
	}
	resourceNonces, err := oauth.NewNonces()
	if err != nil {
		return nil, err
	}
	now := c.now
	if now == nil {
		now = time.Now
	}
	orDefault := func(d, otherwise time.Duration) time.Duration {
		if d <= 0 {
			return otherwise
		}
		return d
	}
	doubtful := c.ClockDoubtful
	if doubtful == nil {
		doubtful = func() bool { return false }
	}
	notices := c.Notices
	if notices == nil {
		notices = session.NopNoticeSink{}
	}
	o := &oauthAPI{
		notices:        notices,
		newDevice:      c.NewDevice,
		pairingRate:    newIPRateLimiter(pairingsPerHour, time.Hour, now),
		pairingAudit:   c.PairingAudit,
		sealer:         c.Sealer,
		accessTTL:      orDefault(c.AccessTTL, DefaultAccessTTL),
		idle:           orDefault(c.DeviceIdle, store.DefaultDeviceIdle),
		maxLife:        c.DeviceMax,
		recordIP:       c.RecordIP,
		doubtful:       doubtful,
		standing:       c.Standing,
		keepOnChange:   c.KeepOnPasswordChange,
		grace:          orDefault(c.AppPasswordGrace, DefaultAppPasswordGrace),
		tokenRequests:  newIPRateLimiter(tokenRequestsPerMinute, time.Minute, now),
		unknownTokens:  newIPRateLimiter(unknownTokensPerMinute, time.Minute, now),
		refreshes:      newIPRateLimiter(refreshesPerMinute, time.Minute, now),
		tokenNonces:    tokenNonces,
		resourceNonces: resourceNonces,
		tokenProofs:    oauth.NewReplays(),
		resourceProofs: oauth.NewReplays(),

		store:        c.Store,
		clients:      clients,
		transactions: transactions,
		hosts:        make(map[string]bool),
		allowHTTP:    c.AllowHTTP,
		registration: newIPRateLimiter(registrationsPerMinute, time.Minute, now),
		pages:        newIPRateLimiter(pagesPerMinute, time.Minute, now),
		discoveries:  newIPRateLimiter(discoveriesPerMinute, time.Minute, now),
		discovery:    c.Discovery,
		signin:       newAppSignin(c, auth, now),
		recorder:     c.Recorder,
		branding:     brands,
		log:          cfg.Logger,
		now:          now,
	}
	if c.Pairing && c.Classifier != nil {
		o.pairings = oauth.NewPairings()
	}
	for _, h := range c.Hosts {
		if branding.NormalizeHost(h) != h {
			return nil, fmt.Errorf("MUU_OAUTH_HOSTS: %q is not a host name (lower case, no scheme, no port)", h)
		}
		o.hosts[h] = true
	}
	if cfg.BaseURL != "" {
		if host, why := issuerHost(cfg.BaseURL, c.AllowHTTP); why == "" {
			o.hosts[host] = true
		} else {
			cfg.Logger.Warn("oauth: apps cannot sign in at MUU_JMAP_EXTERNAL_URL", "url", cfg.BaseURL, "reason", why)
		}
	}
	if c.AllowHTTP {
		cfg.Logger.Warn("oauth: MUU_OAUTH_ALLOW_HTTP is on: passwords and codes travel in clear. Development only")
	}
	o.logConfiguration(c)
	return o, nil
}

// issuerHost is the host of a configured URL that an app could use, or why it
// could not.
func issuerHost(raw string, allowHTTP bool) (host, why string) {
	u, err := url.Parse(raw)
	if err != nil || branding.NormalizeHost(u.Host) == "" {
		return "", "it is not a URL with a host name"
	}
	if !allowHTTP {
		if u.Scheme != "https" {
			return "", "it is not https"
		}
		if p := u.Port(); p != "" && p != "443" {
			return "", "only port 443 is supported"
		}
	}
	return branding.NormalizeHost(u.Host), ""
}

func (o *oauthAPI) logConfiguration(c *OAuthConfig) {
	issuers := o.branding.hostBinding().Hosts()
	for h := range o.hosts {
		if !slices.Contains(issuers, h) {
			issuers = append(issuers, h)
		}
	}
	slices.Sort(issuers)
	attrs := []any{"issuers", strings.Join(issuers, ","), "classifier", c.Classifier != nil,
		"discovery", c.Discovery != nil}
	switch {
	case len(issuers) == 0:
		o.log.Warn("oauth: on, but no host is an issuer, so no app can sign in",
			"fix", "MUU_OAUTH_HOSTS, MUU_JMAP_EXTERNAL_URL or a brand that declares its domains")
	case c.Classifier != nil:
		o.log.Info("oauth: apps can sign in", attrs...)
	case c.LimitUnverified:
		o.log.Warn("oauth: apps can sign in, but without a Mailcow API key the kind of secret cannot be told: "+
			"every session is limited, and none ends when the mailbox password changes", attrs...)
	default:
		o.log.Warn("oauth: without a Mailcow API key no app can sign in; "+
			"MUU_OAUTH_UNVERIFIED_SIGNIN=limited allows limited sessions", attrs...)
	}
}

// issuer is the issuer identifier a request was addressed to, or "" when its
// host is not one. The only thing read from the request is Host, and only to
// look it up.
func (o *oauthAPI) issuer(r *http.Request) string {
	if o == nil {
		return ""
	}
	host := branding.NormalizeHost(r.Host)
	if host == "" || !o.hosts[host] && !o.branding.hostBinding().Declares(host) {
		return ""
	}
	if o.allowHTTP {
		return "http://" + strings.ToLower(r.Host)
	}
	if _, port, err := net.SplitHostPort(r.Host); err == nil && port != "" && port != "443" {
		return ""
	}
	return "https://" + host
}

// oauthRoute serves h only where there is an issuer.
func (s *Server) oauthRoute(h func(w http.ResponseWriter, r *http.Request, issuer string)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		issuer := s.oauth.issuer(r)
		if issuer == "" {
			writeGenericProblem(w, http.StatusNotFound, "not found")
			return
		}
		h(w, r, issuer)
	}
}

// isOAuthPath reports whether a path belongs to the authorization server, for
// the CORS middleware, which runs before a route is chosen.
func isOAuthPath(path string) bool {
	return strings.HasPrefix(path, "/oauth/") || strings.HasPrefix(path, "/.well-known/oauth-")
}

func (s *Server) handleOAuthServerMetadata(w http.ResponseWriter, _ *http.Request, issuer string) {
	doc := oauth.NewServerMetadata(issuer)
	if s.oauth.discovery != nil {
		doc.DiscoveryEndpoint = issuer + oauth.PathDiscovery
	}
	if s.oauth.pairings != nil {
		doc.PairingEndpoint = issuer + oauth.PathPairingClaim
		doc.GrantTypes = append(doc.GrantTypes, oauth.GrantPairing)
	}
	writeOAuthMetadata(w, doc)
}

func (s *Server) handleOAuthResourceMetadata(w http.ResponseWriter, r *http.Request, issuer string) {
	doc, _ := s.branding.resolve(resolveBrandingHost(r.Host))
	writeOAuthMetadata(w, oauth.NewResourceMetadata(issuer, doc.Name))
}

func writeOAuthMetadata(w http.ResponseWriter, doc any) {
	h := w.Header()
	h.Set("Cache-Control", "no-store")
	h.Add("Vary", "Host")
	h.Set("X-Content-Type-Options", "nosniff")
	writeJSON(w, http.StatusOK, doc)
}

// handleOAuthRegister serves POST /oauth/register (RFC 7591 §3, profile §4).
func (s *Server) handleOAuthRegister(w http.ResponseWriter, r *http.Request, _ string) {
	if ok, wait := s.oauth.registration.take(clientNetwork(r)); !ok {
		w.Header().Set("Retry-After", retryAfter(wait))
		writeOAuthError(w, http.StatusTooManyRequests, "rate_limited", "rate_limited", "too many registrations; retry later")
		return
	}
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		writeOAuthError(w, http.StatusBadRequest, oauth.ErrInvalidClientMetadata, oauth.CodeMetadataInvalid,
			"the Content-Type must be application/json")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRegistrationBody))
	if err != nil {
		writeOAuthError(w, http.StatusBadRequest, oauth.ErrInvalidClientMetadata, oauth.CodeMetadataInvalid,
			"the body could not be read, or is too long")
		return
	}
	brand := s.oauth.brands.of(resolveBrandingHost(r.Host), s.branding)
	c, id, err := s.oauth.clients.Register(body, brand.Name, brand.short)
	if refused := (*oauth.RegistrationError)(nil); errors.As(err, &refused) {
		writeOAuthError(w, http.StatusBadRequest, refused.Code, refused.MuuCode, refused.Description)
		return
	}
	if err != nil {
		s.log.Error("oauth: a registration could not be sealed", "error", err)
		writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable", "backend_unavailable", "retry later")
		return
	}

	// RFC 7591 §3.2.1: everything that was registered, as it was accepted.
	// There is no client_secret, and must not be (profile §4.4).
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, http.StatusCreated, struct {
		ClientID        string   `json:"client_id"`
		IssuedAt        int64    `json:"client_id_issued_at"`
		Name            string   `json:"client_name"`
		RedirectURIs    []string `json:"redirect_uris"`
		AuthMethod      string   `json:"token_endpoint_auth_method"`
		GrantTypes      []string `json:"grant_types"`
		ResponseTypes   []string `json:"response_types"`
		Scope           string   `json:"scope"`
		DPoP            bool     `json:"dpop_bound_access_tokens"`
		SoftwareID      string   `json:"software_id,omitempty"`
		SoftwareVersion string   `json:"software_version,omitempty"`
		ClientURI       string   `json:"client_uri,omitempty"`
		TOSURI          string   `json:"tos_uri,omitempty"`
		PolicyURI       string   `json:"policy_uri,omitempty"`
	}{
		id, s.oauth.now().Unix(), c.Name, c.RedirectURIs, "none",
		[]string{"authorization_code", "refresh_token"}, []string{"code"},
		strings.Join(c.Scopes, " "), true,
		c.SoftwareID, c.SoftwareVersion, c.ClientURI, c.TOSURI, c.PolicyURI,
	})
}

// writeOAuthError writes an OAuth error body (RFC 6749 §5.2, RFC 7591 §3.2.2)
// with Muu's stable code beside the standard one (spec §6.2).
func writeOAuthError(w http.ResponseWriter, status int, code, muuCode, description string) {
	w.Header().Set("Cache-Control", "no-store")
	writeJSON(w, status, map[string]string{"error": code, "muu_code": muuCode, "error_description": description})
}

// retryAfter renders a wait as Retry-After seconds, never zero.
func retryAfter(wait time.Duration) string {
	return fmt.Sprint(max(1, int((wait+time.Second-1)/time.Second)))
}

// resourceChallenge adds the DPoP challenge to a 401 of the session resource,
// beside the Basic one: how an app that only knows the address of the server
// finds its metadata (profile §2.1).
//
// Only there, although the profile asks it of every resource endpoint: RFC
// 9728 §3.3 makes a client refuse metadata whose resource is not the URL it
// asked, and /.well-known/jmap is the only URL this one describes.
func (s *Server) resourceChallenge(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if issuer := s.oauth.issuer(r); issuer != "" {
			w = &challengeWriter{ResponseWriter: w, challenge: oauth.ResourceChallenge(issuer)}
		}
		next(w, r)
	}
}

type challengeWriter struct {
	http.ResponseWriter
	challenge string
}

func (c *challengeWriter) WriteHeader(status int) {
	if status == http.StatusUnauthorized {
		have := c.Header()["Www-Authenticate"]
		if i := len(have) - 1; i >= 0 && strings.HasPrefix(have[i], "DPoP ") {
			// An app was refused and told why (device.go). One challenge for each
			// scheme: the rest of this one goes into it.
			_, where, _ := strings.Cut(c.challenge, "resource_metadata=")
			have[i] += ", resource_metadata=" + where
		} else {
			c.Header().Add("WWW-Authenticate", c.challenge)
		}
	}
	c.ResponseWriter.WriteHeader(status)
}
