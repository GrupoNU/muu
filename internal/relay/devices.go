package relay

import (
	"hash/maphash"
	"sync"
	"time"
)

// The two limits of a device: how many notifications it shows, and how many
// silent ones it is sent.
//
// Both keep one record per device in a table of fixed size, found by a hash whose
// seed is made when the process starts. Such a table cannot fill up, so there is
// no "full" to be driven into and nobody is ever refused for being new. What
// happens as it gets crowded is that two devices share a record and with it a
// budget, which for the numbers here is hard to notice; and since the seed is
// secret, nobody can choose whose record to share.
//
// An "account" is a server and a slot: one sign-in on the device.

const (
	placeRecords  = 1 << 18
	silentRecords = 1 << 19

	// placesPerDevice is how many accounts have a budget of their own on a device.
	// Any others share one more.
	placesPerDevice = 16
	// placeMemory is how long an account that has gone quiet keeps its place. A
	// day, so that a server that brings mail daily is not turned out by whoever
	// comes along with a handful of keys.
	placeMemory = 24 * time.Hour

	// turnGrace is how late an account may come for its turn before the others go
	// ahead without it.
	turnGrace = 10 * time.Minute
)

// allowance is a token bucket in one number: the moment, in nanoseconds, at which
// the bucket will be full again.
type allowance int64

// take spends one unit of a bucket of burst units, refilled one every interval,
// or says how long until there is one.
func (a *allowance) take(burst int, every time.Duration, now time.Time) (bool, time.Duration) {
	full := max(int64(*a), now.UnixNano())
	if over := full - now.UnixNano() - int64(burst-1)*int64(every); over > 0 {
		return false, time.Duration(over)
	}
	*a = allowance(full + int64(every))
	return true, 0
}

// placeLimiter gives each account of a device a budget of its own. There is no
// common pot, so no account can spend what another needs; and since the places
// are few, the device as a whole has a strict ceiling: their number, plus one,
// times the budget.
type placeLimiter struct {
	seed maphash.Seed

	mu      sync.Mutex
	records [][]place
}

type place struct {
	account uint64 // 0 is the place all the others share
	seen    int64
	shown   allowance
	signups allowance
}

func newPlaceLimiter() *placeLimiter {
	return &placeLimiter{seed: maphash.MakeSeed(), records: make([][]place, placeRecords)}
}

// use calls spend with the place of account on device.
func (l *placeLimiter) use(device, account string, now time.Time, spend func(*place) (bool, time.Duration)) (bool, time.Duration) {
	record := maphash.String(l.seed, device) % placeRecords
	id := maphash.String(l.seed, device+account) | 1

	l.mu.Lock()
	defer l.mu.Unlock()
	p := l.find(record, id, now)
	p.seen = now.UnixNano()
	return spend(p)
}

func (l *placeLimiter) find(record, id uint64, now time.Time) *place {
	places := l.records[record]
	idle := now.Add(-placeMemory).UnixNano()
	free := -1
	for i := range places {
		if places[i].account == id {
			return &places[i]
		}
		if places[i].account != 0 && places[i].seen <= idle {
			free = i
		}
	}
	switch {
	case free >= 0:
		places[free] = place{account: id}
		return &places[free]
	case len(places) <= placesPerDevice:
		if len(places) == placesPerDevice {
			id = 0 // the last place is everybody else's
		}
		if len(places) == cap(places) {
			// One, two, four, eight and then all there can be: doubling once more
			// would allocate twice what fits.
			size := min(max(1, 2*len(places)), placesPerDevice+1)
			if len(places) == placesPerDevice/2 {
				size = placesPerDevice + 1
			}
			places = append(make([]place, 0, size), places...)
		}
		l.records[record] = append(places, place{account: id})
		return &l.records[record][len(places)]
	default:
		return &places[placesPerDevice]
	}
}

func (l *placeLimiter) sweep(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	idle := now.Add(-placeMemory).UnixNano()
records:
	for i, places := range l.records {
		for _, p := range places {
			if p.seen > idle {
				continue records
			}
		}
		l.records[i] = nil
	}
}

// silentLimiter holds a device to a number of silent notifications in any hour,
// however many accounts it has, and lets the accounts take turns.
//
// The ceiling is the platform's and cannot be stretched, so somebody has to wait.
// Whoever is told to wait keeps their place in line: when there is room again it
// goes to the one served longest ago, not to the one that asks most often.
type silentLimiter struct {
	seed maphash.Seed

	mu      sync.Mutex
	records []*silentRecord
}

type silentRecord struct {
	sent  []int64 // the last hour's, oldest first
	turns []turn
}

type turn struct {
	account uint64
	served  int64
	// due is when a waiting account was told to come back, or 0.
	due int64
}

func newSilentLimiter() *silentLimiter {
	return &silentLimiter{seed: maphash.MakeSeed(), records: make([]*silentRecord, silentRecords)}
}

func (l *silentLimiter) take(device, account string, ceiling int, now time.Time) (bool, time.Duration) {
	record := maphash.String(l.seed, device) % silentRecords
	id := maphash.String(l.seed, device+account)
	at := now.UnixNano()

	l.mu.Lock()
	defer l.mu.Unlock()
	r := l.records[record]
	if r == nil {
		r = &silentRecord{}
		l.records[record] = r
	}
	for len(r.sent) > 0 && at-r.sent[0] >= int64(time.Hour) {
		r.sent = r.sent[1:]
	}
	mine := r.turnOf(id)
	wait := func(until int64) (bool, time.Duration) {
		mine.due = until
		return false, time.Duration(until - at)
	}
	if len(r.sent) >= ceiling {
		return wait(r.sent[0] + int64(time.Hour))
	}
	for i := range r.turns {
		other := &r.turns[i]
		if other != mine && other.served < mine.served && at < other.due+int64(turnGrace) {
			return wait(other.due + int64(turnGrace))
		}
	}
	mine.served, mine.due = at, 0
	r.sent = append(r.sent, at)
	return true, 0
}

// turnOf finds an account's turn. When there are too many, the one heard of
// longest ago makes room.
func (r *silentRecord) turnOf(id uint64) *turn {
	oldest := 0
	for i := range r.turns {
		if r.turns[i].account == id {
			return &r.turns[i]
		}
		if max(r.turns[i].served, r.turns[i].due) < max(r.turns[oldest].served, r.turns[oldest].due) {
			oldest = i
		}
	}
	if len(r.turns) < placesPerDevice {
		r.turns = append(r.turns, turn{account: id})
		return &r.turns[len(r.turns)-1]
	}
	r.turns[oldest] = turn{account: id}
	return &r.turns[oldest]
}

func (l *silentLimiter) sweep(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	idle := now.Add(-time.Hour - turnGrace).UnixNano()
records:
	for i, r := range l.records {
		if r == nil {
			continue
		}
		for _, t := range r.turns {
			if max(t.served, t.due) > idle {
				continue records
			}
		}
		l.records[i] = nil
	}
}
