package relay

import (
	"hash/maphash"
	"sync"
	"time"
)

// Limits are the relay's quotas (L2-push §10.6). They live in memory: the first
// version is a single instance, where that is exact.
type Limits struct {
	// Each account on a device has a budget of its own for what it shows, a little
	// over what a Muu server sends (L2-push §9.3), and another for registering. A
	// device's ceiling is placesPerDevice+1 times that: see placeLimiter.
	VisiblePerAccountBurst   int `json:"visiblePerAccountBurst"`
	VisiblePerAccountPerHour int `json:"visiblePerAccountPerHour"`
	// Silent notifications belong to the device, and its accounts take turns.
	// Apple: "don't try to send more than two or three per hour", so three is
	// the ceiling whatever the number of accounts. FCM refills its collapsible
	// ones every three minutes, twenty an hour.
	SilentPerAPNsDevicePerHour int `json:"silentPerApnsDevicePerHour"`
	SilentPerFCMDevicePerHour  int `json:"silentPerFcmDevicePerHour"`
	RequestsPerKeyPerSecond    int `json:"requestsPerKeyPerSecond"`
	RequestsPerKeyBurst        int `json:"requestsPerKeyBurst"`
	// An address may send for several servers, so its limit is over a key's, and
	// is a minute's worth at once. The clients whose address the relay cannot see
	// have one ceiling together.
	RequestsPerAddressPerSecond int `json:"requestsPerAddressPerSecond"`
	RequestsUnseenPerSecond     int `json:"-"`

	RegistrationsPerAddressPerHour int `json:"registrationsPerAddressPerHour"`
	RegistrationsPerNetworkPerHour int `json:"registrationsPerNetworkPerHour"` // an IPv6 /48
	RegistrationsPerAccountPerHour int `json:"registrationsPerAccountPerHour"`
	// RegistrationsUnseenPerMinute is for all the clients whose address the relay
	// cannot see, together: see Server.client.
	RegistrationsUnseenPerMinute int `json:"-"`

	// InvalidTokensPerAddressPerHour protects the relay's connection to Apple,
	// which is dropped after too many BadDeviceToken answers. Going over it
	// pauses the address, never the key: see §10.6 for why.
	InvalidTokensPerAddressPerHour int `json:"-"`
	// InvalidTokensPerMinute is for each platform, whoever sends them. Going over
	// it makes the relay cautious for a while: see invalidToken. It is well over
	// what one address can send, so that one address cannot cause it. Apple does
	// not publish how many it tolerates; the figure is ours.
	InvalidTokensPerMinute int `json:"-"`

	// Concurrent bounds the deliveries in flight to each platform; beyond it the
	// answer is 503. It is not shared, so that a platform that hangs takes only
	// its own places.
	Concurrent int `json:"-"`
}

// DefaultLimits are the published values.
func DefaultLimits() Limits {
	return Limits{
		VisiblePerAccountBurst:         12,
		VisiblePerAccountPerHour:       45,
		SilentPerAPNsDevicePerHour:     3,
		SilentPerFCMDevicePerHour:      12,
		RequestsPerKeyPerSecond:        5,
		RequestsPerKeyBurst:            300,
		RequestsPerAddressPerSecond:    10,
		RequestsUnseenPerSecond:        500,
		RegistrationsPerAddressPerHour: 10,
		RegistrationsPerNetworkPerHour: 100,
		RegistrationsPerAccountPerHour: 4,
		RegistrationsUnseenPerMinute:   60,
		InvalidTokensPerAddressPerHour: 100,
		InvalidTokensPerMinute:         300,
		Concurrent:                     128,
	}
}

const (
	// invalidTokenPause is how long an address over that limit is held off.
	invalidTokenPause = 10 * time.Minute
	// deadTokenMemory is how long the relay answers for the platform about a
	// token it has called invalid. Junk is then asked about once, not every time.
	deadTokenMemory = time.Hour
	// caution is how long the relay stays wary after a flood of invalid tokens,
	// and youngEndpoint is what it is wary of: endpoints made since yesterday,
	// which is what a flood is made of.
	caution       = 10 * time.Minute
	youngEndpoint = 24 * time.Hour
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

const (
	tableSets = 1 << 13
	tableWays = 8
)

// table remembers a moment for each of many keys, in a fixed amount of memory.
//
// It has room for 65,536 and no state in which it is full. When a key's place is
// taken, the newcomer takes over the entry closest to being worthless, so what is
// lost is somebody's nearly expired debt, and never anybody's service.
//
// An entry holds its whole key, and only that key is judged by it. So no key can
// be refused for what another one did, however many there are and wherever they
// fall: TestNobodyPaysForAnother.
type table struct {
	seed maphash.Seed

	mu   sync.Mutex
	sets [][tableWays]entry
}

type entry struct {
	key   string
	until allowance // in the past, the entry means nothing
}

func newTable() *table {
	return &table{seed: maphash.MakeSeed(), sets: make([][tableWays]entry, tableSets)}
}

// find returns key's entry, or nil and the one it may take over. t.mu is held.
func (t *table) find(key string) (mine, spare *entry) {
	set := &t.sets[maphash.String(t.seed, key)%tableSets]
	spare = &set[0]
	for i := range set {
		if set[i].key == key {
			return &set[i], nil
		}
		if set[i].until < spare.until {
			spare = &set[i]
		}
	}
	return nil, spare
}

// at returns key's entry, making one if there is none.
func (t *table) at(key string) *entry {
	mine, spare := t.find(key)
	if mine == nil {
		*spare = entry{key: key}
		mine = spare
	}
	return mine
}

// quotas gives every key a token bucket of the same size.
type quotas struct {
	*table
	burst int
	every time.Duration
}

func newQuotas(burst int, every time.Duration) *quotas {
	return &quotas{table: newTable(), burst: burst, every: every}
}

// take spends one unit of key's, or says how long until there is one.
func (q *quotas) take(key string, now time.Time) (bool, time.Duration) {
	q.mu.Lock()
	defer q.mu.Unlock()
	return q.at(key).until.take(q.burst, q.every, now)
}

// marks remembers that something holds for a key until a moment.
type marks struct{ *table }

func newMarks() marks { return marks{newTable()} }

func (m marks) set(key string, until time.Time) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.at(key).until = allowance(until.UnixNano())
}

func (m marks) remaining(key string, now time.Time) time.Duration {
	m.mu.Lock()
	defer m.mu.Unlock()
	mine, _ := m.find(key)
	if mine == nil {
		return 0
	}
	return max(0, time.Duration(int64(mine.until)-now.UnixNano()))
}
