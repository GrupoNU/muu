package relay

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"
)

// Platform says which service a device token belongs to.
type Platform string

// The platforms a device can register from. FCM is part of the endpoint format
// from the start; its provider is not written yet.
const (
	PlatformAPNs        Platform = "apns"
	PlatformAPNsSandbox Platform = "apns-sandbox"
	PlatformFCM         Platform = "fcm"
)

// platformCodes are part of the sealed format: values are never reused.
var platformCodes = map[Platform]byte{
	PlatformAPNs:        1,
	PlatformAPNsSandbox: 2,
	PlatformFCM:         3,
}

const (
	capsuleVersion     = "v1"
	registrationIDSize = 16
	vapidKeySize       = 65
	maxAppSize         = 100
	sealKeySize        = 32
	capsuleFixedSize   = 1 + 8 + registrationIDSize + vapidKeySize + 1 + 2
)

type registrationID [registrationIDSize]byte

// registration is what a capsule carries: everything needed to deliver to one
// device, and the only application server key that may ask for it.
type registration struct {
	platform Platform
	app      string
	expires  time.Time
	id       registrationID
	vapidKey []byte
	token    string
}

func (r registration) marshal() ([]byte, error) {
	code, ok := platformCodes[r.platform]
	if !ok || len(r.vapidKey) != vapidKeySize || len(r.app) > maxAppSize || len(r.token) > 0xffff {
		return nil, errors.New("relay: the registration does not fit a capsule")
	}
	b := make([]byte, 0, capsuleFixedSize+len(r.app)+len(r.token))
	b = append(b, code)
	b = binary.BigEndian.AppendUint64(b, uint64(r.expires.Unix())) //nolint:gosec // G115: after 1970
	b = append(b, r.id[:]...)
	b = append(b, r.vapidKey...)
	b = append(b, byte(len(r.app))) //nolint:gosec // G115: bounded above
	b = append(b, r.app...)
	b = binary.BigEndian.AppendUint16(b, uint16(len(r.token))) //nolint:gosec // G115: bounded above
	return append(b, r.token...), nil
}

func parseRegistration(b []byte) (registration, error) {
	malformed := errors.New("relay: malformed registration")
	if len(b) < capsuleFixedSize {
		return registration{}, malformed
	}
	var r registration
	for p, code := range platformCodes {
		if code == b[0] {
			r.platform = p
		}
	}
	r.expires = time.Unix(int64(binary.BigEndian.Uint64(b[1:9])), 0) //nolint:gosec // G115: we wrote it
	b = b[9:]
	copy(r.id[:], b)
	b = b[registrationIDSize:]
	r.vapidKey = append([]byte(nil), b[:vapidKeySize]...)
	b = b[vapidKeySize:]
	n := int(b[0])
	if r.platform == "" || len(b) < 1+n+2 {
		return registration{}, malformed
	}
	r.app = string(b[1 : 1+n])
	b = b[1+n:]
	if int(binary.BigEndian.Uint16(b)) != len(b)-2 {
		return registration{}, malformed
	}
	r.token = string(b[2:])
	return r, nil
}

// Sealer turns registrations into capsules and back. The first key seals; every
// key opens, so a key is rotated by putting a new one first and removing the old
// one after an endpoint's lifetime.
type Sealer struct {
	primary string
	keys    map[string]cipher.AEAD
}

var kidPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,16}$`)

// ParseSealKeys reads a keyring: one "kid:key" per line, the key being 32 bytes
// in base64. Blank lines and lines starting with # are ignored.
//
// Errors give the line number and never its content.
func ParseSealKeys(text string) (*Sealer, error) {
	s := &Sealer{keys: make(map[string]cipher.AEAD)}
	line := 0
	for entry := range strings.Lines(text) {
		line++
		entry = strings.TrimSpace(entry)
		if entry == "" || strings.HasPrefix(entry, "#") {
			continue
		}
		kid, encoded, ok := strings.Cut(entry, ":")
		if !ok || !kidPattern.MatchString(kid) {
			return nil, fmt.Errorf("relay: seal key on line %d: want <kid>:<base64 key>", line)
		}
		if _, dup := s.keys[kid]; dup {
			return nil, fmt.Errorf("relay: seal key on line %d repeats a kid", line)
		}
		key, err := ParseKey(encoded)
		if err != nil {
			return nil, fmt.Errorf("relay: seal key on line %d: %w", line, err)
		}
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, fmt.Errorf("relay: seal key on line %d: %w", line, err)
		}
		aead, err := cipher.NewGCM(block)
		if err != nil {
			return nil, fmt.Errorf("relay: seal key on line %d: %w", line, err)
		}
		s.keys[kid] = aead
		if s.primary == "" {
			s.primary = kid
		}
	}
	if s.primary == "" {
		return nil, errors.New("relay: no seal keys")
	}
	return s, nil
}

// ParseKey reads a 32-byte key in base64, and refuses the all-zero one an
// unfilled template leaves behind.
func ParseKey(encoded string) ([]byte, error) {
	key, err := base64.StdEncoding.DecodeString(strings.TrimSpace(encoded))
	if err != nil || len(key) != sealKeySize {
		return nil, fmt.Errorf("want %d bytes in base64", sealKeySize)
	}
	if string(key) == string(make([]byte, sealKeySize)) {
		return nil, errors.New("the key is all zeros")
	}
	return key, nil
}

// additionalData ties a capsule to the path version and key it was issued
// under. Neither part can contain the separator.
func additionalData(version, kid string) []byte { return []byte(version + "." + kid) }

// seal returns the capsule for r: "<kid>.<base64url(nonce || ciphertext)>".
func (s *Sealer) seal(version string, r registration) (string, error) {
	plain, err := r.marshal()
	if err != nil {
		return "", err
	}
	aead := s.keys[s.primary]
	nonce := make([]byte, aead.NonceSize(), aead.NonceSize()+len(plain)+aead.Overhead())
	if _, err := rand.Read(nonce); err != nil {
		return "", fmt.Errorf("relay: %w", err)
	}
	sealed := aead.Seal(nonce, nonce, plain, additionalData(version, s.primary))
	return s.primary + "." + base64.RawURLEncoding.EncodeToString(sealed), nil
}

// errCapsule is every way a capsule can fail to open. The caller learns nothing
// more, and neither does whoever sent it.
var errCapsule = errors.New("relay: the capsule does not open")

// open authenticates a capsule and returns its content. It does NOT look at the
// expiry or the revocation list.
func (s *Sealer) open(version, capsule string) (registration, error) {
	kid, encoded, ok := strings.Cut(capsule, ".")
	aead := s.keys[kid]
	if !ok || aead == nil {
		return registration{}, errCapsule
	}
	sealed, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	if err != nil || len(sealed) < aead.NonceSize() {
		return registration{}, errCapsule
	}
	n := aead.NonceSize()
	plain, err := aead.Open(nil, sealed[:n], sealed[n:], additionalData(version, kid))
	if err != nil {
		return registration{}, errCapsule
	}
	r, err := parseRegistration(plain)
	if err != nil {
		return registration{}, errCapsule
	}
	return r, nil
}
