package relay

import (
	"sync"
	"time"
)

// credentialPause keeps a relay whose credentials are refused from hammering
// the platform with every notification it is given.
const credentialPause = time.Minute

// rotation remembers which of several credentials a platform accepts, and holds
// the platform off for a while when it accepts none.
type rotation struct {
	mu          sync.Mutex
	active      int
	pausedUntil time.Time
}

func (r *rotation) state(now time.Time) (active int, wait time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.active, max(0, r.pausedUntil.Sub(now))
}

func (r *rotation) use(index int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.active = index
}

func (r *rotation) pause(until time.Time) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.pausedUntil = until
}
