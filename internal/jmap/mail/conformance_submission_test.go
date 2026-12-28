package mail_test

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/GrupoNU/muu/internal/jmap"
	"github.com/GrupoNU/muu/internal/jmap/mail"
	"github.com/GrupoNU/muu/internal/store"
)

// A DECLARED RESTRICTION: an email is submitted once.
//
// RFC 8621 §7: "An *EmailSubmission* object represents the submission of an Email
// for delivery to one or more recipients." Nothing there limits an email to one,
// and §7.5 names no error for a second. This server refuses it (migration 0020):
// of the submissions of one email, or of one Message-ID, one is waiting, being
// sent or sent. A second is a request that was repeated, and the same mail twice
// for whoever gets it.
//
// What a client loses is sending one email again, unchanged, to other people. It
// has to make another, with its own Message-ID.
//
// The error is alreadyExists: RFC 8620 §5.4, "The server forbids duplicates, and
// the record already exists in the target account. An "existingId" property of type
// "Id" MUST be included on the SetError object with the id of the existing record."
// That is written for /copy, and RFC 8621 uses it so in Email/copy (§4.7) and
// Email/import (§4.8). In a /set it is an extension of this server: RFC 8620 §5.3
// leaves other types to the description of each method, and §7.5 has none for this.
// A client that does not know it reads a create that was refused, which is right.
//
// Requires MUU_TEST_DATABASE_URL; skips cleanly without it.
func TestConformanceAnEmailIsSubmittedOnce(t *testing.T) {
	f := newFixture(t)
	submissions, err := mail.NewSubmissionAdapter(f.store, nil)
	if err != nil {
		t.Fatal(err)
	}
	f.deps.Submissions = submissions
	// Asked for by the registration. Nothing here changes an email.
	f.deps.Writer = struct{ mail.EmailWriter }{}
	raw := func(messageID string) []byte {
		return []byte(fmt.Sprintf("From: %s\r\nTo: dest@example.test\r\nSubject: once\r\nMessage-ID: <%s>\r\n"+
			"Date: Mon, 10 Aug 2026 10:00:00 +0000\r\n\r\nHello.\r\n", f.account.Email, messageID))
	}
	first := mail.EncodeEmailID(f.seedRaw(t, raw("once@example.test"), f.inbox, 1, store.FlagDraft, nil))
	// The same message, made again.
	copied := mail.EncodeEmailID(f.seedRaw(t, append(raw("once@example.test"), "Again.\r\n"...), f.inbox, 2, store.FlagDraft, nil))

	registry := jmap.NewRegistry()
	mail.RegisterSubmissionMethods(registry, f.deps)
	engine := jmap.NewEngine(registry, jmap.DefaultLimits(), []string{jmap.CapCore, jmap.CapMail, jmap.CapSubmission}, nil)
	call := func(method, args string) map[string]any {
		t.Helper()
		body := fmt.Sprintf(`{"using":["urn:ietf:params:jmap:core","urn:ietf:params:jmap:mail","urn:ietf:params:jmap:submission"],`+
			`"methodCalls":[[%q,%s,"c1"]]}`, method, args)
		resp, rerr := engine.Process(f.callerCtx(), []byte(body), "session-1")
		if rerr != nil {
			t.Fatalf("request-level error: %v", rerr)
		}
		inv := resp.MethodResponses[0]
		if inv.Name != method {
			t.Fatalf("%s: %s", inv.Name, inv.Args)
		}
		var out map[string]any
		if err := json.Unmarshal(inv.Args, &out); err != nil {
			t.Fatal(err)
		}
		return out
	}
	submit := func(emailID string) (created, refused map[string]any) {
		t.Helper()
		out := call("EmailSubmission/set", fmt.Sprintf(`{"accountId":%q,"create":{"s":{"identityId":%q,"emailId":%q}}}`,
			f.accountID(), "primary", emailID))
		if m, ok := out["created"].(map[string]any); ok {
			created, _ = m["s"].(map[string]any)
		}
		if m, ok := out["notCreated"].(map[string]any); ok {
			refused, _ = m["s"].(map[string]any)
		}
		return created, refused
	}

	created, refused := submit(first)
	if created == nil {
		t.Fatalf("the first submission was refused: %v", refused)
	}
	for name, emailID := range map[string]string{"the same email": first, "another with its Message-ID": copied} {
		_, refused := submit(emailID)
		if refused["type"] != "alreadyExists" {
			t.Fatalf("%s: %v, want alreadyExists", name, refused)
		}
		// §5.4: existingId is a MUST, and it is the id of a record.
		id, _ := refused["existingId"].(string)
		if id == "" || id != created["id"] {
			t.Errorf("%s: existingId = %q, want %v", name, id, created["id"])
		}
		got := call("EmailSubmission/get", fmt.Sprintf(`{"accountId":%q,"ids":[%q]}`, f.accountID(), id))
		if list, _ := got["list"].([]any); len(list) != 1 {
			t.Errorf("%s: existingId names no record: %v", name, got)
		}
		if desc, _ := refused["description"].(string); strings.TrimSpace(desc) == "" {
			t.Errorf("%s: the refusal does not say why", name)
		}
	}
	// What never left is no duplicate.
	call("EmailSubmission/set", fmt.Sprintf(`{"accountId":%q,"update":{%q:{"undoStatus":"canceled"}}}`, f.accountID(), created["id"]))
	if created, refused := submit(copied); created == nil {
		t.Errorf("after canceling the first: %v", refused)
	}
}
