package relay

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"strings"

	"github.com/GrupoNU/muu/internal/webpush"
)

// fingerprintSize is in hex characters: 128 bits, too many to collide by
// accident or on purpose and too few to be mistaken for the key.
const fingerprintSize = 32

// fingerprint names an application server key without being it. It is the only
// thing about a server the relay ever writes down, and only when that server
// exceeds its quota.
func fingerprint(vapidKey []byte) string {
	sum := sha256.Sum256(vapidKey)
	return hex.EncodeToString(sum[:])[:fingerprintSize]
}

// DenyList is the set of blocked application server keys.
type DenyList struct {
	fingerprints map[string]bool
}

// ParseDenyList reads one entry per line: a whole VAPID public key, as an
// operator reporting abuse would quote it, or a fingerprint, which is all the
// relay's own log gives. Blank lines and lines starting with # are ignored.
func ParseDenyList(text string) (*DenyList, error) {
	d := &DenyList{fingerprints: make(map[string]bool)}
	line := 0
	for entry := range strings.Lines(text) {
		line++
		entry = strings.TrimSpace(entry)
		if entry == "" || strings.HasPrefix(entry, "#") {
			continue
		}
		if len(entry) == fingerprintSize {
			if _, err := hex.DecodeString(entry); err == nil {
				d.fingerprints[strings.ToLower(entry)] = true
				continue
			}
		}
		key, err := webpush.ParsePublicKey(entry)
		if err != nil {
			return nil, fmt.Errorf("relay: blocked key on line %d is neither a VAPID public key nor a fingerprint", line)
		}
		d.fingerprints[fingerprint(key)] = true
	}
	return d, nil
}

func (d *DenyList) blocked(vapidKey []byte) bool {
	return d != nil && len(d.fingerprints) > 0 && d.fingerprints[fingerprint(vapidKey)]
}
