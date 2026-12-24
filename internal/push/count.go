package push

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"slices"
	"strconv"
	"time"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/webpush"
)

// The counter and the notifications that are still true (L2-push §6.4, §7.4,
// P-9): one silent picture of an account, sent when it has changed. The phone
// sets its badge from it and takes away the notifications that are not in it.

const (
	// maxLive is how many live notifications a picture lists.
	maxLive = 40
	// alertedRead is how many of the last notifications about unread mail are
	// looked through for them.
	alertedRead = 500
)

type emailCountConfig struct {
	MailboxID string          `json:"mailboxId"`
	Property  string          `json:"property"`
	Urgency   webpush.Urgency `json:"urgency"`
}

// emailCount is the EmailCount object. Inside an EmailPush it carries only the
// number.
type emailCount struct {
	Type      string    `json:"@type"`
	AccountID string    `json:"accountId"`
	Count     int64     `json:"count"`
	Updated   string    `json:"updated"`
	Live      *[]string `json:"muu:live,omitempty"`
	Truncated *bool     `json:"muu:liveTruncated,omitempty"`
}

// countTime has the milliseconds an "updated" needs to be later than the last.
const countTime = "2006-01-02T15:04:05.000Z"

func numberOf(accountID int64, c store.PushCount) *emailCount {
	return &emailCount{Type: "EmailCount", AccountID: jmap.EncodeAccountID(accountID), Count: c.Count,
		Updated: c.Updated.UTC().Format(countTime)}
}

func pictureOf(accountID int64, c store.PushCount) *emailCount {
	out := numberOf(accountID, c)
	live := make([]string, len(c.Live))
	for i, id := range c.Live {
		live[i] = mail.EncodeEmailID(id)
	}
	out.Live, out.Truncated = &live, &c.Truncated
	return out
}

// after is an "updated" later than the last one the phone was sent, which
// ignores any that is not (§6.9).
func after(last, now time.Time) time.Time {
	now = now.UTC().Truncate(time.Millisecond)
	if !now.After(last) {
		return last.Add(time.Millisecond)
	}
	return now
}

// picture is how an account looks now to a subscription that asked for its
// counter, or nil if it did not, or the folder it names is gone.
func (s *Service) picture(ctx context.Context, p *store.PushSubscription, accountID int64) (*store.PushCount, emailCountConfig, error) {
	raw, ok := p.EmailCount[accountID]
	if !ok {
		return nil, emailCountConfig{}, nil
	}
	var cfg emailCountConfig
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return nil, cfg, errors.New("push: a subscription's emailCount does not decode")
	}
	mailboxID, err := mail.DecodeMailboxID(cfg.MailboxID)
	if err != nil {
		return nil, cfg, errors.New("push: a subscription's emailCount names no folder")
	}
	boxes, err := s.opts.Mail.MailboxesByID(ctx, accountID, []int64{mailboxID})
	if err != nil {
		return nil, cfg, err
	}
	if len(boxes) == 0 {
		return nil, cfg, nil
	}
	n := map[string]uint64{"totalEmails": boxes[0].TotalEmails, "unreadEmails": boxes[0].UnreadEmails,
		"totalThreads": boxes[0].TotalThreads, "unreadThreads": boxes[0].UnreadThreads}[cfg.Property]
	out := &store.PushCount{Count: int64(n)} //nolint:gosec // G115: a number of mails

	alerted, err := s.opts.Store.AlertedPushMessages(ctx, p.ID, accountID, alertedRead)
	if err != nil {
		return nil, cfg, err
	}
	mailCfg, _ := s.emailConfig(p, accountID)
	// There may be more. The phone takes nothing away on a picture that says so.
	out.Truncated = len(alerted) == alertedRead
	for _, m := range alerted {
		if notCurrent(mailCfg, &m) != "" {
			continue
		}
		if len(out.Live) == maxLive {
			out.Truncated = true
			break
		}
		out.Live = append(out.Live, m.ID)
	}
	return out, cfg, nil
}

// samePicture ignores the order of the live ones and when they were counted.
func samePicture(a, b store.PushCount) bool {
	x, y := slices.Clone(a.Live), slices.Clone(b.Live)
	slices.Sort(x)
	slices.Sort(y)
	return a.Count == b.Count && a.Truncated == b.Truncated && slices.Equal(x, y)
}

// Changed is told that something changed in an account, by the sync engine's
// broker. It answers from memory and takes nobody's place there (P-17).
func (s *Service) Changed(accountID int64) {
	s.mu.Lock()
	followed := s.interests[accountID].Count
	if followed {
		s.changed[accountID] = true
	}
	s.mu.Unlock()
	if followed {
		s.signal()
	}
}

// topicOf is the Topic of an account's pictures: a constant, so that a new one
// takes the place of one not delivered yet, that says nothing to the service.
func topicOf(sec secret, accountID int64) string {
	mac := hmac.New(sha256.New, sec.Topic)
	mac.Write([]byte(strconv.FormatInt(accountID, 10)))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil)[:16])
}

// deliverCounts sends a claimed subscription the pictures that have changed.
func (s *Service) deliverCounts(ctx context.Context, p store.PushSubscription) {
	log := s.log.With("subscription_id", p.ID, "service", p.Service)
	again := func(notBefore time.Time) {
		now := s.opts.Now()
		if err := s.opts.Store.FailPush(ctx, &p, 0, store.PushFailure{Blameless: true, SilentUntil: notBefore, Recount: true}, now); err != nil {
			log.Warn("push: putting a counter off failed", "error", err)
		}
	}
	// One that is only late is not worth a failure of the subscription, whose
	// mail does not depend on it.
	later := func(what string, err error) {
		log.Warn("push: "+what+" failed; the counter waits", "error", err)
		again(s.opts.Now().Add(s.opts.SilentInterval))
	}
	t, sec, what, err := s.reach(ctx, &p)
	if err != nil {
		later(what, err)
		return
	}
	for accountID := range p.EmailCount {
		ok, err := s.reaches(ctx, p.SessionID, accountID)
		if err != nil {
			later("checking the session", err)
			return
		}
		if !ok {
			continue // the next mail detaches it, or the hook ends it all
		}
		now, cfg, err := s.picture(ctx, &p, accountID)
		if err != nil {
			later("counting", err)
			return
		}
		last := p.LastCount[accountID]
		if now == nil || samePicture(*now, last) {
			continue
		}
		now.Updated = after(last.Updated, s.opts.Now())
		t.urgency = cfg.Urgency
		if t.urgency == "" {
			t.urgency = webpush.UrgencyLow
		}
		t.topic = topicOf(sec, accountID)

		live, err := s.opts.Sessions.ActiveDevice(ctx, p.SessionID) // S-14
		if err != nil || !live {
			again(s.opts.Now().Add(endedRetry))
			return
		}
		a, wait := s.attempt(ctx, &p, silent, t, s.opts.SilentTTL, func() ([]byte, error) {
			return marshal(pictureOf(accountID, *now)), nil
		})
		if a == nil {
			again(wait)
			return
		}
		if !a.accepted() {
			s.settle(ctx, &p, silent, notification{}, 0, *a)
			return
		}
		if err := s.opts.Store.AcceptPushCount(ctx, p.ID, accountID, *now, s.opts.Now()); err != nil {
			log.Warn("push: recording a counter failed", "error", err)
		}
	}
	if err := s.opts.Store.ReleasePush(ctx, &p, time.Time{}); err != nil {
		log.Warn("push: releasing a subscription failed", "error", err)
	}
}
