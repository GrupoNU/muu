package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"strconv"
	"strings"
	"time"

	"github.com/GrupoNU/muu/internal/store"
	"github.com/GrupoNU/muu/internal/submit"
)

const submissionUsage = `muuctl submission — messages on their way out

Usage:
  muuctl submission mark-sent <intent_id>

Records that the mail server took a message, so that muud does not send it again
when it starts. For one case: muud logged "CRITICAL: acceptance could not be
persisted", and <intent_id> is the number of that line. Stop muud first.

NEVER use it for another message that was being sent when muud stopped. That one
has not left, as far as anybody knows: recorded as sent, nobody ever gets it.
`

type submissionStore interface {
	SendIntentByID(ctx context.Context, id int64) (store.SendIntent, error)
	GetAccount(ctx context.Context, id int64) (store.Account, error)
	GetMessage(ctx context.Context, id int64) (store.Message, error)
	OtherPrograms(ctx context.Context, own string) (names []string, known bool, err error)
	RecordAcceptance(ctx context.Context, id int64) (bool, error)
	AppendAudit(ctx context.Context, l store.AuditLine) error
}

func submissionCommand(ctx context.Context, e *env, args []string) error {
	if len(args) == 0 {
		return usageErrorf("submission needs a subcommand (mark-sent)")
	}
	if args[0] == "help" || args[0] == "-h" || args[0] == "--help" {
		out(e.stdout, submissionUsage)
		return nil
	}
	if args[0] != "mark-sent" {
		return usageErrorf("unknown submission subcommand %q (want mark-sent)", args[0])
	}
	fs := flag.NewFlagSet("submission mark-sent", flag.ContinueOnError)
	fs.SetOutput(e.stderr)
	fs.Usage = func() { out(e.stderr, submissionUsage) }
	if err := fs.Parse(args[1:]); err != nil {
		return errUsage
	}
	if fs.NArg() != 1 {
		return usageErrorf("submission mark-sent needs one intent_id")
	}
	id, err := strconv.ParseInt(fs.Arg(0), 10, 64)
	if err != nil || id <= 0 {
		return usageErrorf("%q is not an intent_id: it is the number of that name in the log line, and not the Message-ID", fs.Arg(0))
	}
	st, err := openStore(ctx)
	if err != nil {
		return err
	}
	defer st.Close()
	return runMarkSent(ctx, e, st, id)
}

func runMarkSent(ctx context.Context, e *env, st submissionStore, id int64) error {
	in, err := st.SendIntentByID(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return fmt.Errorf("there is no submission %d", id)
	}
	if err != nil {
		return err
	}
	showSubmission(ctx, e, st, in)
	if !in.AcceptanceIsMissing() {
		return fmt.Errorf("nothing was changed: %s", whyNot(in))
	}

	// muud may be sending this very message now, and may still fail to.
	others, known, err := st.OtherPrograms(ctx, programName)
	if err != nil {
		return err
	}
	for _, name := range others {
		// Every muud since this command exists has its name, and an older one has none.
		if name == daemonName || name == store.UnnamedProgram {
			return fmt.Errorf("nothing was changed: %s is connected to the database. Stop muud first", shownList(others))
		}
	}
	if len(others) > 0 {
		outf(e.stderr, "Also connected to the database: %s. Make sure that none of them is muud.\n", shownList(others))
	}
	if !known {
		outln(e.stderr, "Whether muud is running cannot be told: the connection string gives every program the same name. Make sure that it is stopped.")
	}

	out(e.stderr, `
Go on only if the log of muud says "CRITICAL: acceptance could not be persisted"
with this intent_id. Any other message has not left, as far as anybody knows, and
recorded as sent it never will.
Type "sent" to record that it left: `)
	line, err := bufio.NewReader(io.LimitReader(e.stdin, 100)).ReadString('\n')
	if err != nil && !errors.Is(err, io.EOF) {
		return fmt.Errorf("reading the answer: %w", err)
	}
	if strings.TrimSpace(line) != "sent" {
		return errors.New("nothing was changed")
	}
	done, err := st.RecordAcceptance(ctx, id)
	if err != nil {
		return err
	}
	if !done {
		return errors.New("nothing was changed: something else happened to it meanwhile")
	}
	outf(e.stdout, "Submission %d is recorded as sent. muud does not send it again.\n", id)
	if err := st.AppendAudit(ctx, store.AuditLine{
		ActorID: programName, Action: "submission.mark-sent", Result: "ok", Note: strconv.FormatInt(id, 10),
	}); err != nil {
		e.logger.Warn("it was recorded, but its audit line could not be written", "error", err)
	}
	return nil
}

// whyNot says what became of a submission that is not a candidate.
func whyNot(in store.SendIntent) string {
	switch {
	case in.Accepted():
		return "it is recorded already that the mail server took it"
	case in.State == store.IntentCanceled:
		return "it was canceled, and did not leave"
	case in.State == store.IntentFailed:
		return "it was given up: the mail server did not take it"
	case in.State == store.IntentQueued && in.HeldSince != nil:
		return "it waited in a backup that was restored. muud does not send it unless it can tell that it had not left; otherwise its owner cancels it"
	case in.State == store.IntentQueued:
		return "it is waiting to be sent, so it has not left. If muud started after the CRITICAL line, it may have sent it again already"
	}
	return "it is " + string(in.State)
}

// showSubmission shows which message it is. The sender wrote nearly all of it, and
// it goes to an operator's terminal: see shown.
func showSubmission(ctx context.Context, e *env, st submissionStore, in store.SendIntent) {
	from, subject := "?", "?"
	if a, err := st.GetAccount(ctx, in.AccountID); err == nil {
		from = shown(a.Email)
	}
	if m, err := st.GetMessage(ctx, in.EmailID); err == nil && m.AccountID == in.AccountID {
		subject = shown(m.Subject)
	}
	to := "?"
	var envelope submit.IntentEnvelope
	if err := json.Unmarshal(in.Payload, &envelope); err == nil {
		to = shownList(envelope.RcptTo)
	}
	outf(e.stdout, "Submission  %d (%s)\nAccount     %s\nTo          %s\nSubject     %s\nMessage-ID  %s\nMade        %s\nLast tried  %s\n",
		in.ID, in.State, from, to, subject, shown(in.MessageRFCID),
		in.CreatedAt.UTC().Format(time.RFC3339), in.UpdatedAt.UTC().Format(time.RFC3339))
}

// daemonName is how muud shows to PostgreSQL (cmd/muud).
const daemonName = "muud"

const (
	mostShown     = 200 // characters of a text
	mostShownList = 10
)

// shown makes a text of somebody else safe for a terminal: in quotes, and with
// everything that is not visible ASCII written as an escape.
func shown(s string) string {
	if r := []rune(s); len(r) > mostShown {
		return strconv.QuoteToASCII(string(r[:mostShown])) + "..."
	}
	return strconv.QuoteToASCII(s)
}

func shownList(all []string) string {
	var parts []string
	for i, s := range all {
		if i == mostShownList {
			parts = append(parts, fmt.Sprintf("and %d more", len(all)-i))
			break
		}
		parts = append(parts, shown(s))
	}
	return strings.Join(parts, ", ")
}
