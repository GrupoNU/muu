package relay

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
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
	// capsuleVersion is the format new endpoints are issued in. It is part of
	// their path, and every version in capsuleFormats is still served, so a new
	// one is added next to the old: the last old endpoint dies of age ninety days
	// after the relay stops issuing it.
	capsuleVersion     = "v1"
	registrationIDSize = 16
	vapidKeySize       = 65
	maxAppSize         = 100
	sealKeySize        = 32
	keyCheckSize       = 4
	capsuleFixedSize   = 1 + 1 + 8 + 8 + registrationIDSize + vapidKeySize + 1 + 2

	// slots is how many accounts on one device can be told apart. Four is what
	// FCM allows: it keeps at most four collapse keys per device.
	slots = 4
)

// capsuleFormats reads the content of a capsule of each version.
var capsuleFormats = map[string]func([]byte) (registration, error){
	"v1": parseRegistration,
}

// capsuleVersionPattern is what a version, of this relay or a newer one, looks
// like.
var capsuleVersionPattern = regexp.MustCompile(`^v[1-9][0-9]{0,2}$`)

type registrationID [registrationIDSize]byte

// registration is what a capsule carries: everything needed to deliver to one
// device, and the only application server key that may ask for it.
type registration struct {
	platform Platform
	app      string
	// slot tells the accounts of one device apart: the app gives each sign-in its
	// own. It says nothing about which account it is.
	slot     byte
	issued   time.Time
	expires  time.Time
	id       registrationID
	vapidKey []byte
	token    string
}

func (r registration) marshal() ([]byte, error) {
	code, ok := platformCodes[r.platform]
	if !ok || len(r.vapidKey) != vapidKeySize || len(r.app) > maxAppSize || len(r.token) > 0xffff || r.slot >= slots {
		return nil, errors.New("relay: the registration does not fit a capsule")
	}
	b := make([]byte, 0, capsuleFixedSize+len(r.app)+len(r.token))
	b = append(b, code, r.slot)
	b = binary.BigEndian.AppendUint64(b, uint64(r.issued.Unix()))  //nolint:gosec // G115: after 1970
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
	r.slot = b[1]
	r.issued = time.Unix(int64(binary.BigEndian.Uint64(b[2:10])), 0)   //nolint:gosec // G115: we wrote it
	r.expires = time.Unix(int64(binary.BigEndian.Uint64(b[10:18])), 0) //nolint:gosec // G115: we wrote it
	b = b[18:]
	copy(r.id[:], b)
	b = b[registrationIDSize:]
	r.vapidKey = append([]byte(nil), b[:vapidKeySize]...)
	b = b[vapidKeySize:]
	n := int(b[0])
	if r.platform == "" || r.slot >= slots || len(b) < 1+n+2 {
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
// key opens, so a key is rotated by putting a new one first and retiring the old
// one after an endpoint's lifetime.
type Sealer struct {
	primary string
	keys    map[string]sealKey
	retired map[string]bool
}

type sealKey struct {
	cipher.AEAD
	// check is a few bytes derived from the key, written in clear at the front of
	// every capsule. It tells "this relay does not have the key this was sealed
	// with" from "this is not a capsule", which matters a great deal: see
	// errKeyMissing.
	check [keyCheckSize]byte
}

const retiredPrefix = "retired"

var kidPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,16}$`)

// ParseSealKeys reads a keyring: one "kid:key" per line, the key being 32 bytes
// in base64. "retired:kid" says that a key was given up on purpose, and that its
// endpoints are to be reported as gone. Blank lines and lines starting with #
// are ignored.
//
// Errors give the line number and never its content.
func ParseSealKeys(text string) (*Sealer, error) {
	s := &Sealer{keys: make(map[string]sealKey), retired: make(map[string]bool)}
	line := 0
	for entry := range strings.Lines(text) {
		line++
		entry = strings.TrimSpace(entry)
		if entry == "" || strings.HasPrefix(entry, "#") {
			continue
		}
		kid, encoded, ok := strings.Cut(entry, ":")
		if gone := strings.TrimSpace(encoded); ok && kid == retiredPrefix && kidPattern.MatchString(gone) {
			s.retired[gone] = true
			continue
		}
		if !ok || kid == retiredPrefix || !kidPattern.MatchString(kid) {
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
		mac := hmac.New(sha256.New, key)
		mac.Write([]byte("muu-relay key check"))
		sealing := sealKey{AEAD: aead}
		copy(sealing.check[:], mac.Sum(nil))
		s.keys[kid] = sealing
		if s.primary == "" {
			s.primary = kid
		}
	}
	if s.primary == "" {
		return nil, errors.New("relay: no seal keys")
	}
	for kid := range s.retired {
		if _, active := s.keys[kid]; active {
			return nil, errors.New("relay: a seal key is listed both with its key and as retired")
		}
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

// seal returns the capsule for r:
// "<kid>.<base64url(key check || nonce || ciphertext)>".
func (s *Sealer) seal(version string, r registration) (string, error) {
	plain, err := r.marshal()
	if err != nil {
		return "", err
	}
	key := s.keys[s.primary]
	nonce := make([]byte, key.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return "", fmt.Errorf("relay: %w", err)
	}
	sealed := append(key.check[:], nonce...)
	sealed = key.Seal(sealed, nonce, plain, additionalData(version, s.primary))
	return s.primary + "." + base64.RawURLEncoding.EncodeToString(sealed), nil
}

var (
	// errCapsule is every way a capsule can be no good. The caller learns nothing
	// more, and neither does whoever sent it.
	errCapsule = errors.New("relay: the capsule does not open")

	// errKeyMissing means the capsule may well be good, and it is the relay that
	// cannot tell: it was sealed with a key, or in a format, that this process
	// does not have. A key file restored from the wrong backup looks like this
	// for every endpoint at once. Calling them gone would make every server
	// destroy every subscription, and putting the file right would not bring one
	// of them back.
	errKeyMissing = errors.New("relay: the capsule needs a key or a format this relay does not have")
)

// open authenticates a capsule and returns its content. It does NOT look at the
// expiry or the revocation list.
func (s *Sealer) open(version, capsule string) (registration, error) {
	kid, encoded, ok := strings.Cut(capsule, ".")
	if !ok || !kidPattern.MatchString(kid) || !capsuleVersionPattern.MatchString(version) || s.retired[kid] {
		return registration{}, errCapsule
	}
	parse, key := capsuleFormats[version], s.keys[kid]
	if parse == nil || key.AEAD == nil {
		return registration{}, errKeyMissing
	}
	sealed, err := base64.RawURLEncoding.Strict().DecodeString(encoded)
	n := key.NonceSize()
	if err != nil || len(sealed) < keyCheckSize+n {
		return registration{}, errCapsule
	}
	if !bytes.Equal(sealed[:keyCheckSize], key.check[:]) {
		return registration{}, errKeyMissing
	}
	sealed = sealed[keyCheckSize:]
	plain, err := key.Open(nil, sealed[:n], sealed[n:], additionalData(version, kid))
	if err != nil {
		return registration{}, errCapsule
	}
	r, err := parse(plain)
	if err != nil {
		return registration{}, errCapsule
	}
	return r, nil
}
