package oauth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"net/url"
	"slices"
	"sync"
	"time"
)

// Pairing a phone by a QR code (docs/specs/L2-device-sessions.md §5.17).
//
// The webmail shows the code and the phone reads it. That gives the phone nothing
// yet: it claims the code with its key, shows a number, and the person types that
// number in the webmail. Whoever photographed the code can claim it too, and then
// it is worth nothing to either.
//
// It all lasts two minutes and lives in memory: muud is one process, and after a
// restart the person makes another code. What comes of it, an approved sign-in, is a
// row like the ones of the sign-in page.

// GrantPairing is the grant type a paired phone asks for its session with.
const GrantPairing = "https://github.com/GrupoNU/muu/ns/grant/pairing"

// What a phone that asks too early, too often or too late is told (RFC 8628 §3.5).
const (
	ErrAuthorizationPending = "authorization_pending"
	ErrSlowDown             = "slow_down"
	ErrExpiredToken         = "expired_token"

	CodePairingDenied  = "pairing_denied"
	CodePairingExpired = "pairing_expired"
)

const (
	// PairingTTL is what a code lasts, from the moment it is shown. Claiming it does
	// not make it longer.
	PairingTTL = 2 * time.Minute
	// PairingInterval is how often the phone may ask.
	PairingInterval = 2 * time.Second
	// pairingMemory is how long the end of one is remembered, to say why.
	pairingMemory = 10 * time.Minute
	// slowerBy is what each hurry adds to the interval (RFC 8628 §3.5).
	slowerBy = 5 * time.Second
)

// PairingState is where a pairing is.
type PairingState string

// The states of a pairing, as the webmail reads them.
const (
	PairingWaiting  PairingState = "waiting"
	PairingClaimed  PairingState = "claimed"
	PairingApproved PairingState = "approved"
	PairingDenied   PairingState = "denied"
	PairingExpired  PairingState = "expired"
)

// Claim is a phone that read a code.
type Claim struct {
	ClientHash []byte
	ClientName string
	// OwnScheme is that it answers at the address of Muu's own app (Clients.OwnScheme).
	OwnScheme      bool
	Scopes         []string
	CodeChallenge  string
	DPoPThumbprint string
	DeviceName     string
	DevicePlatform string
}

// Pairing is one, as it is at a moment.
type Pairing struct {
	ID        string
	AccountID int64
	Host      string
	CodeHash  []byte
	State     PairingState
	Claim     Claim
	Expires   time.Time
}

type pairing struct {
	Pairing
	match    string
	asked    time.Time
	interval time.Duration
}

// Pairings are the ones going on. Safe for concurrent use.
type Pairings struct {
	mu     sync.Mutex
	byID   map[string]*pairing
	byCode map[[sha256.Size]byte]*pairing
}

// NewPairings makes an empty set.
func NewPairings() *Pairings {
	return &Pairings{byID: map[string]*pairing{}, byCode: map[[sha256.Size]byte]*pairing{}}
}

// Errors of a pairing.
var (
	ErrNoPairing     = errors.New("there is no such pairing")
	ErrPairingDenied = errors.New("the pairing was denied")
	ErrPairingLate   = errors.New("the pairing expired")
	ErrNotClaimed    = errors.New("no phone has claimed the pairing yet")
)

// Begin makes the code of a mailbox, which takes the place of any other it had, and
// returns it. Only its hash is kept.
func (p *Pairings) Begin(accountID int64, host string, now time.Time) (Pairing, string, error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return Pairing{}, "", fmt.Errorf("oauth: generating a pairing: %w", err)
	}
	id, code := "pr_"+b64.EncodeToString(raw[:16]), b64.EncodeToString(raw[16:])
	hash := CodeHash(code)
	entry := &pairing{interval: PairingInterval, Pairing: Pairing{
		ID: id, AccountID: accountID, Host: host, CodeHash: hash, State: PairingWaiting, Expires: now.Add(PairingTTL),
	}}

	p.mu.Lock()
	defer p.mu.Unlock()
	for _, old := range p.byID {
		p.settle(old, now)
		switch {
		case now.Sub(old.Expires) > pairingMemory:
			delete(p.byID, old.ID)
			delete(p.byCode, [sha256.Size]byte(old.CodeHash))
		case old.AccountID == accountID && (old.State == PairingWaiting || old.State == PairingClaimed):
			old.State = PairingDenied
		}
	}
	p.byID[id], p.byCode[[sha256.Size]byte(hash)] = entry, entry
	return entry.Pairing, code, nil
}

// settle notices that one ran out of time.
func (p *Pairings) settle(e *pairing, now time.Time) {
	if (e.State == PairingWaiting || e.State == PairingClaimed) && !e.Expires.After(now) {
		e.State = PairingExpired
	}
}

func (p *Pairings) find(e *pairing, now time.Time) error {
	if e == nil {
		return ErrNoPairing
	}
	p.settle(e, now)
	switch e.State {
	case PairingDenied:
		return ErrPairingDenied
	case PairingExpired:
		return ErrPairingLate
	default:
		return nil
	}
}

// Claim records the phone that read a code on a host, and returns the number it has
// to show. The first one wins until there is a second: then somebody else has the
// code too, nobody can tell which of the two is the person's, and it is over for
// both. The same phone may ask again, if it lost the answer.
func (p *Pairings) Claim(code, host string, c Claim, now time.Time) (match string, left time.Duration, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	e := p.byCode[[sha256.Size]byte(CodeHash(code))]
	if e != nil && e.Host != host {
		e = nil
	}
	if err := p.find(e, now); err != nil {
		return "", 0, err
	}
	switch e.State {
	case PairingWaiting:
		n, err := rand.Int(rand.Reader, big.NewInt(100))
		if err != nil {
			return "", 0, fmt.Errorf("oauth: generating a number: %w", err)
		}
		e.State, e.Claim, e.match = PairingClaimed, c, fmt.Sprintf("%02d", n)
	case PairingClaimed:
		if e.Claim.DPoPThumbprint != c.DPoPThumbprint || e.Claim.CodeChallenge != c.CodeChallenge {
			e.State = PairingDenied
			return "", 0, ErrPairingDenied
		}
	default:
		return "", 0, ErrPairingDenied // approved, and not for this one
	}
	return e.match, e.Expires.Sub(now), nil
}

// Of returns one of a mailbox.
func (p *Pairings) Of(id string, accountID int64, now time.Time) (Pairing, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	e := p.byID[id]
	if e == nil || e.AccountID != accountID {
		return Pairing{}, ErrNoPairing
	}
	p.settle(e, now)
	return e.Pairing, nil
}

// Match checks the number that the person typed. There is one try: a wrong number
// ends it. A right one changes nothing yet (Approve).
func (p *Pairings) Match(id string, accountID int64, number string, now time.Time) (Pairing, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	e := p.byID[id]
	if e == nil || e.AccountID != accountID {
		return Pairing{}, ErrNoPairing
	}
	if err := p.find(e, now); err != nil {
		return e.Pairing, err
	}
	if e.State == PairingApproved {
		return e.Pairing, nil
	}
	if e.State != PairingClaimed || subtle.ConstantTimeCompare([]byte(e.match), []byte(number)) != 1 {
		e.State = PairingDenied
		return e.Pairing, ErrPairingDenied
	}
	return e.Pairing, nil
}

// Approve lets the phone that claimed one in, unless something happened to it since
// the number was checked. It reports whether it did.
func (p *Pairings) Approve(id string, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	e := p.byID[id]
	if p.find(e, now) != nil || e.State != PairingClaimed {
		return false
	}
	e.State = PairingApproved
	return true
}

// Deny ends one.
func (p *Pairings) Deny(id string) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if e := p.byID[id]; e != nil {
		e.State = PairingDenied
	}
}

// Ask is a phone asking whether it was let in. It returns the one it claimed, and
// whether it asks too often. ErrNoPairing is also for a phone that is not the one:
// it is told no more than that.
func (p *Pairings) Ask(code, thumbprint string, now time.Time) (got Pairing, hurried bool, err error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	e := p.byCode[[sha256.Size]byte(CodeHash(code))]
	if e == nil || e.Claim.DPoPThumbprint == "" || e.Claim.DPoPThumbprint != thumbprint {
		return Pairing{}, false, ErrNoPairing
	}
	// Half a second is the network's.
	if e.State == PairingClaimed && !e.asked.IsZero() && now.Sub(e.asked) < e.interval-500*time.Millisecond {
		hurried = true
		e.interval += slowerBy
	}
	e.asked = now
	return e.Pairing, hurried, p.find(e, now)
}

// PairingClaim is the body of a claim.
type PairingClaim struct {
	Code string
	Claim
}

// ParseClaim validates the body of POST /oauth/pairing/claim. The scopes are the ones
// the app registered: the person is asked about the phone, and not about them. A
// refusal is a *TokenError.
func ParseClaim(body []byte, clients *Clients) (PairingClaim, error) {
	var in struct {
		Code      string `json:"code"`
		ClientID  string `json:"client_id"`
		Challenge string `json:"code_challenge"`
		Name      string `json:"device_name"`
		Platform  string `json:"device_platform"`
	}
	if err := json.Unmarshal(body, &in); err != nil {
		return PairingClaim{}, malformed("the body must be a JSON object")
	}
	if in.Code == "" || in.ClientID == "" || !isSHA256(in.Challenge) {
		return PairingClaim{}, malformed("code, client_id and an S256 code_challenge are required")
	}
	client, err := clients.Open(in.ClientID)
	if err != nil {
		return PairingClaim{}, unknownClient()
	}
	hash, err := client.Hash()
	if err != nil {
		return PairingClaim{}, err
	}
	return PairingClaim{Code: in.Code, Claim: Claim{
		ClientHash: hash, ClientName: client.Name, OwnScheme: clients.OwnScheme(client), Scopes: slices.Clone(client.Scopes), CodeChallenge: in.Challenge,
		DeviceName: CleanName(in.Name), DevicePlatform: platform(in.Platform),
	}}, nil
}

// ParsePairingExchange validates the form of a token request with GrantPairing. A
// refusal is a *TokenError.
func ParsePairingExchange(form url.Values, resource string, clients *Clients) (Exchange, error) {
	if problem := repeated(form); problem != nil {
		return Exchange{}, problem
	}
	e := Exchange{Code: form.Get("code"), verifier: form.Get("code_verifier")}
	if e.Code == "" || form.Get("client_id") == "" || !isVerifier(e.verifier) {
		return Exchange{}, malformed("code, client_id and code_verifier are required")
	}
	if form.Get("redirect_uri") != "" {
		return Exchange{}, malformed("a pairing has no redirect_uri")
	}
	if problem := checkResource(form, resource); problem != nil {
		return Exchange{}, problem
	}
	return e.of(form.Get("client_id"), clients)
}

// PairingURL is what the QR code says. The code goes in the fragment, which no
// browser sends anywhere.
func PairingURL(issuer, code string) string { return issuer + "/pair#v=1&c=" + code }
