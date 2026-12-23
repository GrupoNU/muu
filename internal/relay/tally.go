package relay

import (
	"log/slog"
	"slices"
	"strings"
	"sync"
)

// tally counts events by a fixed name and writes the totals now and then. A line
// per request would say when each notification passed, which the relay promises
// not to record even with everything else left out.
type tally struct {
	mu     sync.Mutex
	counts map[string]int
}

func (t *tally) add(event string) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.counts == nil {
		t.counts = make(map[string]int)
	}
	t.counts[event]++
}

// flush logs the counts since the last flush, if there are any.
func (t *tally) flush(logger *slog.Logger) {
	t.mu.Lock()
	counts := t.counts
	t.counts = nil
	t.mu.Unlock()
	if len(counts) == 0 {
		return
	}
	attrs := make([]slog.Attr, 0, len(counts))
	for event, n := range counts {
		attrs = append(attrs, slog.Int(event, n))
	}
	slices.SortFunc(attrs, func(a, b slog.Attr) int { return strings.Compare(a.Key, b.Key) })
	logger.Info("activity since the last report", slog.Any("counts", slog.GroupValue(attrs...)))
}
