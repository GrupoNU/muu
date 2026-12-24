package jmaphttp

import (
	"context"
	"errors"
	"math/rand/v2"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/GrupoNU/muu/internal/imap"
)

// What every attempt at a password goes through, in the webmail and on the
// sign-in page for apps alike (docs/specs/L2-device-sessions.md §5.5).
//
// It is paid for on the way in and settled on the way out. Paid for only
// afterwards, a hundred attempts sent together would all find the limits
// untouched. And whatever sets an attempt at a mailbox that exists apart from
// one at a mailbox that does not has to happen in between, where nothing can be
// seen: both wait in the same places, hold the same tokens, leave after times
// that cannot be told apart, and are charged as they leave.

const (
	// maxPasswordBytes is far above any password, and far below the length at
	// which Dovecot hangs up on the command instead of answering it. An attempt
	// that ends without an answer is one that tells nothing, and whoever could
	// cause them at will could learn from what comes after.
	maxPasswordBytes = 1024
	// maxLoginNameBytes is the longest mail address (RFC 5321 §4.5.3.1.3).
	maxLoginNameBytes = 254

	// maxAttemptQueue is how many attempts for one address and mailbox may wait
	// for the one in progress.
	maxAttemptQueue = 3
	// maxAttemptsPerIP and maxAttempts bound the attempts in progress, waiting
	// ones included. Cached credentials never get here.
	maxAttemptsPerIP = 32
	maxAttempts      = 256

	// attemptPatience is how long an attempt waits for the limits when all that
	// is missing is held by others who may give it back: an office whose
	// webmails all sign in again after a restart.
	attemptPatience = 3 * time.Second
	patienceStep    = 20 * time.Millisecond

	// crowdedWait is the Retry-After when there are too many attempts.
	crowdedWait = 5 * time.Second
	// budgetWait is the Retry-After when the global budget is spent.
	budgetWait = 30 * time.Second
)

// throttledError is an attempt that was not made. It is decided by what this
// client, or everybody, did before, so it says nothing about the mailbox.
type throttledError struct {
	wait   time.Duration
	detail string
	// global is the budget shared by everybody.
	global bool
}

func (e *throttledError) Error() string { return "jmaphttp: " + e.detail }

// attempt is one that was let in. settle ends it, exactly once.
type attempt struct {
	a           *Authenticator
	ip, lockKey string
	where       string
	started     time.Time
	budget      bool
	leave       []func()
}

// begin lets an attempt in, or says why not.
func (a *Authenticator) begin(ctx context.Context, ip, userKey, where string) (*attempt, error) {
	t := &attempt{a: a, ip: ip, lockKey: ip + "|" + userKey, where: where}
	perIP := 0
	if a.failureShare != nil {
		perIP = maxAttemptsPerIP
	}
	leaveRoom, ok := a.room.enter(ip, perIP)
	if !ok {
		return nil, &throttledError{wait: crowdedWait, detail: "too many sign-ins at once; retry later"}
	}
	t.leave = append(t.leave, leaveRoom)
	leaveQueue, ok := a.queue.enter(t.lockKey)
	if !ok {
		t.end()
		return nil, &throttledError{wait: crowdedWait, detail: "too many sign-ins at once for this account; retry later"}
	}
	t.leave = append(t.leave, leaveQueue)

	if wait := a.lockout.lockedFor(t.lockKey); wait > 0 {
		t.end()
		return nil, &throttledError{wait: wait, detail: "too many failed attempts for this account; retry later"}
	}
	if a.failureShare != nil {
		wait, ok := a.patiently(func() (time.Duration, bool, bool) { return a.failureShare.hold(ip) })
		if !ok {
			t.end()
			return nil, &throttledError{wait: wait, detail: "too many failed attempts from this address; retry later"}
		}
	}
	if t.budget = a.lockout.reserveBudget(); !t.budget && !a.knownAddress(ctx, ip, userKey) {
		_, t.budget = a.patiently(func() (time.Duration, bool, bool) {
			ok := a.lockout.reserveBudget()
			return budgetWait, ok, a.lockout.budgetHeld()
		})
		if !t.budget {
			if a.failureShare != nil {
				a.failureShare.release(ip, true)
			}
			t.end()
			return nil, &throttledError{wait: budgetWait, global: true, detail: "authentication is temporarily rate-limited; retry later"}
		}
	}
	t.started = a.now()
	return t, nil
}

// patiently repeats take while it fails for want of something others hold.
func (a *Authenticator) patiently(take func() (wait time.Duration, ok, held bool)) (time.Duration, bool) {
	deadline := time.Now().Add(a.patience)
	for {
		wait, ok, held := take()
		if ok || !held || !time.Now().Before(deadline) {
			return wait, ok
		}
		time.Sleep(patienceStep)
	}
}

func (t *attempt) end() {
	for i := len(t.leave) - 1; i >= 0; i-- {
		t.leave[i]()
	}
	t.leave = nil
}

// hold is what the answer waits for before it leaves.
type hold int

const (
	// holdNone: a password was accepted, or nothing about one was decided.
	holdNone hold = iota
	// holdFloor: told to somebody who proved to know a password.
	holdFloor
	// holdRefusal: a wrong password, or what has to look like one.
	holdRefusal
	// holdNoVerdict: passwords cannot be checked, or what has to look like it.
	holdNoVerdict
)

// settlement is how an attempt ended.
type settlement struct {
	hold hold
	// asked says a LOGIN gave this answer; false, that there was none and it
	// has to pass for one.
	asked bool
	// charged keeps the failure on the budgets, and strike on the lockout of
	// this address and mailbox.
	charged, strike bool
}

// settle waits, charges and lets the next one in, in that order.
func (t *attempt) settle(s settlement) {
	defer t.end()
	a := t.a
	a.wait(t.started, s, t.where)
	if t.budget {
		a.lockout.releaseBudget(!s.charged)
	}
	if a.failureShare != nil {
		a.failureShare.release(t.ip, !s.charged)
	}
	if s.strike {
		a.lockout.recordFailure(t.lockKey)
	}
}

// freeBudget gives the global token back before the wait. Only for a failure
// that will not be charged and that anybody can cause at no cost: holding the
// token, a handful of them would keep it from everybody else.
func (t *attempt) freeBudget() {
	if t.budget {
		t.a.lockout.releaseBudget(true)
		t.budget = false
	}
}

// FloorRecorder is an optional extension of SigninRecorder: how long Dovecot
// takes to refuse a password, which is what the floor has to be above.
type FloorRecorder interface {
	ObserveSigninRefusal(where string, d time.Duration)
	// IncSigninFloorExceeded counts one that took longer than the floor.
	IncSigninFloorExceeded(where string)
}

// wait holds an answer back. One that Dovecot gave leaves no sooner than the
// floor. One that it did not give waits for as long as some recent one did,
// taken at random: always leaving at the floor exactly would tell it from the
// ones that now and then take longer.
func (a *Authenticator) wait(started time.Time, s settlement, where string) {
	if s.hold == holdNone {
		return
	}
	took := a.now().Sub(started)
	target := a.floor
	recent := &a.refusals
	if s.hold == holdNoVerdict {
		recent = &a.noVerdicts
	}
	switch {
	case s.hold == holdFloor:
	case s.asked:
		recent.add(took)
		if rec, ok := a.recorder.(FloorRecorder); ok && s.hold == holdRefusal {
			rec.ObserveSigninRefusal(where, took)
			if took > a.floor {
				rec.IncSigninFloorExceeded(where)
			}
		}
	default:
		target = max(target, recent.pick())
	}
	if took < target {
		a.sleep(target - took)
	}
}

// recentTimes are the last few times something took.
type recentTimes struct {
	mu    sync.Mutex
	times [64]time.Duration
	n     int
}

func (r *recentTimes) add(d time.Duration) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.times[r.n%len(r.times)] = d
	r.n++
}

// pick returns one of them at random, zero if there is none.
func (r *recentTimes) pick() time.Duration {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.n == 0 {
		return 0
	}
	return r.times[rand.IntN(min(r.n, len(r.times)))]
}

// sendable reports whether a name and a password can go into a LOGIN. What
// cannot is refused as wrong, whoever it was for.
func sendable(user, password string) bool {
	return len(user) <= maxLoginNameBytes && len(password) <= maxPasswordBytes &&
		!strings.ContainsFunc(user, unicode.IsControl) && !strings.ContainsFunc(password, unicode.IsControl)
}

// errNoVerdict is the answer for a mailbox Muu does not serve while passwords
// cannot be checked: what one that it does serve gets.
var errNoVerdict = errors.New("jmaphttp: the last LOGIN got no verdict")

// login is the one way to the validator, and keeps note of whether passwords
// are being checked at all, whoever's this one was.
//
// That note is what a mailbox Muu does not serve is answered from. It never
// gets a LOGIN, so it cannot find out by itself that Mailcow is not checking
// passwords just now; and if it were called wrong while the others are told to
// come back later, the difference would say which mailboxes exist. The note has
// no expiry: with one, every time it ran out would be a chance to ask again.
//
// Only Dovecot saying so turns it on. An attempt that ended without an answer
// may have been made to; whether Dovecot is there at all is asked of it anew each
// time (unchecked).
//
// What is left: the attempt that finds out. One mailbox can be told apart each
// time the check stops working and each time it comes back.
func (a *Authenticator) login(ctx context.Context, user, pass string) (bool, error) {
	lctx, cancel := context.WithTimeout(ctx, validateTimeout)
	defer cancel()
	valid, err := a.validator.Validate(lctx, user, pass)
	switch {
	case err == nil:
		a.failing.Store(false)
	case errors.Is(err, imap.ErrAuthTemporary):
		a.failing.Store(true)
	}
	return valid, err
}

// unchecked reports whether a LOGIN would get no verdict now, for a mailbox that
// is not given one.
func (a *Authenticator) unchecked(ctx context.Context) bool {
	if a.failing.Load() {
		return true
	}
	probe, ok := a.validator.(ReachabilityChecker)
	if !ok {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, reachableTimeout)
	defer cancel()
	return probe.Reachable(ctx) != nil
}

// reachableTimeout bounds one connection to Dovecot.
const reachableTimeout = 3 * time.Second

// accountKey renders an id as a limiter key.
func accountKey(id int64) string { return strconv.FormatInt(id, 10) }

// waitingRoom counts the attempts in progress.
type waitingRoom struct {
	mu    sync.Mutex
	total int
	perIP map[string]int
}

// enter counts one more, unless there is no room. maxPerIP zero means there is
// no telling addresses apart, so only the total counts.
func (w *waitingRoom) enter(ip string, maxPerIP int) (leave func(), ok bool) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.total >= maxAttempts || maxPerIP > 0 && w.perIP[ip] >= maxPerIP {
		return nil, false
	}
	if w.perIP == nil {
		w.perIP = make(map[string]int)
	}
	w.total++
	w.perIP[ip]++
	return func() {
		w.mu.Lock()
		defer w.mu.Unlock()
		w.total--
		if w.perIP[ip]--; w.perIP[ip] == 0 {
			delete(w.perIP, ip)
		}
	}, true
}

// attemptQueue lets one attempt per key run at a time.
type attemptQueue struct {
	mu   sync.Mutex
	keys map[string]*queued
}

type queued struct {
	turn chan struct{}
	n    int
}

// enter waits for the key's turn and returns how to give it back; ok is false
// when too many are waiting already.
func (q *attemptQueue) enter(key string) (leave func(), ok bool) {
	q.mu.Lock()
	if q.keys == nil {
		q.keys = make(map[string]*queued)
	}
	e := q.keys[key]
	if e == nil {
		e = &queued{turn: make(chan struct{}, 1)}
		q.keys[key] = e
	}
	if e.n > maxAttemptQueue {
		q.mu.Unlock()
		return nil, false
	}
	e.n++
	q.mu.Unlock()

	e.turn <- struct{}{}
	return func() {
		<-e.turn
		q.mu.Lock()
		defer q.mu.Unlock()
		if e.n--; e.n == 0 {
			delete(q.keys, key)
		}
	}, true
}
