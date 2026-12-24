package push

import (
	"bytes"
	"encoding/json"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/webpush"
)

// The words of a notification (L2-push §6). Everything here ends up encrypted
// for one phone and nowhere else.

const (
	maxSubject = 240 // bytes
	maxName    = 80
	// maxAddress is the longest address SMTP can carry (RFC 5321 §4.5.3.1.3). A
	// longer one is not cut, which could make it look like another: it is left
	// out.
	maxAddress = 254

	// anyNumber stands for a number not known yet when measuring: as long in
	// decimal as any that will take its place.
	anyNumber = int64(1) << 53
)

type emailPush struct {
	Type      string `json:"@type"`
	AccountID string `json:"accountId"`
	State     string `json:"state"`
	// EmailCount is null for a phone that did not ask for it.
	EmailCount *emailCount       `json:"emailCount"`
	Emails     []json.RawMessage `json:"emails"`
	Seq        int64             `json:"muu:seq"`
	Omitted    int64             `json:"muu:omitted"`
}

// marshal is json.Marshal without the HTML escaping, which would spend six
// bytes on every "<" of a subject.
func marshal(v any) []byte {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		// Unreachable: these are maps, strings and numbers. If it were not, the
		// loop contains the panic, and nothing half-written is sent.
		panic(err)
	}
	return bytes.TrimRight(b.Bytes(), "\n")
}

// notification is one EmailPush in the making.
type notification struct {
	rows   []store.QueuedPush // all of them, shown or not
	emails []json.RawMessage
	// repeat is the number it already had, or 0.
	repeat int64
	// attempts is how many times it has been refused.
	attempts int
	// notice is what it says, if it is not about a delivery.
	notice *muuNotice
	// counts is the picture it leaves the phone with, once accepted.
	counts map[int64]store.PushCount
}

func (n notification) body(box *mailbox, seq int64) []byte {
	if n.notice != nil {
		notice := *n.notice
		notice.Seq = seq
		return marshal(notice)
	}
	return marshal(box.push(n.emails, seq, int64(len(n.rows)-len(n.emails))))
}

func (b *mailbox) push(emails []json.RawMessage, seq, omitted int64) emailPush {
	out := emailPush{Type: "EmailPush", AccountID: jmap.EncodeAccountID(b.accountID), State: b.state,
		Emails: emails, Seq: seq, Omitted: omitted}
	if b.count != nil {
		out.EmailCount = numberOf(b.accountID, *b.count)
	}
	return out
}

func (n notification) messages() []int64 {
	out := make([]int64, 0, len(n.rows))
	for _, r := range n.rows {
		if r.Message.ID != 0 {
			out = append(out, r.Message.ID)
		}
	}
	return out
}

func (n notification) ids() []int64 {
	out := make([]int64, len(n.rows))
	for i, r := range n.rows {
		out[i] = r.ID
	}
	return out
}

// pack divides rows, newest first, into at most limit notifications. Each holds
// as many emails as fit whole; what is left over is counted in the last one
// (§6.4).
func pack(rows []store.QueuedPush, box *mailbox, limit int, render func(store.PushMessage, int) json.RawMessage) []notification {
	envelope := len(marshal(box.push([]json.RawMessage{}, anyNumber, anyNumber)))
	room := webpush.MaxPlaintext - envelope
	var out []notification
	for len(rows) > 0 {
		var n notification
		used := 0
		for _, r := range rows {
			email := render(r.Message, room)
			if used+len(email)+1 > room && len(n.emails) > 0 {
				break
			}
			used += len(email) + 1
			n.emails = append(n.emails, email)
		}
		n.rows = rows[:len(n.emails)]
		rows = rows[len(n.emails):]
		if len(out)+1 == limit {
			n.rows = append(slices.Clone(n.rows), rows...)
			rows = nil
		}
		out = append(out, n)
	}
	return out
}

// renderEmail writes the requested properties of a message, in the order they
// were requested. If they do not fit in room, the last ones go first, and are
// named.
func renderEmail(m store.PushMessage, properties []string, content string, room int) json.RawMessage {
	var truncated []string
	type member struct {
		name  string
		value any
	}
	var members []member
	seen := map[string]bool{}
	for _, name := range properties {
		if seen[name] {
			continue
		}
		seen[name] = true
		var v any
		switch name {
		case "id":
			v = mail.EncodeEmailID(m.ID)
		case "threadId":
			v = mail.EncodeThreadID(m.ThreadID)
		case "mailboxIds":
			v = map[string]bool{mail.EncodeMailboxID(m.MailboxID): true}
		case "receivedAt":
			v = m.ReceivedAt.UTC().Format(time.RFC3339)
		case "from", "subject", "keywords", "hasAttachment":
			if content == ContentNone {
				continue
			}
			var cut bool
			switch name {
			case "from":
				v, cut = sender(m.Addresses)
			case "subject":
				v, cut = shorten(m.Subject, maxSubject)
			case "keywords":
				v = mail.KeywordSet(m.Flags, m.Keywords)
			default:
				v = m.HasAttachments
			}
			if cut {
				truncated = append(truncated, name)
			}
		default:
			continue
		}
		members = append(members, member{name, v})
	}
	for {
		var b bytes.Buffer
		b.WriteByte('{')
		write := func(name string, v any) {
			if b.Len() > 1 {
				b.WriteByte(',')
			}
			b.Write(marshal(name))
			b.WriteByte(':')
			b.Write(marshal(v))
		}
		for _, m := range members {
			write(m.name, m.value)
		}
		if content == ContentNone {
			write("muu:redacted", true)
		}
		if len(truncated) > 0 {
			write("muu:truncated", truncated)
		}
		b.WriteByte('}')
		if b.Len() < room || len(members) == 0 {
			return b.Bytes()
		}
		last := members[len(members)-1].name
		members = members[:len(members)-1]
		if !slices.Contains(truncated, last) {
			truncated = append(truncated, last)
		}
	}
}

type emailAddress struct {
	Name  *string `json:"name"`
	Email string  `json:"email"`
}

// senders are the addresses of a message's From.
func senders(addresses json.RawMessage) []emailAddress {
	var doc struct {
		From []emailAddress `json:"from"`
	}
	if json.Unmarshal(addresses, &doc) != nil {
		return nil
	}
	return doc.From
}

// sender is the first sender of a message.
func sender(addresses json.RawMessage) (from []emailAddress, cut bool) {
	if from = senders(addresses); len(from) == 0 {
		return []emailAddress{}, false
	}
	cut = len(from) > 1
	first := from[0]
	if first.Name != nil {
		name, shortened := shorten(*first.Name, maxName)
		first.Name, cut = &name, cut || shortened
	}
	if len(first.Email) > maxAddress {
		first.Email, cut = "", true
	}
	return []emailAddress{first}, cut
}

// shorten makes a header value one line of valid text of at most limit bytes,
// and reports whether anything was cut off its end.
func shorten(s string, limit int) (string, bool) {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
	if len(s) <= limit {
		return s, false
	}
	for limit > 0 && !utf8.RuneStart(s[limit]) {
		limit--
	}
	return s[:limit], true
}
