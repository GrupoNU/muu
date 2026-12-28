package mail_test

import (
	"fmt"
	"slices"
	"testing"
	"time"

	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
)

// RFC 8621 has one receivedAt: the internal date of IMAP (§4.1.1). What Email/get
// answers, what Email/query sorts by (§4.4.2), what `before` and `after` compare
// (§4.4.1) and the order of a Thread (§3) are the same date. The Date header, which
// the sender writes, is sentAt, and has no say in any of them.
func TestThereIsOneReceivedAt(t *testing.T) {
	f := newFixture(t)
	f.seedShared(t)
	day := func(n int) time.Time { return time.Date(2026, 9, n, 10, 0, 0, 0, time.UTC) }
	hours := func(n int) time.Time { return day(1).Add(time.Duration(n) * time.Hour) }

	// arrived, written. The dates of the senders are years away, both ways, and one
	// message has no internal date at all: then it is the header's (adapter.go).
	dates := [][2]time.Time{
		{day(3), day(3)},
		{day(5), time.Date(2028, 1, 1, 0, 0, 0, 0, time.UTC)},
		{day(9), time.Date(2001, 1, 1, 0, 0, 0, 0, time.UTC)},
		{{}, day(7)},
		{day(8), day(2)},
	}
	for i := range 20 {
		dates = append(dates, [2]time.Time{hours(i), day(20 - i)})
	}
	root := fmt.Sprintf("root.%d@example.com", f.account.ID)
	var msgs []store.NewMessage
	var candidates []store.ThreadCandidate
	for i, d := range dates {
		id := fmt.Sprintf("%d.%d@example.com", i, f.account.ID)
		c := store.ThreadCandidate{MessageID: id}
		if i < 5 { // one conversation
			c.References = []string{root}
		}
		if i == 0 {
			c = store.ThreadCandidate{MessageID: root}
		}
		m := store.Message{AccountID: f.account.ID, RawSHA256: f.sharedBlob, RawSize: 1, Date: d[1],
			MessageID: c.MessageID, ReferencesIDs: c.References, Subject: "needle", BodyText: "needle"}
		if !d[0].IsZero() {
			m.InternalDate = &d[0]
		}
		candidates = append(candidates, c)
		msgs = append(msgs, store.NewMessage{Message: m, State: store.MessageState{
			AccountID: f.account.ID, MailboxID: f.inbox.ID, UID: int64(i + 1), UIDValidity: 1}})
	}
	ids, err := f.store.InsertMessages(f.ctx, msgs)
	f.must(t, err)
	_, err = f.store.AssignThreads(f.ctx, f.account.ID, ids, candidates)
	f.must(t, err)

	// What /get answers is what all the rest is held to.
	wire := make([]string, len(ids))
	for i, id := range ids {
		wire[i] = mail.EncodeEmailID(id)
	}
	c := newFollower(t, f)
	got, err := c.call("Email/get", map[string]any{"ids": wire, "properties": []string{"receivedAt", "threadId"}})
	f.must(t, err)
	received, threads := map[string]time.Time{}, map[string]any{}
	for i := range array(t, got, "list") {
		obj := firstObject(t, got, i)
		id, _ := obj["id"].(string)
		at, err := time.Parse(time.RFC3339, fmt.Sprint(obj["receivedAt"]))
		f.must(t, err)
		received[id], threads[id] = at, obj["threadId"]
	}
	for i, d := range dates {
		if want := d[0]; !want.IsZero() && !received[wire[i]].Equal(want) {
			t.Fatalf("message %d says it arrived %s, and it did %s", i, received[wire[i]], want)
		}
	}
	oldestFirst := func(a, b string) int { return received[a].Compare(received[b]) }

	inbox := mail.EncodeMailboxID(f.inbox.ID)
	for name, filter := range map[string]map[string]any{
		"a folder": {"inMailbox": inbox}, "a search": {"text": "needle"}, "the account": nil,
		"unread": {"inMailbox": inbox, "notKeyword": "$seen"},
	} {
		for _, collapse := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, collapsed %v", name, collapse), func(t *testing.T) {
				query := func(more map[string]any, limit int) []string {
					t.Helper()
					all := map[string]any{}
					for k, v := range filter {
						all[k] = v
					}
					for k, v := range more {
						all[k] = v
					}
					args := map[string]any{"limit": limit, "collapseThreads": collapse,
						"sort": []any{map[string]any{"property": "receivedAt", "isAscending": false}}}
					if len(all) > 0 {
						args["filter"] = all
					}
					got, err := c.call("Email/query", args)
					f.must(t, err)
					var out []string
					for _, id := range array(t, got, "ids") {
						out = append(out, fmt.Sprint(id))
					}
					return out
				}

				list := query(nil, 100)
				newest := slices.Clone(list)
				slices.SortStableFunc(newest, func(a, b string) int { return oldestFirst(b, a) })
				if !slices.Equal(list, newest) {
					t.Errorf("the list is not in the order of its receivedAt:")
					for _, id := range list {
						t.Errorf("  %s", received[id])
					}
				}
				want := len(ids)
				if collapse {
					want = len(ids) - 4
				}
				if len(list) != want {
					t.Errorf("%d in the list, want %d", len(list), want)
				}

				if filter == nil {
					return // a date alone is not a filter this server answers
				}
				limit := day(6)
				for _, id := range query(map[string]any{"before": limit.Format(time.RFC3339)}, 100) {
					if !received[id].Before(limit) {
						t.Errorf("before %s there is one of %s", limit, received[id])
					}
				}
				for _, id := range query(map[string]any{"after": limit.Format(time.RFC3339)}, 100) {
					if received[id].Before(limit) {
						t.Errorf("after %s there is one of %s", limit, received[id])
					}
				}

				// The walk of a client that keeps a copy: from the oldest
				// receivedAt of a page on.
				if collapse {
					return
				}
				seen := map[string]bool{}
				more := map[string]any{}
				for range len(ids) {
					page := query(more, 4)
					if len(page) == 0 {
						break
					}
					for _, id := range page {
						seen[id] = true
					}
					more["before"] = received[slices.MinFunc(page, oldestFirst)].Format(time.RFC3339)
				}
				if len(seen) != len(ids) {
					t.Errorf("walking by date finds %d messages of %d", len(seen), len(ids))
				}
			})
		}
	}

	got, err = c.call("Thread/get", map[string]any{"ids": []any{threads[wire[0]]}})
	f.must(t, err)
	var members []string
	for _, id := range array(t, firstObject(t, got, 0), "emailIds") {
		members = append(members, fmt.Sprint(id))
	}
	if len(members) != 5 || !slices.IsSortedFunc(members, oldestFirst) {
		t.Errorf("the thread is not oldest first: %v", members)
	}
}
