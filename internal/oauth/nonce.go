package oauth

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"fmt"
	"sync"
	"time"
)

// nonceEpoch is how long a nonce is given out. It is good for that and one more:
// a proof lives from five to ten minutes, whatever the phone's clock says.
const nonceEpoch = 5 * time.Minute

// Nonces are the server's nonces for DPoP proofs (RFC 9449 §8, §9). The key is
// random for each process and never stored: a proof made before a restart is
// worth nothing after it, which is what makes it safe to keep the proofs already
// seen in memory only.
type Nonces struct{ key [32]byte }

// NewNonces draws a key. The token endpoint and the resources have one each,
// because a nonce is only good where it was given.
func NewNonces() (*Nonces, error) {
	n := &Nonces{}
	if _, err := rand.Read(n.key[:]); err != nil {
		return nil, fmt.Errorf("oauth: drawing the nonce key: %w", err)
	}
	return n, nil
}

func epochOf(now time.Time) int64 { return now.Unix() / int64(nonceEpoch/time.Second) }

// Current is the nonce to use now.
func (n *Nonces) Current(now time.Time) string { return n.of(epochOf(now)) }

func (n *Nonces) of(epoch int64) string {
	raw := binary.BigEndian.AppendUint64(nil, uint64(epoch)) // #nosec G115 -- a tag, not arithmetic
	m := hmac.New(sha256.New, n.key[:])
	m.Write(raw)
	return b64.EncodeToString(m.Sum(raw))
}

// check returns the epoch a nonce was given out in, if it is still good.
func (n *Nonces) check(nonce string, now time.Time) (epoch int64, ok bool) {
	for _, epoch := range []int64{epochOf(now), epochOf(now) - 1} {
		if hmac.Equal([]byte(nonce), []byte(n.of(epoch))) {
			return epoch, true
		}
	}
	return 0, false
}

// maxProofsRemembered is how many proofs one session may use up while their
// nonce lasts: seven a second, all the time.
const maxProofsRemembered = 4096

// ErrProofReplayed is a proof that was used before.
var ErrProofReplayed = fmt.Errorf("%w: jti seen before", ErrProof)

// TooManyProofsError is a session that used up its memory of proofs. Nobody else
// is affected.
type TooManyProofsError struct{ Wait time.Duration }

func (*TooManyProofsError) Error() string { return "oauth: too many DPoP proofs" }

// Replays remembers which proofs were used, for as long as their nonce would let
// them be used again (RFC 9449 §11.1).
//
// Each owner — a session, or the key a code is bound to — has room of its own,
// so filling it only stops whoever did. It keeps hashes: a jti is the client's,
// and could be anything.
type Replays struct {
	mu    sync.Mutex
	epoch int64
	// seen is owner, then the epoch of the nonce, then the hash of the jti.
	seen map[string]map[int64]map[[sha256.Size]byte]struct{}
}

// NewReplays returns an empty memory.
func NewReplays() *Replays {
	return &Replays{seen: make(map[string]map[int64]map[[sha256.Size]byte]struct{})}
}

// Use records a proof as used by owner. It fails with ErrProofReplayed or with a
// *TooManyProofsError. The caller has checked that the proof is by the owner's
// key; otherwise anybody could fill this up.
func (r *Replays) Use(owner string, p Proof, now time.Time) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	current := epochOf(now)
	if current != r.epoch {
		r.forget(current)
	}
	epochs := r.seen[owner]
	n := 0
	for _, jtis := range epochs {
		if _, ok := jtis[p.jti]; ok {
			return ErrProofReplayed
		}
		n += len(jtis)
	}
	if n >= maxProofsRemembered {
		// Room comes back when the older epoch goes, or the present one if it
		// alone filled everything.
		next := current + 1
		if len(epochs[current-1]) == 0 {
			next++
		}
		return &TooManyProofsError{Wait: time.Unix(next*int64(nonceEpoch/time.Second), 0).Sub(now)}
	}
	if epochs == nil {
		epochs = make(map[int64]map[[sha256.Size]byte]struct{}, 2)
		r.seen[owner] = epochs
	}
	if epochs[p.epoch] == nil {
		epochs[p.epoch] = make(map[[sha256.Size]byte]struct{})
	}
	epochs[p.epoch][p.jti] = struct{}{}
	return nil
}

// forget drops the epochs whose nonces are no longer good, and the owners left
// with nothing. Callers hold mu.
func (r *Replays) forget(current int64) {
	r.epoch = current
	for owner, epochs := range r.seen {
		for epoch := range epochs {
			if epoch < current-1 {
				delete(epochs, epoch)
			}
		}
		if len(epochs) == 0 {
			delete(r.seen, owner)
		}
	}
}
