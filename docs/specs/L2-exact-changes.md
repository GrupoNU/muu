# L2 — Exact changes

> **Status:** v1, built. **Level:** L2.
> **Base:** `L2-jmap-server.md`, `L2-sync-engine.md`, RFC 8620 §5.1–§5.3 and §7.1, RFC 8621 §2.2 and §3.
> **Why now:** the phone app is about to keep its own copy of the mail. A client with a copy that misses one change shows a message unread, or in the Inbox, for ever.

## 1. The contract

1. **Exact.** Whatever the interleaving of transactions and whatever `maxChanges`, a client that follows the `newState` of `/changes` hears at least once of every committed change, for every type that announces `/changes`: Email, Mailbox, Thread, EmailSubmission, Identity and Prefs. (SieveScript and Quota always answer `cannotCalculateChanges`; the `/queryChanges` methods too.)
2. **Epoch.** When ids or states may have stopped meaning what they meant, an opaque `epoch` changes, and every state of the old one gets `cannotCalculateChanges`.
3. **No id is given twice.** An id a client holds names the message it named, or nothing.
4. **`htmlPolicy`** changes when the server's HTML sanitizer does.

Hearing something twice is allowed. Not hearing of it is not.

## 2. What was wrong

The cursor was a date, `max(updated_at)`. Reproduced against PostgreSQL 17:

| # | What happened | Where |
|---|---|---|
| E-1 | A page cuts a transaction in two: its rows have one date, and the next page asks for later ones | Email, Thread, EmailSubmission |
| E-2 | A transaction that begins first and commits last has a date the cursor already passed | All six types |
| E-3 | What commits between the query of the rows and that of the state is skipped | All six; Prefs also read the object before the state in `/get` |
| E-4 | `Mailbox/changes` ignores `maxChanges` and says that there is no more; it does not name the folder a message was moved **from**, nor a folder deleted. The Mailbox state does not move when a folder is renamed | Mailbox |
| E-5 | Deleting a folder deletes the marks of its messages with it (a foreign key cascade), so they are never `destroyed` | Email |
| E-6 | A new message gets its conversation in a second transaction, that does not mark the message: a client that heard of it in between keeps the wrong `threadId` | Email |
| E-7 | `emailIds` loses a deleted message and nobody is told | Thread |
| E-8 | A submission says the `threadId` of its email, and is not told of when that changes | EmailSubmission |
| E-9 | A restored store is noticed only while the client is ahead of it, and it gives again ids that it had already given | All |

The states that go out by SSE and push are the same strings, so they had the same faults, and one more: a change with a late commit may not move them at all.

## 3. The number of a change

### 3.1 Alternatives

| | How | Verdict |
|---|---|---|
| **A. A counter per account**, its row locked until the commit | The numbers of an account are committed in order, so "after *n*" can never gain a row at or before *n* | **Chosen.** Its cost is a queue for the writers of one account; §4 keeps it short |
| B. PostgreSQL's transaction number on each row, a snapshot as the state | No lock at all | Exact too, but the state changes when nothing did (any transaction of the server moves it), and in a dump restored on a new server the numbers begin again *below* the ones in the rows: every change is silently lost until they catch up. The failure is the one this spec exists to remove |
| C. A sequence, and readers that wait for older transactions | Short | A reader cannot know whose number is missing without looking at every open transaction, and one that hangs stops `/changes` for everyone |
| D. Writers mark rows as dirty; whoever reads the state numbers them | No queue | Every read of a state writes; each row is written twice, and `message_state` has seven indexes |
| E. An append-only log of changes | The classic | Needs the counter of A for its order, plus a table that grows with each flag and a job that trims it, after which old clients are refused |

### 3.2 The mechanism

`change_counters (account_id, kind, seq)`. Four kinds, because one lock should not serialize what does not meet: `mail` (Email, Mailbox and Thread: a message changes all three), `submission`, `identity` and `prefs`.

The first change of a transaction adds one to the counter, which locks the row until the end; the rest of the transaction uses the same number. Each row written carries it:

- `message_state`, `intents`, `identities` and `account_prefs` have `created_seq` and `changed_seq`.
- `mailbox_changes` and `thread_changes` have a row for each folder and conversation that changed. They are not columns of `mailboxes` and `threads` because they outlive the folder, because `threads` rows are locked by the threading long before its end (§4), and because a folder changes when a message *leaves* it, which its own row does not know.

**Triggers do it, not the callers.** A writer that forgets is the bug that no test finds; with triggers it cannot exist, `psql` included. A row is numbered when what a client sees of it changes: the sync engine's own bookkeeping (UIDs, cursors) does not count.

### 3.3 The state

```
<epoch>-<seq>               everything up to seq was heard
<epoch>-<seq>-<id>-<from>   only between pages: up to id inside of seq,
                            for a client that began at from
```

One number per transaction and `(seq, id)` as the position. RFC 8620 §5.2 forbids more ids than `maxChanges` and asks for an intermediate state when there are more, so a transaction of 5,000 messages has to be cut, and the position says where. A number for each row would do as well, but needs one update of the counter per row: 5,000 versions of one row in a transaction.

A row that changes again while a client is in the middle moves to a later position, and is heard there. That is what `from` is for: whether that row is *new* depends on where the client began, not on the page it is in.

### 3.4 Created, updated, destroyed

- `created` if `created_seq` is after the number the client began at, for all the pages. Something told as created that changes before the last page is told as created again, which is harmless; calling `updated` what the client never saw is not.
- **What was created and destroyed since the state is told as `destroyed`**, not left out. §5.2 says that the server SHOULD leave it out and MAY tell it. A client that found the message in a list, with a `/get` or a query after the state it follows from, would otherwise keep it for ever.
- A message that was taken for deleted and turns up in another folder is `created` again: whoever was told that it was gone does not have it.
- A conversation is `destroyed` when it has no message left. One that gets a message afterwards is `updated`, which is the one case where a client hears of it under a name it may have dropped; `Thread/get` answers it either way.

### 3.5 One read

`/changes` reads the epoch, the counter and the rows in one statement, that is, in one snapshot.

`/get` and `/query` read the state first and the objects after, so an answer is never older than its state. What commits in between is in the answer and is told again. They do not share a snapshot: it would take a transaction around every method, held while bodies are parsed, and three more trips to the database, and would only save that repetition. The order is what matters, and tests hold it.

A client that keeps a copy has to know three things that are not mistakes:

- the `newState` of a `/set` is not a place to follow from (below);
- what was created and destroyed since its state is told as `destroyed`, although it never heard of it;
- a conversation that it was told is `destroyed` may come back as `updated`.

`newState` of a `/set` is what RFC 8620 §5.3 says, the state after it. Another client's change may lie between `oldState` and `newState`, so **it is not a place to follow from**: a client with a copy keeps the state of its last `/changes`. Neither the webmail nor the app uses it.

## 4. The queue

Who waits, and for what:

- **The lock comes last.** Storing 100 messages writes `messages` (the text index, nearly all of the time) before it needs a number. Threading changes `messages.thread_id` during the whole transaction; its numbers are given by a **deferred** trigger, at the commit.
- **Large writes are cut**: flags, expunges, a folder emptied, 500 rows per transaction. They were all repeatable already: the sync engine writes its cursor after them.
- A folder that gets another UIDVALIDITY is detached in parts of 500 too. It takes no number, but whoever marks one of its messages meanwhile holds the counter.
- **The order is: the account, its counter, then rows.** Who deletes an account does the same. Every writer of mail takes the lock before it touches a row that others may want, so two of them cannot wait for each other. A writer that does not (somebody in `psql`) is still exact; it may be the victim of a deadlock, which PostgreSQL breaks in a second. The outbox and the settings do the opposite, rows and then counter: their writers take one row, or skip the locked ones.

Threading and the deletion of an account can still cross with each other. Nobody repeats those two, so the store does, twice at most, when PostgreSQL drops one (`40P01`).

What this costs is measured in §10.

**Proposed, and not done: a limit for how long a write waits** (`lock_timeout`). Today a request waits as long as whoever has the counter, which is 500 rows at most. A limit would give an error instead, but a `/set` writes to Dovecot first and to the store after it: failing there tells the client `serverFail` of a change that was made. So it needs, in this order: the store's half of each write repeated by the server and not by the client; a limit of about 5 seconds, only on the connections of JMAP; and a metric of the waits, to know whether it ever happens. Without the first, it is worse than waiting.

## 5. What stays of the dead

`message_state.mailbox_id` loses its foreign key. A trigger does what it did — no message enters a folder that is not there, checked under the account's lock — and the opposite of what it did when the folder goes: its messages are marked as deleted, and stay.

Nothing is trimmed today, and nothing here changes that. Whoever writes that job has to keep, per account, the number up to which it trimmed, and refuse older states.

## 6. The epoch

### 6.1 Where it is seen

In the session, and in each state:

```json
"https://github.com/GrupoNU/muu/ns/sync": { "epoch": "9f3c1a7b20de", "htmlPolicy": "1" }
```

`Session.state`, and with it `sessionState` in every answer, changes with the epoch: a client learns of it with its next request.

### 6.2 Who notices

`store_epoch` is one row: the epoch, how many times it was renewed, and **who the database is**: the identifier of the PostgreSQL cluster, its timeline, and the object numbers of the database and of the counters' table. A dump restored anywhere, even over the same database, is another set of tables; recovery to a point in time is another timeline.

What that cannot see is a copy of the disk. For it there is an anchor outside: `epoch.json`, next to the blobs, with the epoch, how many times it was renewed, the last number of each account, and the last id that was given. `muud` compares when it starts, before it serves, and every 30 seconds, and writes it again.

| | What `muud` does |
|---|---|
| The database is not who it says it is | Renews |
| Same epoch, and an account's number is **lower** than in the file, or fewer accounts were ever created | Renews: the database went back |
| The file was renewed more times than the database | Renews, above both |
| The file is behind | Nothing: a file that is late, or came back with a backup, only knows less |
| The file is of another epoch, renewed as many times | Renews: another database took the place of the one that was here, for instance one from before there were epochs, restored and migrated |
| The file is of another epoch, renewed less times | It was renewed by hand since. Writes it again |
| No file, or not readable as one | Nothing, and writes it |
| It cannot be written | A warning in the log when it begins to fail. The database's own identity still works |
| Two daemons with one database | Both see numbers that only grow |

So the file can only ever say "renew" with a number that this database really gave. The numbers it holds were committed, and PostgreSQL does not lose a commit in a crash (`fsync` and `synchronous_commit` as they come).

**What nobody notices:** the disks of both volumes put back together. That is what `muuctl epoch renew` is for, and the restore guide names it. Also what happened in the last 30 seconds before the copy came back, if nothing else gives it away; the ids of §6.3 are the second net.

**What is renewed without need:** a move by dump of a stopped server, `pg_upgrade`, and a planned switch to a replica. Each phone then compares its copy once; it does not download it again, because bodies are kept by `blobId`.

### 6.3 Ids are never given twice

The proposal was ids that carry the epoch. This does the same without touching an id: **a renewal moves every id counter** to `seconds since 1970 × 2²⁰`, to 2²⁰ after where it is, or to 2²⁰ after the last id in `epoch.json`: whichever is farthest (0024).

- What was given after the backup, and lost with it, is never given again: a million ids per second would be needed to reach the next renewal.
- What was given before the backup still names the same message, and stays valid. With an epoch in the id it would have been refused although it is right.
- An id is still what it was, so nothing that keeps, compares or signs one changes: the webmail and its offline copy, the app, push (`push_pending`, and the ids in notices already on a phone), the signatures of the image proxy (they hold the account), and scheduled sends (`intents.email_id`).
- The numbers stay under 2⁵³ until the year 2242.
- `muuctl account add` makes the comparison of §6.2 before it takes an id, because it may run between a restore and the start of `muud`.

It is also done by the migration. A store that is filled again from nothing would otherwise start at 1, where the old one did; and a backup made before this version is covered once it is migrated. Existing ids do not change. It covers `accounts` as well: `a1` on a new store must not be another person.

So the clock can be wrong. It is the only net when both volumes come back together, or when `epoch.json` is lost: then the database server's clock has to be later than at the last renewal.

### 6.4 By hand

`muuctl epoch show` and `muuctl epoch renew`. The daemon may be running: it reads the epoch with every state. Both use `muu_renew_epoch()`, which an operator without `muuctl` can call from `psql`.

### 6.5 What waits to be sent

A submission that was waiting when the backup was made may have left since, and the restored store does not know. So a renewal **holds** every one that the mail server had not accepted (0025). It holds in the same statement that renews, so there is no moment in which the outbox could take one, whoever renews. What was accepted goes on: only its copy in Sent and its state were missing.

Nothing is decided before the account's Sent and Drafts were read again from the mail server, whole: when `muud` starts, or with the next sweep of the reconciler (15 minutes) if it was running. Then:

| | |
|---|---|
| It had a date, and its Message-ID is in Sent, in another email than the one submitted | It left. It is finished as any other, and nothing is transmitted |
| Its date is later than the renewal, and its draft is still in Drafts | It cannot have left. It leaves on its date |
| Anything else | Nobody can tell. **It is never sent by itself** |

A message without a date is always of the third kind. The client files it in Sent when it submits it, before anything is transmitted, so its being there says nothing. These are the ones of the few seconds of the undo window, and those waiting for a mail server that did not answer. One with a date that was tried already is of the third kind as well.

One that nobody can tell about stays `pending` and can be canceled. It says `"delivered": "unknown"`, with the reason in `smtpReply`; one that is held and was not looked at yet says it if its date has passed. The webmail keeps it in Scheduled with a warning, and tells of it above the mail, as of a message that failed. Sending twice cannot be undone, and a message that waits can still be sent.

**What this does not see:** the person canceled a dated message after the backup was made: it comes back, and leaves on its date. That leaves no trace in Dovecot, so it is marked (`restored`, of the triage capability) and Scheduled says that it came back, for its owner to cancel it again. When only the store went back and the draft was edited or deleted since, the draft in the backup is not the one in Drafts, and it does not leave. And a draft that somebody copied to Sent by hand (not moved) is taken for the copy of one that left.

## 7. Clients of before

An old state (`1766600000000000000-26869`) is not of this epoch, so it gets `cannotCalculateChanges`. It would be possible to translate it, and wrong: the client that holds it may have missed changes, and there is no telling which. The refusal is what repairs it. It costs the client one comparison of ids; ids and `blobId` do not change, so nothing it keeps is lost.

No client of ours keeps a state between runs today: the webmail and the app ask for their lists again.

**An older `muud` on the new schema** is not supported (`deploy/README.md` §5.7), and does no harm: the triggers live in the database and go on numbering.

## 8. `htmlPolicy` and the other properties

`mailhtml.PolicyVersion` is a number somebody raises. A test holds a digest of the sanitizer — its code without comments, and the versions of the libraries it uses — and fails when it changes, saying what to do. The digest itself is not the value: a new comment would make every phone download its mail again.

Held by tests: `blobId` is the digest of the bytes, so the same bytes stored twice, or after a renewal, have the same one. `sessionState` changes with the epoch.

## 9. One `receivedAt` (0022)

A walk by date is how a client with a copy fills it, and it did not work either. `Email/get` answered the internal date of IMAP, as RFC 8621 §4.1.1 says; the order of a list, `before`, `after` and the order of a conversation went by the `Date` header. §4.4.1, §4.4.2 and §3 name `receivedAt` in the four. A message written on a computer with the wrong year stayed on top, and a walk with pages of 4 found 10 messages of 25.

Now all of them are the expression that `Email/get` answers, `COALESCE(internal_date, date)`: the internal date, and the header only for a message that came without one. `sentAt` stays the header, and nothing sorts by it (`unsupportedSort`, as before; the `sentAt` of a submission is another thing).

- **An index on the expression, not a column**, because a column rewrites every message with its text and its GIN indexes. The queries have to spell the expression as the index does; the plan tests hold them to it.
- **The key of a conversation** (`threads.root_message_id`) still comes from its oldest message by the header. It has to be the same when the mail is fetched again from a server that gives it other dates.
- **Imports.** `imapsync` and Dovecot's own tools keep the internal date, and nothing is seen. Where an import did not, every message arrived the day of the import, for IMAP and for any other client: the list shows them together at that date, with that date on each — it already did, but sorted them by another one. The header is in the message (`sentAt`), and a server cannot tell such an import from mail that did arrive that day. The remedy is to import again with the dates.

## 10. The migrations

No row of mail is rewritten: columns with a constant default, empty tables, and one partial index that starts empty. What exists has number 0, "before everything".

**The runner (goose) refuses a gap that is filled later**: a database at 21 that met 0020 for the first time would answer `detected 1 missing (out-of-order) migration`, and `muud` would not start. That is right, and is not relaxed here. 0020 was on another branch while this was written, and was merged first.

### What it takes

PostgreSQL 17 with 128 MB of shared buffers, on a virtual machine of 8 processors that was busy with other work. Messages with a text of 1 KB and their GIN index, 4 accounts.

| | 30,000 messages | 1,000,000 messages |
|---|---|---|
| 0021 | 0.5 s | 0.9 s |
| 0022 | 1.0 s | 3.8 s |

0024 to 0026 write to the function of §6.3, to the submissions and to the folders: nothing that grows with the mail. Undoing 0025 cancels the submissions that are held, because the version before would send them.

`muud` logs `applying database migrations` and `database migrations applied`, and serves after it. There is nothing to answer or to run. On the first request each client gets another `sessionState`, and `cannotCalculateChanges` if it asks with an old state.

The lists and searches of 1,000,000 messages take the same with the index of 0022 as with the one before: a folder 3.2 → 3.4 ms, a folder before a date 4.4 → 3.6 ms, a page of 1,000 of the account 7.4 → 7.9 ms, a search 1.3 → 1.5 ms and 2.4 → 2.1 ms.

### What the queue costs

An account that fills with two folders at once, in batches of 100 with a text of 3 KB and four answers in each five messages, while somebody marks a message every 20 ms. Three runs of each, one after the other, on that same busy machine:

| | Before | After |
|---|---|---|
| Messages stored in a second | 36, 46, 66 | 77, 71, 85 |
| Marking one message meanwhile, median | 18, 10, 8 ms | 13, 18, 12 ms |
| The same, 95 of 100 | 176, 96, 95 ms | 177, 180, 111 ms |
| 4,000 flags at once, each | 0.17, 0.22, 0.18 ms | 0.11 ms, in one statement |
| Emptying a folder, each message | 0.05–0.1 ms | 0.17–0.2 ms |

It does not fill more slowly: a write for each message in `threads`, and its index, are not needed any more. Marking a message is a few milliseconds slower in the middle, and within what the machine varies by itself at the end; the target of 100 ms holds in the middle and not at the end, before and after.

## 11. Acceptance

| | |
|---|---|
| A-1 | Random writers, overlapping transactions, clients with random pages: every copy ends equal to the account, for the six types. The same test fails on the code of before |
| A-2 | One test for each of E-1 to E-9 |
| A-3 | Another epoch, and the old grammar: `cannotCalculateChanges` for the six types |
| A-4 | The table of §6.2, and a real dump restored over the same server |
| A-5 | No id given after a renewal was ever given before, also with the clock behind |
| A-6 | A flag while a large account fills: under 100 ms in the median. Not at the end: 95 of 100 are under 180 ms, on a busy machine (§10) |
| A-7 | The webmail and the app do not change |
| A-8 | Lists, searches, collapsed or not, filters and conversations go by the `receivedAt` that is answered, and a walk by date finds everything |
| A-9 | Nothing that waited in a backup is transmitted before Sent was read again, nor afterwards if nobody can tell |
