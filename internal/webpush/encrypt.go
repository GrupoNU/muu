package webpush

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/hkdf"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
)

// The size budget of L2-push §6.2.
const (
	// BodySize is the length of every message Muu sends, whatever it says
	// (L2-push P-2): a size that varied with the subject line would tell the
	// relay, Apple and Google something about it.
	BodySize = 2048

	saltSize       = 16
	publicKeySize  = 65                               // an uncompressed P-256 point
	headerSize     = saltSize + 4 + 1 + publicKeySize // salt, record size, key id length, key id
	tagSize        = 16
	authSecretSize = 16

	// MaxPlaintext is what is left for the JSON object: one byte goes to the
	// padding delimiter.
	MaxPlaintext = BodySize - headerSize - tagSize - 1

	// recordSize is the "rs" field. The message is one record, and RFC 8291 §4
	// requires rs to exceed that record's length; 4096 is what its example
	// uses.
	recordSize = 4096

	// lastRecord is the RFC 8188 §2 delimiter of the final record. Zero
	// padding follows it; without it a receiver cannot tell where the message
	// ends and must reject the record.
	lastRecord = 0x02
)

// ErrTooLarge is returned for a plaintext that does not fit in one message.
// The caller shortens it by its own rules; truncating here would cut a JSON
// object in half.
var ErrTooLarge = errors.New("webpush: the message does not fit")

// Recipient holds the public half of a subscription's keys: where a message
// can be encrypted to, and nothing that could decrypt it.
type Recipient struct {
	public *ecdh.PublicKey
	auth   []byte
}

// ParseRecipient reads the "p256dh" and "auth" values of a push subscription,
// both base64url. The point is checked to be on the curve, which RFC 8291 §7
// requires: an unchecked one can be chosen to leak key material.
//
// Errors name the field and never its value.
func ParseRecipient(p256dh, auth string) (Recipient, error) {
	point, err := decodeBase64URL(p256dh)
	if err != nil {
		return Recipient{}, errors.New("webpush: p256dh is not base64url")
	}
	public, err := ecdh.P256().NewPublicKey(point)
	if err != nil {
		return Recipient{}, errors.New("webpush: p256dh is not an uncompressed P-256 point")
	}
	secret, err := decodeBase64URL(auth)
	if err != nil {
		return Recipient{}, errors.New("webpush: auth is not base64url")
	}
	if len(secret) != authSecretSize {
		return Recipient{}, fmt.Errorf("webpush: auth is %d bytes, want %d", len(secret), authSecretSize)
	}
	return Recipient{public: public, auth: secret}, nil
}

// Encrypt produces the body of one push message: exactly BodySize bytes, under
// a salt and an ephemeral key made for this message and discarded with it.
func Encrypt(plaintext []byte, to Recipient) ([]byte, error) {
	if len(plaintext) > MaxPlaintext {
		return nil, fmt.Errorf("%w: %d bytes, at most %d", ErrTooLarge, len(plaintext), MaxPlaintext)
	}
	if to.public == nil {
		return nil, errors.New("webpush: no recipient")
	}
	ephemeral, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("webpush: generating the ephemeral key: %w", err)
	}
	salt := make([]byte, saltSize)
	if _, err := rand.Read(salt); err != nil {
		return nil, fmt.Errorf("webpush: generating the salt: %w", err)
	}
	return seal(plaintext, to, ephemeral, salt, MaxPlaintext-len(plaintext))
}

// seal is RFC 8291 with every input explicit, so that the RFC's own example
// can be reproduced byte for byte.
func seal(plaintext []byte, to Recipient, ephemeral *ecdh.PrivateKey, salt []byte, padding int) ([]byte, error) {
	shared, err := ephemeral.ECDH(to.public)
	if err != nil {
		return nil, fmt.Errorf("webpush: key agreement: %w", err)
	}
	sender := ephemeral.PublicKey().Bytes()
	info := "WebPush: info\x00" + string(to.public.Bytes()) + string(sender)
	ikm, err := hkdf.Key(sha256.New, shared, to.auth, info, sha256.Size)
	if err != nil {
		return nil, fmt.Errorf("webpush: deriving the input key: %w", err)
	}
	return sealRecord(plaintext, ikm, salt, sender, padding)
}

// sealRecord is the aes128gcm content coding (RFC 8188) for a message of a
// single record.
func sealRecord(plaintext, ikm, salt, keyID []byte, padding int) ([]byte, error) {
	prk, err := hkdf.Extract(sha256.New, ikm, salt)
	if err != nil {
		return nil, fmt.Errorf("webpush: deriving the content key: %w", err)
	}
	cek, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: aes128gcm\x00", 16)
	if err != nil {
		return nil, fmt.Errorf("webpush: deriving the content key: %w", err)
	}
	nonce, err := hkdf.Expand(sha256.New, prk, "Content-Encoding: nonce\x00", 12)
	if err != nil {
		return nil, fmt.Errorf("webpush: deriving the nonce: %w", err)
	}
	block, err := aes.NewCipher(cek)
	if err != nil {
		return nil, fmt.Errorf("webpush: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("webpush: %w", err)
	}

	record := make([]byte, 0, len(plaintext)+1+padding)
	record = append(record, plaintext...)
	record = append(record, lastRecord)
	record = append(record, make([]byte, padding)...)

	out := make([]byte, 0, saltSize+4+1+len(keyID)+len(record)+tagSize)
	out = append(out, salt...)
	out = binary.BigEndian.AppendUint32(out, recordSize)
	out = append(out, byte(len(keyID))) //nolint:gosec // a 65-byte point, or empty
	out = append(out, keyID...)
	return gcm.Seal(out, nonce, record, nil), nil
}

// decodeBase64URL accepts the padding some clients add and rejects everything
// else that is not the canonical encoding.
func decodeBase64URL(s string) ([]byte, error) {
	return base64.RawURLEncoding.Strict().DecodeString(strings.TrimRight(s, "="))
}
