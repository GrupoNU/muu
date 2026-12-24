package push

import (
	"context"
	"encoding/json"
	"errors"
	"math/rand/v2"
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
	// leaseMargin is what a claim lasts beyond the slowest request there can be
	// (Options.SendTimeout): time to write down what came of it.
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

	// goneRetry is when an endpoint reported missing is tried once more.
	goneRetry = time.Hour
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
	arrived := s.arrived
	s.arrived = nil
	s.mu.Unlock()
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
	for ctx.Err() == nil {
		select {
		case s.slots <- struct{}{}:
		default:
			return // every worker is busy; the first to finish starts a round
		}
		p, err := s.opts.Store.ClaimPush(ctx, s.opts.Now(), s.lease())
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
			s.contained("delivery", func() { s.deliver(context.WithoutCancel(ctx), ctx.Done(), p) })
		})
	}
}

func (s *Service) lease() time.Duration { return s.opts.SendTimeout + leaseMargin }

// isNews decides whether a candidate is queued for a subscription.
func (s *Service) isNews(p store.PushSubscription, c store.PushCandidate) bool {
	cfg, ok := s.emailConfig(&p, c.Message.AccountID)
	return ok && s.suppressed(cfg, &c.Message) == ""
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
	case m.Muted && syncengine.MuteSilences(m.Addresses, m.OwnAddresses):
		return "muted" // S-6, whether or not the archiver could move it
	case m.SentFromHere && fromOneself(m):
		return "own copy" // S-7
	case m.ReceivedAt.Before(s.opts.Now().Add(-s.opts.CatchUpMaxAge)):
		return "old" // S-11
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
		log.Warn("push: "+what+" failed; the notification waits", "error", err)
		release(s.opts.Now().Add(backoffAfter(p.FailureStreak)))
	}

	rows, err := s.opts.Store.QueuedPushes(ctx, p.ID, queueRead)
	if err != nil {
		later("reading the queue", err)
		return
	}
	accounts, dropped := map[int64][]store.QueuedPush{}, []int64{}
	configs := map[int64]emailPushConfig{}
	for _, r := range rows {
		id := r.Message.AccountID
		cfg, known := configs[id]
		if !known {
			if cfg, known = s.emailConfig(&p, id); !known {
				dropped = append(dropped, r.ID)
				continue
			}
			configs[id] = cfg
		}
		if s.suppressed(cfg, &r.Message) != "" {
			dropped = append(dropped, r.ID)
			continue
		}
		accounts[id] = append(accounts[id], r)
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

	sec, err := s.open(&p)
	if err != nil {
		later("opening the subscription", err)
		return
	}
	to, err := webpush.ParseRecipient(sec.P256DH, sec.Auth)
	if err != nil {
		later("reading the subscription's keys", err)
		return
	}
	signer, err := s.signerOf(ctx, p.VAPIDKeyID)
	if err != nil {
		later("loading the VAPID key", err)
		return
	}

	var wait time.Time // until when something is better held back
	for accountID, due := range accounts {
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
		state, err := s.opts.EmailState(ctx, accountID)
		if err != nil {
			later("reading the mail state", err)
			return
		}
		cfg := configs[accountID]
		urgency := cfg.Urgency
		if urgency == "" {
			urgency = webpush.UrgencyNormal
		}
		notices, held := s.compose(due, accountID, state, cfg)
		if held {
			wait = s.opts.Now().Add(joinedQuiet)
		}
		for _, n := range notices {
			select {
			case <-stop:
				release(time.Time{})
				return
			default:
			}
			if !s.send(ctx, &p, n, accountID, state, to, signer, sec.URL, urgency) {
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
// in and was left for later.
func (s *Service) compose(due []store.QueuedPush, accountID int64, state string, cfg emailPushConfig) (out []notification, held bool) {
	render := func(m store.PushMessage, room int) json.RawMessage {
		return renderEmail(m, cfg.Properties, s.opts.Content, room)
	}
	now := s.opts.Now()
	late := func(r store.QueuedPush) bool { return r.Message.ReceivedAt.Before(now.Add(-s.opts.FreshWindow)) }
	for len(due) > 0 && due[0].Seq != 0 { // they come first, by number
		seq, end := due[0].Seq, 1
		for end < len(due) && due[end].Seq == seq {
			end++
		}
		n := pack(due[:end], accountID, state, 1, render)[0]
		n.repeat = seq
		out, due = append(out, n), due[end:]
	}

	var fresh, joined []store.QueuedPush
	for _, r := range due {
		if late(r) || r.BatchSize > s.opts.BulkThreshold {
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
		slices.SortStableFunc(joined, func(a, b store.QueuedPush) int { return b.Message.ReceivedAt.Compare(a.Message.ReceivedAt) })
		n := pack(joined[:1], accountID, state, 1, render)[0]
		n.rows = joined
		out = append(out, n)
	}
	return append(out, pack(fresh, accountID, state, maxPerRound, render)...), held
}

// send makes one request, and writes down what came of it. It reports whether
// the claim still holds; if not, it has been given up.
func (s *Service) send(
	ctx context.Context, p *store.PushSubscription, n notification, accountID int64, state string,
	to webpush.Recipient, signer *webpush.Signer, endpoint string, urgency webpush.Urgency,
) bool {
	log := s.log.With("subscription_id", p.ID, "service", p.Service)

	// S-14, before every request and with the store's answer of this moment:
	// the hook that destroys the subscription may be seconds behind.
	live, err := s.opts.Sessions.ActiveDevice(ctx, p.SessionID)
	if err != nil || !live {
		if err != nil {
			log.Warn("push: checking the session failed; the notification waits", "error", err)
		}
		if err := s.opts.Store.ReleasePush(ctx, p, s.opts.Now().Add(endedRetry)); err != nil {
			log.Warn("push: releasing a subscription failed", "error", err)
		}
		return false
	}
	seq, err := s.opts.Store.ReservePush(ctx, p, n.ids(), n.repeat, s.opts.Now(), s.lease())
	if err != nil {
		if !errors.Is(err, store.ErrNotFound) {
			log.Warn("push: reserving a notification failed; it waits", "error", err)
		}
		// The budget is spent, or the subscription is not ours any more.
		if err := s.opts.Store.ReleasePush(ctx, p, time.Time{}); err != nil {
			log.Warn("push: releasing a subscription failed", "error", err)
		}
		return false
	}

	a := s.request(ctx, endpoint, signer, to, n.body(accountID, state, seq), s.opts.AlertTTL, urgency)
	now := s.opts.Now()
	switch {
	case a.accepted():
		if err := s.opts.Store.AcceptPush(ctx, p.ID, n.ids(), now); err != nil {
			// It will be sent again under the same number, which the phone
			// discards.
			log.Warn("push: recording an accepted notification failed", "error", err)
			return false
		}
		p.FailureStreak, p.NotFoundAt = 0, nil
		log.Debug("push: notification accepted", "seq", seq, "mails", len(n.rows), "latency", now.Sub(n.oldest()))
		return true
	case a.gone(), a.status == 404 && s.confirmedMissing(ctx, p, now):
		if _, err := s.opts.Store.DestroyPushSubscription(ctx, p.ID, 0); err != nil {
			log.Warn("push: destroying a subscription failed", "error", err)
			return false
		}
		log.Info("push: the endpoint is gone; the subscription was destroyed", "answer", a.word())
		return false
	}

	failure := store.PushFailure{Refused: a.refused(), NotFound: a.status == 404, Until: now.Add(backoffAfter(p.FailureStreak))}
	switch {
	case a.status == 404:
		failure.Until = now.Add(goneRetry)
	case a.retryAfter > 0:
		failure.Until = now.Add(a.retryAfter)
	case a.status == 401 || a.status == 403:
		// A clock that runs behind signs tokens that arrive expired.
		if u, err := url.Parse(endpoint); err == nil {
			signer.Forget(u)
		}
	}
	log.Warn("push: a notification was not accepted; it waits",
		"answer", a.word(), "code", knownCode(a.code), "failures", p.FailureStreak+1, "retry_in", failure.Until.Sub(now).Round(time.Second))
	if err := s.opts.Store.FailPush(ctx, p, seq, failure, now); err != nil {
		log.Warn("push: recording a failed notification failed", "error", err)
	}
	return false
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

// confirmedMissing decides what a 404 means (§8.3). Destroying a subscription
// cannot be undone until its owner opens the app, so an endpoint has to be
// missing twice, an hour apart, and not together with many others of the same
// service: that is a relay restored without its key.
func (s *Service) confirmedMissing(ctx context.Context, p *store.PushSubscription, now time.Time) bool {
	// The wait before the second try is goneRetry exactly.
	if p.NotFoundAt == nil || now.Sub(*p.NotFoundAt) < goneRetry {
		return false
	}
	many, err := s.opts.Store.PushServiceMissing(ctx, p.Service, now.Add(-goneRetry-goneRetry/2))
	if err != nil {
		s.warn(ctx, "counting missing endpoints failed", err)
		return false
	}
	if many {
		s.log.Error("push: the service says that many endpoints do not exist; nothing is destroyed", "service", p.Service)
	}
	return !many
}

// knownCode keeps text a remote server chose out of the log.
func knownCode(code string) string {
	switch code {
	case "", "relay.bad_request", "relay.vapid_missing", "relay.vapid_invalid", "relay.key_mismatch", "relay.key_blocked",
		"relay.endpoint_unknown", "relay.device_gone", "relay.too_large", "relay.rate_limited", "relay.rate_limited_key",
		"relay.provider_error", "relay.unavailable":
		return code
	}
	return "other"
}

// request encrypts body and posts it.
func (s *Service) request(
	ctx context.Context, endpoint string, signer *webpush.Signer, to webpush.Recipient, body []byte, ttl time.Duration, urgency webpush.Urgency,
) answer {
	sealed, err := webpush.Encrypt(body, to)
	if err != nil {
		return answer{failure: "encrypt"}
	}
	req, err := webpush.NewRequest(ctx, endpoint, signer, webpush.Message{Body: sealed, TTL: ttl, Urgency: urgency})
	if err != nil {
		return answer{failure: "request"}
	}
	return s.post(req)
}

// verify sends the endpoint its code (§5.3), the only request a subscription
// can cause before it has proved it wants any. It is tried again only when there
// was no answer or the service failed; any other answer is final.
func (s *Service) verify(p store.PushSubscription, endpoint string, to webpush.Recipient, code string) {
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
		a = s.request(ctx, endpoint, signer, to, body, verificationTTL, webpush.UrgencyHigh)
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
	s.failedVerifications.take("", s.opts.Now())
	log.Info("push: an endpoint could not be verified", "answer", a.word(), "code", knownCode(a.code))
	if a.refused() {
		// It never will be. Without an answer the code may still have arrived,
		// and the row waits its quarter of an hour.
		if _, err := s.opts.Store.DestroyPushSubscription(ctx, p.ID, 0); err != nil {
			log.Warn("push: destroying a subscription failed", "error", err)
		}
	}
}

// verifyDelay spaces the tries so that all of them fit in half a minute.
func (s *Service) verifyDelay(try int) time.Duration {
	return min([]time.Duration{2 * time.Second, 8 * time.Second}[try], s.opts.SendTimeout)
}
