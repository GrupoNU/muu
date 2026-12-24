package push

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/webpush"
)

func TestParseAllow(t *testing.T) {
	t.Parallel()
	list, err := ParseAllow(" @relay, mine=Relay.Example.test , up=*.push.example.test:8443;private,")
	if err != nil {
		t.Fatal(err)
	}
	// No release names the publisher's relay yet.
	if got := list.Hosts(); !slices.Equal(got, []string{"relay.example.test", "*.push.example.test:8443"}) {
		t.Errorf("hosts = %v", got)
	}
	if got := list.PrivateServices(); !slices.Equal(got, []string{"up"}) {
		t.Errorf("private = %v", got)
	}
	for endpoint, want := range map[string]string{
		"https://relay.example.test/p/v1/x":                   "mine",
		"https://RELAY.example.test:443/x":                    "mine",
		"https://a.push.example.test:8443/x":                  "up",
		"https://a.b.push.example.test:8443/x":                "up",
		"https://push.example.test:8443/x":                    "",
		"https://xpush.example.test:8443/x":                   "",
		"https://a.push.example.test/x":                       "",
		"https://relay.example.test:8443/x":                   "",
		"https://relay.example.test./x":                       "",
		"https://relay.example.test@evil.test/x":              "",
		"https://evil.test/relay.example.test":                "",
		"http://relay.example.test/x":                         "",
		"https:relay.example.test/x":                          "",
		"//relay.example.test/x":                              "",
		"https://relay.example.test.evil.test/x":              "",
		"https://169.254.169.254/latest":                      "",
		"https://relay.example.test/x#y":                      "",
		"https://relay.example.test/x y\x00":                  "",
		"https://user:pass@relay.example.test/x":              "",
		"https://relay.example.test/" + long(maxEndpointSize): "",
	} {
		got, err := list.endpoint(endpoint)
		if got != want || (err == nil) != (want != "") {
			t.Errorf("%.60s: service %q, %v; want %q", endpoint, got, err, want)
		}
		if err != nil && strings.Contains(err.Error(), "example") {
			t.Errorf("the error quotes the endpoint: %v", err)
		}
	}
	for _, bad := range []string{"relay.example.test", "=x.test", "A=x.test", "a=", "a=*.test", "a=*", "a=x.test:0", "a=x.test:99999",
		"a=x.test:", "a=https://x.test", "a=x.test/p", "a=x.test;public", "a=x.test,a=y.test", "a=x..test", "a=[::1]:443"} {
		if _, err := ParseAllow(bad); err == nil {
			t.Errorf("%q was accepted", bad)
		}
	}
}

func long(n int) string { return strings.Repeat("x", n) }

// §9.2, at the moment of connecting: what was accepted when the subscription was
// made is judged again.
func TestTheClientConnectsOnlyWhereAllowed(t *testing.T) {
	t.Parallel()
	hits := 0
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits++
		http.Redirect(w, r, "https://"+r.Host+"/elsewhere", http.StatusTemporaryRedirect)
	}))
	defer server.Close()
	_, port, _ := strings.Cut(strings.TrimPrefix(server.URL, "https://"), ":")
	try := func(allow, host string, addrs ...string) answer {
		list, err := ParseAllow(allow)
		if err != nil {
			t.Fatal(err)
		}
		svc := &Service{opts: Options{Now: time.Now}}
		svc.client = newHTTPClient(list, 2*time.Second, func(context.Context, string) ([]netip.Addr, error) {
			var out []netip.Addr
			for _, a := range addrs {
				out = append(out, netip.MustParseAddr(a))
			}
			return out, nil
		})
		trust(t, svc, server)
		req, err := http.NewRequestWithContext(t.Context(), http.MethodPost, "https://"+host+":"+port+"/x", http.NoBody)
		if err != nil {
			t.Fatal(err)
		}
		return svc.post("test", req)
	}
	ours := "a=relay.example.test:" + port
	if a := try(ours+";private", "relay.example.test", "127.0.0.1"); a.status != 307 || hits != 1 {
		t.Errorf("an allowed private host: %+v after %d requests; want the redirect, not followed", a, hits)
	}
	hits = 0
	for name, a := range map[string]answer{
		"private and not said to be": try(ours, "relay.example.test", "127.0.0.1"),
		"one address of two":         try(ours, "relay.example.test", "93.184.216.34", "127.0.0.1"),
		"cloud metadata":             try(ours+";private", "relay.example.test", "169.254.169.254"),
		"no longer in the list":      try("a=other.example.test:"+port+";private", "relay.example.test", "127.0.0.1"),
	} {
		if a.status != 0 {
			t.Errorf("%s: connected, %+v", name, a)
		}
	}
	if hits != 0 {
		t.Errorf("%d requests got through", hits)
	}
	if a := try("a=other.example.test:"+port, "relay.example.test", "93.184.216.34"); a.failure != "not_allowed" {
		t.Errorf("a public host outside the list was not refused for that: %+v", a)
	}
}

func TestFilters(t *testing.T) {
	t.Parallel()
	id := mail.EncodeMailboxID
	for filterText, want := range map[string][2]bool{ // mailbox 1, mailbox 2
		`null`:                          {true, true},
		`{}`:                            {true, true},
		`{"inMailbox":"` + id(1) + `"}`: {true, false},
		`{"inMailboxOtherThan":["` + id(1) + `"]}`: {false, true},
		`{"inMailboxOtherThan":[]}`:                {true, true},
		`{"operator":"OR","conditions":[{"inMailbox":"` + id(1) + `"},{"inMailbox":"` + id(2) + `"}]}`:  {true, true},
		`{"operator":"AND","conditions":[{"inMailbox":"` + id(1) + `"},{"inMailbox":"` + id(2) + `"}]}`: {false, false},
		`{"operator":"NOT","conditions":[{"inMailbox":"` + id(1) + `"}]}`:                               {false, true},
	} {
		cfg, bad := parseEmailPush(json.RawMessage(`{"filter":`+filterText+`}`), map[int64]bool{1: true, 2: true})
		if len(bad) > 0 {
			t.Errorf("%s was refused: %v", filterText, bad)
			continue
		}
		if got := [2]bool{cfg.Filter.matches(1), cfg.Filter.matches(2)}; got != want {
			t.Errorf("%s matches %v, want %v", filterText, got, want)
		}
	}
	for _, bad := range []string{`{"inMailbox":1}`, `{"inMailbox":null}`, `{"inMailbox":"x"}`, `{"inMailboxOtherThan":null}`,
		`{"operator":"XOR","conditions":[]}`, `{"operator":"AND"}`, `{"operator":"AND","conditions":[null]}`, `[]`, `"x"`,
		`{"operator":"AND","conditions":[],"inMailbox":"` + id(1) + `"}`} {
		if _, got := parseEmailPush(json.RawMessage(`{"filter":`+bad+`}`), map[int64]bool{1: true}); !slices.Equal(got, []string{"filter"}) {
			t.Errorf("%s: bad = %v, want the filter", bad, got)
		}
	}
}

// Whatever a stranger puts in a mail, the notification fits and is valid.
func TestNotificationsAlwaysFit(t *testing.T) {
	t.Parallel()
	nasty := map[string]string{
		"quotes":   strings.Repeat(`"`, 4000),
		"controls": strings.Repeat("\x01\n\r\t", 1000),
		"emoji":    strings.Repeat("🎉", 1000),
		"invalid":  strings.Repeat("\xff", 4000),
		"tags":     strings.Repeat("<&>", 1000),
		"lines":    strings.Repeat("\u2028", 1000),
		"empty":    "",
		"plain":    "Presupuesto revisado",
	}
	box := &mailbox{accountID: 1 << 60, state: "1798034531000000000-9999999999", count: &store.PushCount{Count: anyNumber}}
	for name, text := range nasty {
		keywords := make([]string, 26)
		for i := range keywords {
			keywords[i] = fmt.Sprintf("k%02d%s", i, strings.Repeat("y", 200))
		}
		from, err := json.Marshal(map[string]any{"from": []map[string]string{{"name": text, "email": long(3000) + "@example.test"}, {"name": "b", "email": "b@example.test"}}})
		if err != nil {
			t.Fatal(err)
		}
		row := store.QueuedPush{ID: 1, Message: store.PushMessage{ID: 1 << 60, ThreadID: 1 << 60, MailboxID: 1 << 60,
			Subject: text, Addresses: from, Keywords: keywords, ReceivedAt: time.Now()}}
		got := pack([]store.QueuedPush{row, row, row}, box, 2, func(m store.PushMessage, room int) json.RawMessage {
			return renderEmail(m, emailProperties, ContentSummary, room)
		})
		rows := 0
		for _, n := range got {
			body := n.body(box, anyNumber)
			if len(body) > webpush.MaxPlaintext {
				t.Errorf("%s: %d bytes, at most %d", name, len(body), webpush.MaxPlaintext)
			}
			var notice struct {
				Emails []struct {
					Subject   string         `json:"subject"`
					From      []emailAddress `json:"from"`
					Truncated []string       `json:"muu:truncated"`
				} `json:"emails"`
			}
			if err := json.Unmarshal(body, &notice); err != nil || !utf8.Valid(body) || len(notice.Emails) == 0 {
				t.Fatalf("%s: %v in %s", name, err, body)
			}
			e := notice.Emails[0]
			if len(e.Subject) > maxSubject || !slices.Contains(e.Truncated, "from") || !slices.Contains(e.Truncated, "keywords") ||
				slices.Contains(e.Truncated, "subject") != (len(text) > maxSubject) || e.From[0].Email != "" || len(e.From) != 1 {
				t.Errorf("%s: %+v", name, e)
			}
			rows += len(n.rows)
		}
		if rows != 3 {
			t.Errorf("%s: %d of 3 mails accounted for", name, rows)
		}
	}
}

func TestShortenCutsBetweenCharacters(t *testing.T) {
	t.Parallel()
	for text, want := range map[string]string{"abcdef": "abcd", "abcé": "abc", "ab🎉": "ab", "abcd": "abcd", "a\nb": "a b"} {
		if got, _ := shorten(text, 4); got != want {
			t.Errorf("shorten(%q) = %q, want %q", text, got, want)
		}
	}
}

func TestWindow(t *testing.T) {
	t.Parallel()
	w, now := newWindow(2, time.Minute), time.Now()
	for i, want := range []bool{true, true, false} {
		if w.take("a", now) != want {
			t.Errorf("event %d of a: want allowed=%v", i+1, want)
		}
	}
	if !w.take("b", now) || !w.full("a", now) {
		t.Error("the keys share their limit")
	}
	if w.full("a", now.Add(time.Minute)) || !w.take("a", now.Add(time.Minute)) {
		t.Error("it does not pass")
	}
	w.sweep(now.Add(time.Hour))
	if len(w.hits) != 0 {
		t.Error("the sweep remembers")
	}
}
