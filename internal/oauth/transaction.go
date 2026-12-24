package oauth

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"time"
)

// TransactionKeyLabel is the crypto.Keyring.Derive label of the key the
// sign-in page's hidden field is sealed with.
const TransactionKeyLabel = "oauth-authz-txn-v1"

// TransactionTTL is how long a sign-in page can be submitted.
const TransactionTTL = 10 * time.Minute

// CookiePrefix starts the name of the cookie that ties a transaction to the
// browser it was shown in. __Host- means the browser accepted it only from
// this very host, over TLS, for all of it.
const CookiePrefix = "__Host-muu_authz_"

const transactionIDLen = 16

// Transaction is one opened sign-in page.
type Transaction struct {
	Request Request `json:"q"`
	Issuer  string  `json:"i"`
	ID      []byte  `json:"t"`
	Expires int64   `json:"e"`
	// CookieHash is of the value only the browser holds.
	CookieHash []byte `json:"k"`
}

// CookieName carries part of the id, so that two pages open at once do not
// overwrite each other's cookie.
func (t Transaction) CookieName() string { return CookiePrefix + hex.EncodeToString(t.ID[:4]) }

// Expired reports whether the page has been open too long.
func (t Transaction) Expired(now time.Time) bool { return !now.Before(time.Unix(t.Expires, 0)) }

// BoundTo reports whether cookie is the value this page was issued with.
func (t Transaction) BoundTo(cookie string) bool {
	return subtle.ConstantTimeCompare(CodeHash(cookie), t.CookieHash) == 1
}

// Transactions seals and opens them.
type Transactions struct{ s sealer }

// NewTransactions builds one from the key derived under TransactionKeyLabel.
func NewTransactions(key []byte) (*Transactions, error) {
	s, err := newSealer(key, "tx1_")
	if err != nil {
		return nil, err
	}
	return &Transactions{s: s}, nil
}

// Begin opens a transaction for a validated request. It returns the sealed
// form for the page and the cookie value for the browser.
func (ts *Transactions) Begin(r Request, issuer string, now time.Time) (t Transaction, sealed, cookie string, err error) {
	id := make([]byte, transactionIDLen)
	if _, err := rand.Read(id); err != nil {
		return Transaction{}, "", "", fmt.Errorf("oauth: reading randomness for a sign-in: %w", err)
	}
	cookie, hash, err := NewCode()
	if err != nil {
		return Transaction{}, "", "", err
	}
	t = Transaction{Request: r, Issuer: issuer, ID: id, Expires: now.Add(TransactionTTL).Unix(), CookieHash: hash}
	plain, err := json.Marshal(t)
	if err != nil {
		return Transaction{}, "", "", fmt.Errorf("oauth: encoding a sign-in: %w", err)
	}
	sealed, err = ts.s.seal(plain)
	return t, sealed, cookie, err
}

// Open returns the transaction a page was issued with. The caller still has to
// check its issuer, its expiry and its cookie.
func (ts *Transactions) Open(sealed string) (Transaction, error) {
	plain, err := ts.s.open(sealed)
	if err != nil {
		return Transaction{}, err
	}
	var t Transaction
	if err := json.Unmarshal(plain, &t); err != nil || len(t.ID) != transactionIDLen {
		return Transaction{}, errSealed
	}
	return t, nil
}

// CodeTTL is the life of an authorization code: exactly ten minutes, the only
// value both the profile (§5.5, no less) and RFC 6749 §4.1.2 (no more) accept.
const CodeTTL = 10 * time.Minute

// NewCode returns 256 random bits as an authorization code, and the hash it is
// stored under.
func NewCode() (code string, hash []byte, err error) {
	raw := make([]byte, 32)
	if _, err := rand.Read(raw); err != nil {
		return "", nil, fmt.Errorf("oauth: generating a code: %w", err)
	}
	code = b64.EncodeToString(raw)
	return code, CodeHash(code), nil
}

// CodeHash is what a code is stored and looked up by.
func CodeHash(code string) []byte {
	sum := sha256.Sum256([]byte(code))
	return sum[:]
}
