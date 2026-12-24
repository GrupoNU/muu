package push

import (
	"sync"
	"time"
)

// window allows max events per key in any span of its length. It lives in
// memory: a restart forgives, which for these limits is harmless.
type window struct {
	max  int
	span time.Duration

	mu   sync.Mutex
	hits map[string][]time.Time
}

func newWindow(limit int, span time.Duration) *window {
	return &window{max: limit, span: span, hits: make(map[string][]time.Time)}
}

// full reports whether one more event of key would be too many.
func (w *window) full(key string, now time.Time) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.recent(key, now)) >= w.max
}

// count is how many recent events key has.
func (w *window) count(key string, now time.Time) int {
	w.mu.Lock()
	defer w.mu.Unlock()
	return len(w.recent(key, now))
}

// add records an event, whatever the limit.
func (w *window) add(key string, now time.Time) { w.take(key, now) }

// take records an event and reports whether it was allowed. A refused one does
// not count.
func (w *window) take(key string, now time.Time) bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	hits := w.recent(key, now)
	if len(hits) >= w.max {
		return false
	}
	w.hits[key] = append(hits, now)
	return true
}

func (w *window) recent(key string, now time.Time) []time.Time {
	hits := w.hits[key]
	for len(hits) > 0 && !hits[0].After(now.Add(-w.span)) {
		hits = hits[1:]
	}
	// Nor what a clock that was ahead left in the future.
	for len(hits) > 0 && hits[len(hits)-1].After(now.Add(w.span)) {
		hits = hits[:len(hits)-1]
	}
	if len(hits) == 0 {
		delete(w.hits, key)
		return nil
	}
	w.hits[key] = hits
	return hits
}

// sweep forgets keys with nothing recent.
func (w *window) sweep(now time.Time) {
	w.mu.Lock()
	defer w.mu.Unlock()
	for key := range w.hits {
		w.recent(key, now)
	}
}
