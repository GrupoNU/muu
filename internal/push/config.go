package push

import (
	"bytes"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/webpush"
)

// What a subscription asks for, by account (L2-push §5.2): the objects of
// draft-ietf-jmap-emailpush-06 §5 and our own muuNotices. They are stored as the
// client wrote them, once validated, and parsed again when used.

// The properties a notification can carry about an email (P-19: never a
// preview or anything else of the body).
var emailProperties = []string{"id", "threadId", "mailboxIds", "receivedAt", "from", "subject", "keywords", "hasAttachment"}

// noticeKinds are the notices a client may ask for. The names are stable
// (§6.5); none is sent yet.
var noticeKinds = []string{"mail.returned", "send.failed", "session.revoked", "device.added"}

var (
	filterConditions = []string{"inMailbox", "inMailboxOtherThan"}
	countProperties  = []string{"totalEmails", "unreadEmails", "totalThreads", "unreadThreads"}
)

// emailPushConfig is EmailPushConfig.
type emailPushConfig struct {
	Filter     *filter         `json:"filter"`
	Properties []string        `json:"properties"`
	Urgency    webpush.Urgency `json:"urgency"`
}

// filter is a FilterCondition, or a FilterOperator over conditions: the
// advertised maxFilterDepth is 1.
type filter struct {
	operator   string
	conditions []filter

	inMailbox   int64   // 0: not given
	otherThan   []int64 // meaningful only if given
	isOtherThan bool
}

var errFilter = errors.New("push: unsupported filter")

// UnmarshalJSON accepts exactly what is advertised.
func (f *filter) UnmarshalJSON(raw []byte) error {
	props, err := object(raw)
	if err != nil {
		return errFilter
	}
	if _, isOperator := props["operator"]; !isOperator {
		return f.condition(props)
	}
	if onlyKeys(props, "operator", "conditions") != nil ||
		json.Unmarshal(props["operator"], &f.operator) != nil ||
		!slices.Contains([]string{"AND", "OR", "NOT"}, f.operator) {
		return errFilter
	}
	var conditions []json.RawMessage
	if json.Unmarshal(props["conditions"], &conditions) != nil || conditions == nil {
		return errFilter
	}
	f.conditions = make([]filter, len(conditions))
	for i, c := range conditions {
		props, err := object(c)
		if err != nil {
			return errFilter
		}
		if err := f.conditions[i].condition(props); err != nil {
			return err
		}
	}
	return nil
}

func (f *filter) condition(props map[string]json.RawMessage) error {
	if onlyKeys(props, filterConditions...) != nil {
		return errFilter
	}
	if raw, ok := props["inMailbox"]; ok {
		var id string
		if json.Unmarshal(raw, &id) != nil {
			return errFilter
		}
		var err error
		if f.inMailbox, err = mail.DecodeMailboxID(id); err != nil {
			return errFilter
		}
	}
	if raw, ok := props["inMailboxOtherThan"]; ok {
		var ids []string
		if json.Unmarshal(raw, &ids) != nil || ids == nil {
			return errFilter
		}
		f.isOtherThan = true
		for _, id := range ids {
			n, err := mail.DecodeMailboxID(id)
			if err != nil {
				return errFilter
			}
			f.otherThan = append(f.otherThan, n)
		}
	}
	return nil
}

// matches reports whether a message in the mailbox passes. No filter passes
// everything.
func (f *filter) matches(mailboxID int64) bool {
	if f == nil {
		return true
	}
	hits := 0
	for i := range f.conditions {
		if f.conditions[i].matches(mailboxID) {
			hits++
		}
	}
	switch f.operator {
	case "AND":
		return hits == len(f.conditions)
	case "OR":
		return hits > 0
	case "NOT":
		return hits == 0
	}
	return (f.inMailbox == 0 || f.inMailbox == mailboxID) &&
		(!f.isOtherThan || !slices.Contains(f.otherThan, mailboxID))
}

// mailboxes lists every mailbox the filter names.
func (f *filter) mailboxes() []int64 {
	if f == nil {
		return nil
	}
	out := slices.Clone(f.otherThan)
	if f.inMailbox != 0 {
		out = append(out, f.inMailbox)
	}
	for i := range f.conditions {
		out = append(out, f.conditions[i].mailboxes()...)
	}
	return out
}

// parseEmailPush validates one EmailPushConfig against the account's mailboxes.
// bad names the properties at fault; an empty string is the object itself.
func parseEmailPush(raw json.RawMessage, mailboxes map[int64]bool) (cfg emailPushConfig, bad []string) {
	props, err := object(raw)
	if err != nil {
		return cfg, []string{""}
	}
	bad = onlyKeys(props, "filter", "properties", "urgency")
	if v, ok := props["filter"]; ok {
		if json.Unmarshal(v, &cfg.Filter) != nil || !allIn(mailboxes, cfg.Filter.mailboxes()) {
			bad = append(bad, "filter")
		}
	}
	if v, ok := props["properties"]; ok {
		if json.Unmarshal(v, &cfg.Properties) != nil || cfg.Properties == nil ||
			slices.ContainsFunc(cfg.Properties, func(p string) bool { return !slices.Contains(emailProperties, p) }) {
			bad = append(bad, "properties")
		}
	}
	cfg.Urgency = webpush.UrgencyNormal // the draft's default
	if v, ok := props["urgency"]; ok {
		if json.Unmarshal(v, &cfg.Urgency) != nil || (cfg.Urgency != webpush.UrgencyNormal && cfg.Urgency != webpush.UrgencyHigh) {
			bad = append(bad, "urgency")
		}
	}
	return cfg, bad
}

// parseEmailCount validates one EmailCountConfig.
func parseEmailCount(raw json.RawMessage, mailboxes map[int64]bool) (bad []string) {
	props, err := object(raw)
	if err != nil {
		return []string{""}
	}
	bad = onlyKeys(props, "mailboxId", "property", "urgency")
	var id, property string
	if json.Unmarshal(props["mailboxId"], &id) != nil {
		bad = append(bad, "mailboxId")
	} else if n, err := mail.DecodeMailboxID(id); err != nil || !mailboxes[n] {
		bad = append(bad, "mailboxId")
	}
	if json.Unmarshal(props["property"], &property) != nil || !slices.Contains(countProperties, property) {
		bad = append(bad, "property")
	}
	// Silent by construction. The draft's default, "normal", would make a
	// counter ring the phone.
	urgency := webpush.UrgencyLow
	if v, ok := props["urgency"]; ok {
		if json.Unmarshal(v, &urgency) != nil || (urgency != webpush.UrgencyVeryLow && urgency != webpush.UrgencyLow) {
			bad = append(bad, "urgency")
		}
	}
	return bad
}

// parseNotices validates one muuNotices entry.
func parseNotices(raw json.RawMessage) (bad []string) {
	props, err := object(raw)
	if err != nil {
		return []string{""}
	}
	bad = onlyKeys(props, "kinds")
	var kinds []string
	if json.Unmarshal(props["kinds"], &kinds) != nil ||
		slices.ContainsFunc(kinds, func(k string) bool { return !slices.Contains(noticeKinds, k) }) {
		bad = append(bad, "kinds")
	}
	return bad
}

// object decodes a JSON object, and nothing else: null is not one.
func object(raw json.RawMessage) (map[string]json.RawMessage, error) {
	var out map[string]json.RawMessage
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	if out == nil {
		return nil, errors.New("push: not an object")
	}
	return out, nil
}

// onlyKeys lists the keys of props that are not among known.
func onlyKeys(props map[string]json.RawMessage, known ...string) (unknown []string) {
	for key := range props {
		if !slices.Contains(known, key) {
			unknown = append(unknown, key)
		}
	}
	slices.Sort(unknown)
	return unknown
}

func allIn(set map[int64]bool, ids []int64) bool {
	return !slices.ContainsFunc(ids, func(id int64) bool { return !set[id] })
}

func isNull(raw json.RawMessage) bool {
	return len(raw) == 0 || bytes.Equal(bytes.TrimSpace(raw), []byte("null"))
}

// pointer splits a PatchObject key (RFC 8620 §5.3, RFC 6901) into its tokens.
func pointer(key string) []string {
	tokens := strings.Split(key, "/")
	for i, t := range tokens {
		tokens[i] = strings.ReplaceAll(strings.ReplaceAll(t, "~1", "/"), "~0", "~")
	}
	return tokens
}
