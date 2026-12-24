package push

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"maps"
	"math/rand/v2"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
	syncengine "github.com/GrupoNU/muu/internal/sync"
	"github.com/GrupoNU/muu/internal/webpush"
)

// From a stored mail to a request (L2-push §7, §8).

const (
	// leaseMargin is what a claim lasts beyond its requests: time to write down
	// what came of them.
	leaseMargin = 5 * time.Second
	// maxPerRound is how many notifications one account may cause at once.
	maxPerRound = 3
	// queueRead is how many queued mails are read for one round.
	queueRead = 5000

	// joinedQuiet is how long mail that comes in bulk must have stopped coming
	// before it is told: a pass is stored a hundred messages at a time, and a
	// server that was away has several folders to go through. joinedWait bounds
	// the wait.
	joinedQuiet = 5 * time.Second
	joinedWait  = time.Minute

	// disownedMemory is how far back a service's disowned endpoints are counted
	// together: past the longest wait for a second word, so that they are all
	// still there when the first of them gets it.
	disownedMemory = 90 * time.Minute
	// disownedByAll is how long a service has to go on disowning a subscription,
	// while it accepts nothing for anybody, before it is believed; meanwhile it is
	// asked every disownedRetry.
	disownedByAll = 7 * 24 * time.Hour
	disownedRetry = 24 * time.Hour
	// deadStreak failures at least, and not only days, make a subscription dead.
	deadStreak = 10
	// maxRejections is how many times a refused notification is tried again.
	maxRejections = 3
	// suspendAfter notifications in a row given up suspend the subscription.
	suspendAfter = 5
	// endedRetry is when a subscription whose session is over is looked at
	// again. Its session's hook destroys it well before.
	endedRetry = time.Minute

	verificationTTL     = 5 * time.Minute
	verificationRetries = 2
)

// backoff is how long to wait after so many failures in a row (§8.3).
var backoff = []time.Duration{5 * time.Second, 15 * time.Second, time.Minute, 5 * time.Minute, 15 * time.Minute, time.Hour}

func backoffAfter(failures int) time.Duration {
	wait := backoff[min(max(failures, 0), len(backoff)-1)]
	return wait + time.Duration((rand.Float64()*0.4-0.2)*float64(wait))
}

// round takes everything one step further.
func (s *Service) round(ctx context.Context) {
	s.mu.Lock()
	arrived, changed := s.arrived, slices.Collect(maps.Keys(s.changed))
	s.arrived = nil
	clear(s.changed)
	s.mu.Unlock()
	stop := ctx.Done()
	if len(changed) > 0 {
		s.warn(ctx, "noting changed counters failed", s.opts.Store.TouchPushCounts(ctx, changed, s.opts.Now()))
	}
	if len(arrived) > 0 {
		// If this fails they are taken for abandoned in half a minute.
		s.warn(ctx, "releasing candidates failed", s.opts.Store.ReadyPushCandidates(ctx, arrived))
	}
	for ctx.Err() == nil {
		n, err := s.opts.Store.EvaluatePushCandidates(ctx, evaluateBatch, s.opts.Now(), s.isNews)
		if err != nil {
			s.warn(ctx, "evaluating candidates failed", err)
			break
		}
		if n < evaluateBatch {
			break
		}
	}
	s.warn(ctx, "evaluating notices failed", s.opts.Store.EvaluatePushNotices(ctx))
	s.finals(ctx)
	for ctx.Err() == nil {
		select {
		case s.slots <- struct{}{}:
		default:
			return // every worker is busy; the first to finish starts a round
		}
		deliver := func(ctx context.Context, p store.PushSubscription) { s.deliver(ctx, stop, p) }
		p, err := s.opts.Store.ClaimPush(ctx, s.opts.Now(), s.lease())
		if errors.Is(err, store.ErrNotFound) {
			// The mail first; a counter can wait.
			deliver = s.deliverCounts
			p, err = s.opts.Store.ClaimPushCount(ctx, s.opts.Now(), s.opts.SilentInterval, s.lease())
		}
		if err != nil {
			<-s.slots
			if !errors.Is(err, store.ErrNotFound) {
				s.warn(ctx, "claiming a subscription failed", err)
			}
			return
		}
		s.flying.Go(func() {
			defer s.signal()
			defer func() { <-s.slots }()
			// A request that has left is seen through, also while stopping.
			s.contained("delivery", func() { deliver(context.WithoutCancel(ctx), p) })
		})
	}
}

// lease covers a request and its repetition with a new token.
func (s *Service) lease() time.Duration { return 2*s.opts.SendTimeout + leaseMargin }

// isNews decides whether a candidate is queued for a subscription.
func (s *Service) isNews(p store.PushSubscription, c store.PushCandidate) bool {
	cfg, ok := s.emailConfig(&p, c.Message.AccountID)
	if !ok {
		return false
	}
	why := s.suppressed(cfg, &c.Message)
	if why != "" {
		s.opts.Recorder.Suppressed(why)
	}
	return why == ""
}

// emailConfig is what the subscription asked for about an account's mail.
func (s *Service) emailConfig(p *store.PushSubscription, accountID int64) (cfg emailPushConfig, ok bool) {
	raw, ok := p.EmailPush[accountID]
	if !ok {
		return cfg, false
	}
	// It was validated when it was stored.
	if err := json.Unmarshal(raw, &cfg); err != nil {
		s.log.Error("push: a subscription's emailPush does not decode", "subscription_id", p.ID)
		return cfg, false
	}
	return cfg, true
}

// suppressed says why a mail, as it is NOW, is not worth a notification, or ""
// if it is (§7.2). It is asked when the mail arrives and again when the
// notification is about to leave.
func (s *Service) suppressed(cfg emailPushConfig, m *store.PushMessage) string {
	if why := notCurrent(cfg, m); why != "" {
		return why
	}
	switch {
	case m.Muted && syncengine.MuteSilences(m.Addresses, m.OwnAddresses):
		return "muted" // S-6, whether or not the archiver could move it
	case m.SentFromHere && fromOneself(m):
		return "own_copy" // S-7
	case s.tooOld(m.ReceivedAt):
		return "old" // S-11
	}
	return ""
}

// tooOld reports whether something is past being told about. Nothing is while the
// clock may be days ahead.
func (s *Service) tooOld(at time.Time) bool {
	return at.Before(s.opts.Now().Add(-s.opts.CatchUpMaxAge)) && !s.opts.ClockDoubtful()
}

// notCurrent says why a mail is nothing to be told about any more, or "". It is
// also what makes a notification that was shown out of date.
func notCurrent(cfg emailPushConfig, m *store.PushMessage) string {
	switch {
	case !m.AccountLive:
		return "account" // S-13
	case m.Gone, m.Flags&store.FlagDeleted != 0:
		return "gone" // S-5
	case m.Flags&store.FlagSeen != 0:
		return "read" // S-4
	case slices.Contains([]store.MailboxRole{store.RoleJunk, store.RoleTrash, store.RoleDrafts, store.RoleSent}, m.MailboxRole),
		strings.EqualFold(m.MailboxName, mail.SnoozeMailboxName):
		return "folder" // S-3, also when the filter names it
	case !cfg.Filter.matches(m.MailboxID):
		return "filter" // S-2, and S-5 for a mail moved since
	}
	return ""
}

// fromOneself reports whether the user is the one sender of a mail.
func fromOneself(m *store.PushMessage) bool {
	from := senders(m.Addresses)
	return len(from) == 1 && slices.ContainsFunc(m.OwnAddresses, func(own string) bool {
		return strings.EqualFold(own, from[0].Email)
	})
}

// reach opens a subscription: where it is, who may read what is sent there, and
// who signs. what names the step that failed.
func (s *Service) reach(ctx context.Context, p *store.PushSubscription) (t target, sec secret, what string, err error) {
	if sec, err = s.open(p); err != nil {
		return t, sec, "opening the subscription", err
	}
	t.endpoint, t.service = sec.URL, p.Service
	if t.to, err = webpush.ParseRecipient(sec.P256DH, sec.Auth); err != nil {
		return t, sec, "reading the subscription's keys", err
	}
	if t.signer, err = s.signerOf(ctx, p.VAPIDKeyID); err != nil {
		return t, sec, "loading the VAPID key", err
	}
	if t.url, err = url.Parse(sec.URL); err != nil {
		// It was parsed when it was accepted; this error would quote it.
		return t, sec, "reading the endpoint", errEndpoint
	}
	return t, sec, "", nil
}

// due is what there is to tell about an account.
type due struct {
	mail    []store.QueuedPush
	notices []store.QueuedPush
}

// deliver sends a claimed subscription what it is due. stop ends it between
// requests.
func (s *Service) deliver(ctx context.Context, stop <-chan struct{}, p store.PushSubscription) {
	log := s.log.With("subscription_id", p.ID, "service", p.Service)
	release := func(notBefore time.Time) {
		if err := s.opts.Store.ReleasePush(ctx, &p, notBefore); err != nil {
			log.Warn("push: releasing a subscription failed", "error", err)
		}
	}
	later := func(what string, err error) {
		// It counts as a failure of the subscription: what is broken here may
		// stay broken, and must not be tried every few seconds for ever.
		now := s.opts.Now()
		streak, _ := p.FailuresAt(now)
		until := now.Add(backoffAfter(streak))
		log.Warn("push: "+what+" failed; the notification waits", "error", err, "retry_in", until.Sub(now).Round(time.Second))
		if err := s.opts.Store.FailPush(ctx, &p, 0, store.PushFailure{VisibleUntil: until}, now); err != nil {
			log.Warn("push: recording a failure failed", "error", err)
		}
	}

	rows, err := s.opts.Store.QueuedPushes(ctx, p.ID, queueRead, s.opts.Now())
	if err != nil {
		later("reading the queue", err)
		return
	}
	accounts, dropped := map[int64]*due{}, []int64{}
	of := func(accountID int64) *due {
		if accounts[accountID] == nil {
			accounts[accountID] = &due{}
		}
		return accounts[accountID]
	}
	configs := map[int64]emailPushConfig{}
	for _, r := range rows {
		id := r.Message.AccountID
		if r.NoticeKind != "" {
			if why := s.noticeDue(&r); why != "" {
				s.opts.Recorder.Suppressed(why)
				dropped = append(dropped, r.ID)
			} else {
				d := of(id)
				d.notices = append(d.notices, r)
			}
			continue
		}
		cfg, known := configs[id]
		if !known {
			if cfg, known = s.emailConfig(&p, id); !known {
				dropped = append(dropped, r.ID)
				continue
			}
			configs[id] = cfg
		}
		if why := s.suppressed(cfg, &r.Message); why != "" {
			s.opts.Recorder.Suppressed(why)
			dropped = append(dropped, r.ID)
			continue
		}
		d := of(id)
		d.mail = append(d.mail, r)
	}
	if len(dropped) > 0 {
		if err := s.opts.Store.DropQueuedPushes(ctx, dropped); err != nil {
			later("dropping what is no longer due", err)
			return
		}
	}
	if len(accounts) == 0 {
		release(time.Time{})
		return
	}

	t, _, what, err := s.reach(ctx, &p)
	if err != nil {
		later(what, err)
		return
	}

	var wait time.Time // until when something is better held back
	for accountID, d := range accounts {
		if ok, err := s.reaches(ctx, p.SessionID, accountID); err != nil {
			later("checking the session", err)
			return
		} else if !ok {
			// Either the session is over, and the next question says so, or it
			// lost this account and not the others (§5.2).
			if live, err := s.opts.Sessions.ActiveDevice(ctx, p.SessionID); err != nil || !live {
				release(s.opts.Now().Add(endedRetry))
				return
			}
			if err := s.opts.Store.DetachPushAccount(ctx, p.ID, accountID); err != nil {
				later("detaching an account", err)
				return
			}
			continue
		}
		state, err := s.opts.Mail.EmailState(ctx, accountID)
		if err != nil {
			later("reading the mail state", err)
			return
		}
		cfg, known := configs[accountID]
		if !known {
			cfg, _ = s.emailConfig(&p, accountID)
		}
		if t.urgency = cfg.Urgency; t.urgency == "" {
			t.urgency = webpush.UrgencyNormal
		}
		box := &mailbox{accountID: accountID, state: state}
		if box.count, _, err = s.picture(ctx, &p, accountID); err != nil {
			later("counting", err)
			return
		}
		if box.count != nil {
			// The phone still shows what it was last sent: only a picture takes
			// anything away.
			last := p.LastCount[accountID]
			box.count.Live, box.count.Truncated, box.count.Updated = last.Live, last.Truncated, last.Updated
			box.told = last.Count
		}
		var notices []notification
		for _, r := range d.notices {
			n, err := s.composeNotice(r, box, cfg)
			if err != nil {
				later("writing a notice", err)
				return
			}
			notices = append(notices, n)
		}
		if len(d.mail) > 0 {
			mails, held := s.compose(d.mail, box, cfg, p.State == store.PushSuspended)
			if held {
				wait = s.opts.Now().Add(joinedQuiet)
			}
			notices = append(notices, mails...)
		}
		for _, n := range notices {
			select {
			case <-stop:
				release(time.Time{})
				return
			default:
			}
			t := t
			if n.notice != nil {
				t.urgency = webpush.UrgencyHigh
			}
			if !s.send(ctx, &p, n, box, t) {
				return // the claim is over, one way or another
			}
		}
	}
	release(wait)
}

// compose divides an account's queued mail into notifications. The ones that
// already have a number, because it is not known whether they arrived, are made
// again as they were: a mail added to one would be lost on a phone that did get
// it and discards the repetition.
//
// Mail that is late (S-10) or came in bulk (S-12) makes one notification that
// shows the newest and counts the others. held says that some is still coming
// in and was left for later. A suspended subscription gets one notification
// about everything.
func (s *Service) compose(due []store.QueuedPush, box *mailbox, cfg emailPushConfig, suspended bool) (out []notification, held bool) {
	render := func(m store.PushMessage, room int) json.RawMessage {
		return renderEmail(m, cfg.Properties, s.opts.Content, room)
	}
	summary := func(rows []store.QueuedPush) notification {
		slices.SortStableFunc(rows, func(a, b store.QueuedPush) int { return b.Message.ReceivedAt.Compare(a.Message.ReceivedAt) })
		n := pack(rows[:1], box, 1, render)[0]
		n.rows = rows
		return n
	}
	if suspended {
		return []notification{summary(due)}, false
	}
	now := s.opts.Now()
	late := func(r store.QueuedPush) bool { return r.Message.ReceivedAt.Before(now.Add(-s.opts.FreshWindow)) }
	for len(due) > 0 && due[0].Seq != 0 { // they come first, by number
		seq, end := due[0].Seq, 1
		for end < len(due) && due[end].Seq == seq {
			end++
		}
		n := pack(due[:end], box, 1, render)[0]
		n.repeat = seq
		out, due = append(out, n), due[end:]
	}

	// What was refused is tried again on its own, together as it was.
	refused := map[time.Time]int{}
	var fresh, joined []store.QueuedPush
	var again [][]store.QueuedPush
	for _, r := range due {
		if r.Attempts > 0 {
			i, seen := refused[r.NotBefore]
			if !seen {
				i = len(again)
				refused[r.NotBefore], again = i, append(again, nil)
			}
			again[i] = append(again[i], r)
		} else if late(r) || r.BatchSize > s.opts.BulkThreshold {
			joined = append(joined, r)
		} else {
			fresh = append(fresh, r)
		}
	}
	if len(joined) > 0 {
		first, last := joined[0].CreatedAt, joined[0].CreatedAt
		for _, r := range joined {
			if r.CreatedAt.Before(first) {
				first = r.CreatedAt
			}
			if r.CreatedAt.After(last) {
				last = r.CreatedAt
			}
		}
		if last.After(now.Add(-joinedQuiet)) && first.After(now.Add(-joinedWait)) {
			held, joined = true, nil
		}
	}
	if len(joined) > 0 {
		// After an outage nobody wants the unanswered one apart from the rest.
		// That it may be counted twice is the lesser evil.
		for len(out) > 0 && late(out[len(out)-1].rows[0]) {
			joined = append(joined, out[len(out)-1].rows...)
			out = out[:len(out)-1]
		}
		out = append(out, summary(joined))
	}
	out = append(out, pack(fresh, box, maxPerRound, render)...)
	for _, rows := range again {
		n := pack(rows, box, 1, render)[0]
		n.attempts = rows[0].Attempts
		out = append(out, n)
	}
	return out, held
}

// class is the only thing a push service knows about a notification (P-7).
type class int

const (
	visible class = iota
	silent
)

// target is where and how a subscription is reached.
type target struct {
	service  string
	endpoint string
	url      *url.URL
	to       webpush.Recipient
	signer   *webpush.Signer
	urgency  webpush.Urgency
	topic    string
}

// mailbox is what the notifications of a round say about their account.
type mailbox struct {
	accountID int64
	state     string
	// count is the picture the phone will have, or nil if it did not ask.
	count *store.PushCount
	// told is the last number it was told.
	told int64
}

// attempt makes a request, if the origin is taking any, and tells the origin's
// breaker what came of it. body is asked for at the last moment. A nil answer
// means that nothing was sent: wait is when to come back.
func (s *Service) attempt(ctx context.Context, p *store.PushSubscription, c class, t target, ttl time.Duration, body func() ([]byte, error)) (a *answer, wait time.Time) {
	origin := webpush.Origin(t.url)
	s.origins.serves(origin, t.service)
	if ok, again := s.origins.admit(origin, s.opts.Now()); !ok {
		return nil, again
	}
	var got answer
	// Whatever happens in here, the origin gets its place back.
	defer func() {
		var opened bool
		opened, got.everyone = s.origins.done(origin, p.ID, got.verdict(), got.waitOr(backoff[0]), s.opts.Now())
		if a != nil {
			s.opts.Recorder.Sent(c.String(), p.Service, got.result())
		}
		if opened {
			s.log.Error("push: the push service is failing; requests to it are paused",
				"service", p.Service, "answer", got.word(), "code", knownCode(got.code))
		}
	}()
	plain, err := body()
	if err != nil {
		return nil, s.opts.Now().Add(crowded)
	}
	got = s.request(ctx, t, plain, ttl)
	if got.refusesUs() {
		// Before it counts, once more with a new token: a clock that runs
		// behind signs tokens that arrive expired (§5.4).
		t.signer.Forget(t.url)
		got = s.request(ctx, t, plain, ttl)
	}
	return &got, time.Time{}
}

// send makes one notification's request, and writes down what came of it. It
// reports whether the claim still holds; if not, it has been given up.
func (s *Service) send(ctx context.Context, p *store.PushSubscription, n notification, box *mailbox, t target) bool {
	log := s.log.With("subscription_id", p.ID, "service", p.Service)
	release := func(notBefore time.Time) bool {
		if err := s.opts.Store.ReleasePush(ctx, p, notBefore); err != nil {
			log.Warn("push: releasing a subscription failed", "error", err)
		}
		return false
	}

	// S-14, before every request and with the store's answer of this moment:
	// the hook that destroys the subscription may be seconds behind.
	live, err := s.opts.Sessions.ActiveDevice(ctx, p.SessionID)
	if err != nil || !live {
		if err != nil {
			log.Warn("push: checking the session failed; the notification waits", "error", err)
		}
		return release(s.opts.Now().Add(endedRetry))
	}

	var seq int64
	a, wait := s.attempt(ctx, p, visible, t, s.opts.AlertTTL, func() ([]byte, error) {
		// Not found: the budget is spent, or the subscription is not ours any
		// more.
		var err error
		if seq, err = s.opts.Store.ReservePush(ctx, p, n.ids(), n.repeat, s.opts.Now(), s.lease()); err != nil {
			if !errors.Is(err, store.ErrNotFound) {
				log.Warn("push: reserving a notification failed; it waits", "error", err)
			}
			return nil, err
		}
		if box.count != nil {
			box.count.Updated = after(box.count.Updated, s.opts.Now())
		}
		return n.body(box, seq), nil
	})
	if a == nil {
		return release(wait)
	}
	if a.accepted() && box.count != nil {
		// What it shows is live on the phone from now on.
		for _, id := range n.messages() {
			if !slices.Contains(box.count.Live, id) {
				box.count.Live = append(box.count.Live, id)
			}
		}
		picture := *box.count
		if n.notice != nil {
			picture.Count = box.told // a notice does not say it
		}
		box.told = picture.Count
		n.counts = map[int64]store.PushCount{box.accountID: picture}
	}
	return s.settle(ctx, p, visible, n, seq, *a)
}

// settle writes down what an answer means for the subscription and for the
// notification (§8.3), and reports whether the claim still holds.
func (s *Service) settle(ctx context.Context, p *store.PushSubscription, c class, n notification, seq int64, a answer) bool {
	log := s.log.With("subscription_id", p.ID, "service", p.Service)
	now := s.opts.Now()
	if a.accepted() {
		if err := s.opts.Store.AcceptPush(ctx, p.ID, n.ids(), n.counts, now); err != nil {
			// It will be sent again under the same number, which the phone
			// discards.
			log.Warn("push: recording an accepted notification failed", "error", err)
			return false
		}
		p.State, p.FailureStreak, p.RejectedStreak = store.PushActive, 0, 0
		p.FailingSince, p.LastFailureAt, p.NotFoundAt = nil, nil, nil
		s.opts.Recorder.Latency(c.String(), now.Sub(n.oldest()))
		log.Debug("push: notification accepted", "seq", seq, "mails", len(n.rows), "latency", now.Sub(n.oldest()))
		return true
	}

	// With the clock in doubt no word is noted, and none is acted on.
	inDoubt := s.opts.ClockDoubtful()
	full := a.verdict() == originFull
	doubt, condemned := a.condemns()
	believed := false
	if condemned && !inDoubt {
		believed, doubt = s.believes(ctx, p, doubt, now)
	}
	switch {
	case believed,
		!inDoubt && !full && !a.everyone && s.dead(ctx, p, now):
		s.destroyed.add(p.Service, now)
		reason := store.PushEndDead
		if condemned {
			if reason = store.PushEndGone; a.code == codeKeyMismatch {
				reason = store.PushEndKeyMismatch
			}
		}
		gone, err := s.opts.Store.DestroyPushSubscription(ctx, p.ID, 0, reason)
		s.destroyedFor(gone)
		if err != nil {
			log.Warn("push: destroying a subscription failed", "error", err)
			return false
		}
		log.Info("push: the endpoint is of no use any more; the subscription was destroyed", "answer", a.word(), "code", knownCode(a.code))
		return false
	case a.rejects() && c == visible:
		return s.rejected(ctx, p, n, seq, a, now)
	}

	streak, _ := p.FailuresAt(now)
	wait := now.Add(a.waitOr(backoffAfter(streak)))
	f := store.PushFailure{FreeNumber: !a.sent || a.status != 0 && a.status < 500, Blameless: full || a.everyone, Recount: c == silent, VisibleUntil: wait, SilentUntil: wait}
	switch {
	case condemned:
		wait = now.Add(doubt)
		f.NotFound, f.VisibleUntil, f.SilentUntil = !inDoubt, wait, wait
	case a.status == http.StatusTooManyRequests && !full:
		// Holding one class back says nothing about the other: to an iPhone a
		// refused counter is the ordinary thing, and must not delay the mail.
		// Nor does it say that the subscription is failing.
		if c == silent {
			f.VisibleUntil, f.Blameless = time.Time{}, true
		} else {
			f.SilentUntil = time.Time{}
		}
	case a.rejects():
		f.VisibleUntil = time.Time{}
	}
	level := slog.LevelWarn
	if a.refusesUs() {
		level = slog.LevelError // nobody of this installation is being told anything
	}
	log.Log(ctx, level, "push: a notification was not accepted; it waits", "answer", a.word(), "code", knownCode(a.code),
		"failures", streak+1, "retry_in", wait.Sub(now).Round(time.Second))
	if err := s.opts.Store.FailPush(ctx, p, seq, f, now); err != nil {
		log.Warn("push: recording a failed notification failed", "error", err)
	}
	return false
}

// rejected handles an answer that finds fault with the notification: 400, 413,
// or a redirect. It is tried again by itself, so that the others do not wait for
// it, and then given up. A subscription all of whose notifications end like that
// is suspended, which only means that it goes on one at a time and slowly.
func (s *Service) rejected(ctx context.Context, p *store.PushSubscription, n notification, seq int64, a answer, now time.Time) bool {
	log := s.log.With("subscription_id", p.ID, "service", p.Service, "answer", a.word(), "code", knownCode(a.code))
	if p.State == store.PushSuspended {
		wait := suspendedWait(p.RejectedStreak + 1)
		log.Warn("push: a suspended subscription is refused again; its notifications wait", "retry_in", wait)
		if err := s.opts.Store.FailPush(ctx, p, seq, store.PushFailure{FreeNumber: true, Rejected: true, VisibleUntil: now.Add(wait)}, now); err != nil {
			log.Warn("push: recording a failed notification failed", "error", err)
		}
		return false
	}
	if n.attempts < maxRejections || s.opts.ClockDoubtful() {
		log.Warn("push: a notification was refused; it will be tried again", "attempt", n.attempts+1)
		if err := s.opts.Store.RejectPush(ctx, p, n.ids(), seq, now.Add(backoffAfter(n.attempts)), now); err != nil {
			log.Warn("push: recording a refused notification failed", "error", err)
			return false
		}
		return true
	}
	suspended, err := s.opts.Store.DiscardPush(ctx, p, n.ids(), seq, suspendAfter, now.Add(suspendedWait(suspendAfter)))
	if err != nil {
		log.Warn("push: discarding a notification failed", "error", err)
		return false
	}
	reason := "bad_request"
	if a.status == http.StatusRequestEntityTooLarge {
		reason = "too_large"
	}
	s.opts.Recorder.Dropped(reason)
	log.Error("push: a notification was refused for good and discarded", "mails", len(n.rows), "suspended", suspended)
	p.RejectedStreak++
	return !suspended
}

// suspendedWait is an hour for a subscription just suspended, and twice as long
// each time it is refused after that, up to a day.
func suspendedWait(streak int) time.Duration {
	wait := time.Hour
	for range streak - suspendAfter {
		if wait *= 2; wait >= 24*time.Hour {
			return 24 * time.Hour
		}
	}
	return wait
}

// dead reports whether a subscription has failed without a pause for so long that
// it is given up. It takes a service that has worked for somebody meanwhile: a
// relay that is away for a month ends nobody's subscription.
func (s *Service) dead(ctx context.Context, p *store.PushSubscription, now time.Time) bool {
	streak, since := p.FailuresAt(now)
	if streak < deadStreak || now.Sub(since) < s.opts.DeadAfter || !s.trusted(ctx, p.Service, now) {
		return false
	}
	worked, err := s.opts.Store.PushServiceWorked(ctx, p.Service, since)
	if err != nil {
		s.warn(ctx, "looking for the service's last success failed", err)
	}
	return worked
}

// oldest is when the first of the mails reached the store.
func (n notification) oldest() time.Time {
	out := n.rows[0].CreatedAt
	for _, r := range n.rows {
		if r.CreatedAt.Before(out) {
			out = r.CreatedAt
		}
	}
	return out
}

// condemns says that an answer means the end of the subscription, and how long
// to wait before believing it: a second answer has to say the same.
//
// 404 is the relay's word for several things, one of them its own trouble; 410
// is the platform's about the phone, and a wrong key does not mend itself, so
// those two are asked again soon.
func (a answer) condemns() (wait time.Duration, yes bool) {
	switch {
	case a.status == http.StatusNotFound:
		return time.Hour, true
	case a.status == http.StatusGone, a.status == http.StatusForbidden && a.code == codeKeyMismatch:
		return 10 * time.Minute, true
	}
	return 0, false
}

// believes decides whether a subscription is destroyed on the word of its
// service, or else when to ask again. It cannot be undone until its owner opens
// the app (§8.3).
//
// The service must have said so before, at least wait ago, and have taken
// something for another phone since: one that says it of everybody has been
// restored from an old copy, or has lost its key, and it is the installation
// with one phone that would not notice. It may not be saying it of many, either.
func (s *Service) believes(ctx context.Context, p *store.PushSubscription, wait time.Duration, now time.Time) (yes bool, again time.Duration) {
	if p.NotFoundAt == nil || now.Sub(*p.NotFoundAt) < wait {
		return false, wait
	}
	worked, err := s.opts.Store.PushServiceWorked(ctx, p.Service, *p.NotFoundAt)
	switch {
	case err != nil:
		s.warn(ctx, "looking for the service's last success failed", err)
		return false, wait
	case worked:
		return s.trusted(ctx, p.Service, now), wait
	case now.Sub(*p.NotFoundAt) >= disownedByAll:
		return true, 0
	}
	s.log.Error("push: the service disowns a subscription and accepts nothing for any other; none is destroyed for a week",
		"service", p.Service, "subscription_id", p.ID, "since", p.NotFoundAt.UTC().Format(time.DateTime))
	return false, disownedRetry
}

// trusted reports whether a service's word is good at the moment: at most three
// of its subscriptions, or one in ten, have been disowned or are failing, the
// ones already destroyed included.
func (s *Service) trusted(ctx context.Context, service string, now time.Time) bool {
	missing, all, err := s.opts.Store.PushServiceMissing(ctx, service, now.Add(-disownedMemory))
	if err != nil {
		s.warn(ctx, "counting disowned endpoints failed", err)
		return false
	}
	gone := int64(s.destroyed.count(service, now))
	if missing, all = missing+gone, all+gone; missing > 3 && missing*10 > all {
		s.log.Error("push: the service fails many subscriptions at once; none is destroyed", "service", service,
			"failing", missing, "subscriptions", all)
		return false
	}
	return true
}

// knownCode keeps text a remote server chose out of the log.
func knownCode(code string) string {
	switch code {
	case "", "relay.bad_request", "relay.vapid_missing", "relay.vapid_invalid", codeKeyMismatch, "relay.key_blocked",
		"relay.endpoint_unknown", "relay.device_gone", "relay.too_large", "relay.rate_limited", codeRateLimitedKey,
		"relay.provider_error", "relay.unavailable":
		return code
	}
	return "other"
}

// request encrypts body and posts it.
func (s *Service) request(ctx context.Context, t target, body []byte, ttl time.Duration) answer {
	sealed, err := webpush.Encrypt(body, t.to)
	if err != nil {
		return answer{failure: failureEncrypt}
	}
	req, err := webpush.NewRequest(ctx, t.endpoint, t.signer, webpush.Message{Body: sealed, TTL: ttl, Urgency: t.urgency, Topic: t.topic})
	if err != nil {
		return answer{failure: failureRequest}
	}
	return s.post(t.service, req)
}

// verify sends the endpoint its code (§5.3), the only request a subscription
// can cause before it has proved it wants any. Its outcome says nothing to the
// origin's breaker: whoever makes subscriptions could pause everybody else's. It
// is tried again only when there
// was no answer or the service failed; any other answer is final.
func (s *Service) verify(p store.PushSubscription, account, endpoint string, to webpush.Recipient, code string) {
	ctx, cancel := context.WithTimeout(context.Background(), (verificationRetries+1)*s.opts.SendTimeout+30*time.Second)
	defer cancel()
	log := s.log.With("subscription_id", p.ID, "service", p.Service)
	signer, err := s.signerOf(ctx, p.VAPIDKeyID)
	if err != nil {
		log.Error("push: loading the VAPID key failed; the endpoint was not verified", "error", err)
		return
	}
	body := marshal(struct {
		Type string `json:"@type"`
		ID   string `json:"pushSubscriptionId"`
		Code string `json:"verificationCode"`
	}{"PushVerification", encodeID(p.ID), code})

	var a answer
	for try := 0; ; try++ {
		if live, err := s.opts.Sessions.ActiveDevice(ctx, p.SessionID); err != nil || !live {
			return
		}
		a = s.request(ctx, target{service: p.Service, endpoint: endpoint, to: to, signer: signer, urgency: webpush.UrgencyHigh}, body, verificationTTL)
		if a.accepted() {
			return
		}
		if (a.status != 0 && a.status < 500) || try == verificationRetries {
			break
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(s.verifyDelay(try)):
		}
	}
	// Only what the client cannot cause at will stops the others: a path of its
	// choice gets a 404 from any service, and from our relay also a 503 with a
	// Retry-After, for a capsule of a key it does not have.
	if a.verdict() == originFails && !a.refusesUs() {
		s.opts.Recorder.Verified("error")
		s.failedVerifications.take(p.Service, s.opts.Now())
	} else {
		s.opts.Recorder.Verified("refused")
		s.refusedVerifications.take(account, s.opts.Now())
	}
	log.Info("push: an endpoint could not be verified", "answer", a.word(), "code", knownCode(a.code))
	if a.status >= 300 && a.status < 500 && !s.opts.ClockDoubtful() {
		// It never will be. Without an answer the code may still have arrived,
		// and the row waits its quarter of an hour.
		gone, err := s.opts.Store.DestroyPushSubscription(ctx, p.ID, 0, store.PushEndVerifyFailed)
		s.destroyedFor(gone)
		if err != nil {
			log.Warn("push: destroying a subscription failed", "error", err)
		}
	}
}

// verifyDelay spaces the tries so that all of them fit in half a minute.
func (s *Service) verifyDelay(try int) time.Duration {
	return min([]time.Duration{2 * time.Second, 8 * time.Second}[try], s.opts.SendTimeout)
}
