package relay

import (
	"sync"
	"time"
)

// fairLimiter divides a device's hourly budget among the parties that use it, so
// that no party can spend what another one needs.
//
// A party is whoever the budget must be fair between: for visible notifications,
// a server; for silent ones, an account of a server. While one party is alone it
// may use its whole allowance. Each further one that shows up brings the share
// of all of them down to an equal part of the ceiling.
type fairLimiter struct {
	ceiling  int // per device
	perParty int // however few parties there are
	// strict makes the ceiling absolute. Without it a party below its share is
	// served even if others, earlier and with bigger shares, used the ceiling up:
	// a newcomer is then never shut out by who came first.
	strict bool
	// memory is how long a party that has gone quiet still counts, and keeps its
	// share reserved.
	memory time.Duration

	mu      sync.Mutex
	devices map[string]map[string]*party
	parties int
	swept   time.Time
}

type party struct {
	events []time.Time // within the last hour, oldest first
	seen   time.Time
}

func newFairLimiter(ceiling, perParty int, strict bool, memory time.Duration) *fairLimiter {
	return &fairLimiter{
		ceiling: ceiling, perParty: perParty, strict: strict, memory: memory,
		devices: make(map[string]map[string]*party),
	}
}

// take spends one unit of who's share of device, or says how long until it can.
// An attempt that is refused still makes who a party.
func (l *fairLimiter) take(device, who string, now time.Time) (bool, time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()

	parties := l.devices[device]
	for name, p := range parties {
		for len(p.events) > 0 && now.Sub(p.events[0]) >= time.Hour {
			p.events = p.events[1:]
		}
		if name != who && now.Sub(p.seen) >= l.memory && len(p.events) == 0 {
			delete(parties, name)
			l.parties--
		}
	}
	p := parties[who]
	if p == nil {
		if l.parties >= maxTracked && !l.sweepLocked(now) {
			return false, saturatedRetry
		}
		if parties = l.devices[device]; parties == nil { // the sweep may have dropped it
			parties = make(map[string]*party)
			l.devices[device] = parties
		}
		p = &party{}
		parties[who] = p
		l.parties++
	}
	p.seen = now

	share := min(l.perParty, (l.ceiling+len(parties)-1)/len(parties))
	if used := len(p.events); used >= share {
		return false, p.events[used-share].Add(time.Hour).Sub(now)
	}
	if l.strict {
		total, oldest := 0, now
		for _, other := range parties {
			total += len(other.events)
			if len(other.events) > 0 && other.events[0].Before(oldest) {
				oldest = other.events[0]
			}
		}
		if total >= l.ceiling {
			return false, oldest.Add(time.Hour).Sub(now)
		}
	}
	p.events = append(p.events, now)
	return true, 0
}

func (l *fairLimiter) sweep(now time.Time) {
	l.mu.Lock()
	defer l.mu.Unlock()
	l.sweepLocked(now)
}

func (l *fairLimiter) sweepLocked(now time.Time) bool {
	if now.Sub(l.swept) >= time.Second {
		l.swept = now
		for device, parties := range l.devices {
			for name, p := range parties {
				if now.Sub(p.seen) >= max(l.memory, time.Hour) {
					delete(parties, name)
					l.parties--
				}
			}
			if len(parties) == 0 {
				delete(l.devices, device)
			}
		}
	}
	return l.parties < maxTracked
}
