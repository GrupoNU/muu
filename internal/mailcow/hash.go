package mailcow

import (
	"crypto/sha1" // #nosec G505 -- verifying a scheme Mailcow offers, not choosing one
	"crypto/sha256"
	"crypto/sha512"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"strings"

	"golang.org/x/crypto/bcrypt"
)

// bcryptMaxInput is the number of password bytes bcrypt reads. PHP's
// password_hash, which Mailcow hashes with, silently truncates there; a
// comparison has to do the same or a longer secret could never match.
const bcryptMaxInput = 72

// Matches reports whether plaintext is THIS app password's secret, by
// verifying it against the hash Mailcow returned with the row.
//
// It answers the question the registry cannot answer for a credential a person
// created: which of the mailbox's app passwords is the one Muu holds. On the
// pilot a mailbox had two, and the in-use one was almost deleted as "unused";
// with this, the one in use is identified, not guessed.
//
// verifiable is false when the row carried no hash or one in a scheme this
// client does not verify. Handled are the schemes MAILCOW_PASS_SCHEME offers:
// BLF-CRYPT (bcrypt, the default) and the salted SHA family. Anything else
// gets "unknown", never a wrong answer. A false match with verifiable true is
// a definite "not this one".
//
// The hash never leaves this package. It is compared and dropped.
func (a AppPassword) Matches(plaintext string) (matched, verifiable bool) {
	if a.hash == nil {
		return false, false
	}
	hash := *a.hash
	if strings.HasPrefix(hash, "{") {
		end := strings.IndexByte(hash, '}')
		if end < 0 {
			return false, false
		}
		scheme := strings.ToUpper(hash[1:end])
		hash = hash[end+1:]
		if scheme != "BLF-CRYPT" {
			return matchesSaltedSHA(scheme, hash, plaintext)
		}
	}
	if !strings.HasPrefix(hash, "$2") {
		return false, false
	}
	secret := []byte(plaintext)
	if len(secret) > bcryptMaxInput {
		secret = secret[:bcryptMaxInput]
	}
	err := bcrypt.CompareHashAndPassword([]byte(hash), secret)
	switch {
	case err == nil:
		return true, true
	case errors.Is(err, bcrypt.ErrMismatchedHashAndPassword):
		return false, true
	default:
		// A malformed hash, an unsupported bcrypt version: not an answer.
		return false, false
	}
}

// Verifiable reports whether the row came with a hash Matches can check.
func (a AppPassword) Verifiable() bool {
	_, ok := a.Matches("")
	return ok
}

// matchesSaltedSHA verifies Dovecot's {SSHA}, {SSHA256} and {SSHA512}:
// base64(digest(secret || salt) || salt).
func matchesSaltedSHA(scheme, encoded, plaintext string) (matched, verifiable bool) {
	var size int
	var digest func([]byte) []byte
	switch scheme {
	case "SSHA":
		size = sha1.Size
		digest = func(b []byte) []byte { d := sha1.Sum(b); return d[:] } // #nosec G401 -- see the import
	case "SSHA256":
		size = sha256.Size
		digest = func(b []byte) []byte { d := sha256.Sum256(b); return d[:] }
	case "SSHA512":
		size = sha512.Size
		digest = func(b []byte) []byte { d := sha512.Sum512(b); return d[:] }
	default:
		return false, false
	}
	raw, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil || len(raw) <= size {
		return false, false
	}
	want, salt := raw[:size], raw[size:]
	got := digest(append([]byte(plaintext), salt...))
	return subtle.ConstantTimeCompare(got, want) == 1, true
}
