package oauth

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
)

// errSealed is every way a sealed value can fail to open. The cause is never
// told apart: it would only help whoever is altering one.
var errSealed = errors.New("oauth: the sealed value does not open")

// sealer turns a plaintext into an opaque, unforgeable, URL-safe string.
type sealer struct {
	aead   cipher.AEAD
	prefix string
}

// newSealer builds one from a 32-byte key derived for this one purpose.
// AES-256-GCM with random 96-bit nonces: the number of values sealed under one
// key stays far below the 2^32 at which a nonce collision becomes a concern.
func newSealer(key []byte, prefix string) (sealer, error) {
	if len(key) != 32 {
		return sealer{}, fmt.Errorf("oauth: a sealing key must be 32 bytes, got %d", len(key))
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return sealer{}, fmt.Errorf("oauth: building the cipher: %w", err)
	}
	aead, err := cipher.NewGCM(block)
	if err != nil {
		return sealer{}, fmt.Errorf("oauth: building the AEAD: %w", err)
	}
	return sealer{aead: aead, prefix: prefix}, nil
}

// b64 refuses non-canonical encodings, so one value has one spelling.
var b64 = base64.RawURLEncoding.Strict()

func (s sealer) seal(plain []byte) (string, error) {
	nonce := make([]byte, s.aead.NonceSize(), s.aead.NonceSize()+len(plain)+s.aead.Overhead())
	if _, err := rand.Read(nonce); err != nil {
		return "", fmt.Errorf("oauth: reading a nonce: %w", err)
	}
	return s.prefix + b64.EncodeToString(s.aead.Seal(nonce, nonce, plain, []byte(s.prefix))), nil
}

func (s sealer) open(sealed string) ([]byte, error) {
	if len(sealed) < len(s.prefix) || sealed[:len(s.prefix)] != s.prefix {
		return nil, errSealed
	}
	raw, err := b64.DecodeString(sealed[len(s.prefix):])
	if err != nil || len(raw) < s.aead.NonceSize() {
		return nil, errSealed
	}
	n := s.aead.NonceSize()
	plain, err := s.aead.Open(nil, raw[:n], raw[n:], []byte(s.prefix))
	if err != nil {
		return nil, errSealed
	}
	return plain, nil
}
