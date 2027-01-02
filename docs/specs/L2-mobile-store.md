# Spec L2 — Mail stored on the phone (epic M6)

> **Status:** draft v2. S1 to S8 are built and switched on: the app keeps mail, on Android and with a server that says exactly what changes (§7.1). It was seen on an emulator, and **not yet on the A01** (§17, §19). What the maintainers decided, and what is left to decide, is in §16; what changed, in §19.
> **Level:** L2, reinforced review: it holds people's mail, their unsent writing, and the order to erase both.
> **Base:** [mobile plan](L3-mobile-app-plan.md) M6, A-M7 to A-M11, D-M9 · [device sessions](L2-device-sessions.md) §5.14, §5.20 · [app contract](app-sign-in-contract.md) §4, §9 · [push](L2-push.md) §6.9 · [`mobile/README.md`](../../mobile/README.md), "How a message is sent".
> **Measured by:** [`spikes/mobile-store`](../../spikes/mobile-store/README.md), 2026-12-25. Every number here says where it was taken.
> **Done when:** a phone with 2 GB and 100,000 messages opens on its Inbox without a network, everything done there without one reaches the server once, and an order to erase leaves nothing that can be read, also when the phone is switched off in the middle.

## 1. What it is, and what it is not

The app keeps a copy of the mail so that it opens at once, scrolls without waiting and works on a train. The server stays the only one who knows (principle P2): the copy is thrown away whenever there is a doubt.

**There are two kinds of data, and nothing in this design treats them alike:**

| | The copy | What is the person's |
|---|---|---|
| What | Folders, headers, bodies, attachments, search index | Drafts, messages on their way out, actions not sent yet, settings of this phone |
| If it is lost | It is downloaded again | It is lost for good |
| Who may erase it | Anything: an order, or a doubt | **Only an order**: `wipe: true` from its server, or the person. A doubt sets it aside (§6.5) |
| File | `mail.db`, `files/` | `own.db` |
| Commit | `synchronous=NORMAL`: a power cut may undo the last seconds | `synchronous=FULL`: committed is on the disk |
| Disk full | It is the one that gives room | It keeps writing in that room |
| Damaged | Deleted and filled again | Rescued row by row; the damaged file is set aside |
| New version of the schema | May start from nothing | Never |
| `wipe: true`, or the person takes the account off | Erased | Erased |

Outside of it: triage screens (M7), search screens (M10), notifications (M11). §12 says what they get from here. §12.3 says what changes on iOS.

## 2. Decisions

| # | Decision | Why, and what was left out |
|---|---|---|
| ST-1 | **op-sqlite with SQLCipher 4**, behind an interface of ours with four methods | §3. The interface is what makes it cheap to change |
| ST-2 | **One folder for each sign-in, one pair of databases for each account in it** | The plan says one database per account, and A-M7 asks for server + sign-in + `accountId`. An order to erase is for a sign-in: one folder and one hardware key. One database for the whole app was left out: erasing one account would leave its pages in everybody's file |
| ST-3 | **Two databases**, `mail.db` and `own.db` | §1. In one file, damage, a full disk or a change of schema would put unsent writing at risk to save a copy |
| ST-4 | **Random keys, sealed by a hardware key that asks for no unlocking** | §5. A key tied to the fingerprint cannot be used by a notification with the phone locked, and is lost when a finger is added |
| ST-5 | **The number of a row is its date** | §4.2. The list, "All inboxes" and search by date are one walk each, with no index and no sort |
| ST-6 | **Conversations are counted when mail arrives, not when it is shown** | §4.3. Grouping 100,000 messages on demand took 350 to 3,000 ms; walking the table, 2 to 18 |
| ST-7 | **Deltas are asked from the state the server had *before* the question**, and applied in the same transaction as the new cursor | §7.2. Repeating a change is harmless; missing one is for ever |
| ST-8 | **The server has to change first** | §7.1. Three ways of losing a change were found in `Email/changes`, and one way of confusing two messages after a restore |
| ST-9 | **An action is a wish about certain messages**, not a request to repeat | §8. Archiving twice archives once; the second "destroy" of today deletes for good |
| ST-10 | **Bodies are kept as the server sent them** | §9. The app's sanitizer runs each time, with today's rules |
| ST-12 | **Unsent writing is never erased by deduction** | §6.5. A key that is missing, a record that is missing, an account that is not listed, an error nobody knows: each one has an innocent explanation, and guessing wrong costs somebody's work |
| ST-11 | **No native code opens a database** | §12.2. Two processes on one file, on iOS, end with the system closing the app |

## 3. The library

### 3.1 Facts, checked on 2026-12-24

| | expo-sqlite 58.0.20 | op-sqlite 19.1.0 |
|---|---|---|
| Licence | MIT | MIT |
| Published | 2026-12-22, with npm provenance | 2026-12-24, with npm provenance. 19.0.8 (2026-12-14) differs only in the build file: the OpenSSL below |
| Who maintains it | Expo | One person wrote almost all of it (1,173 commits; the next has 13). 10 issues open |
| SQLite / SQLCipher | 3.53.3 / 4.17.0 | 3.54.1 / 4.21.0. The newest is 4.22.0 (2026-12-15) |
| **OpenSSL on Android** | **3.3.2, out of support**, fixed in its build file. [Issue 51975](https://github.com/expo/expo/issues/51975) is open, without an answer from Expo | 3.5.10, LTS until 2030-04-08, and another can be named in `package.json`. **It is a binary built by a third person** (`io.github.ronickg:openssl`), as in the other one |
| Encryption on iOS | Apple's CommonCrypto | The pod `OpenSSL-Universal`, without a fixed version. The newest in the CocoaPods index is 3.6.2000, and 3.6 has no support; there is no 3.5 |
| 32 bits (`armeabi-v7a`), 16 KB pages | Yes, compiled from source | Yes, compiled from source |
| New Architecture | Yes | Yes |
| FTS5 | Yes | Yes |
| Result code of an error | Only in the text | `code` and `extendedCode` |
| Work off the JavaScript thread | Each call | One thread for each connection |
| Atomic batch in one call | No: BEGIN, each statement and COMMIT are trips | Yes, `executeBatch` |

Licences: SQLCipher Community Edition is BSD-style and asks to be credited inside the app; OpenSSL 3 is Apache-2.0, which goes into the AGPL-3.0. `npm run licenses` reads only npm packages: both have to be added by hand to "Components by others". The stores' question about encryption stays where the plan has it (M13).

**SQLCipher 5 is coming** (5.0.0-rc.1, 2026-12-15) and its files are not compatible with 4 by default. `PRAGMA cipher_compatibility = 4` is set on every open, so that updating the library cannot turn a database into one that does not open. Changing format is a slice of its own: `mail.db` is filled again, `own.db` is exported to a new file.

### 3.2 Measured

100,000 invented messages in Spanish, 10,000 of them with body, on an Android 15 emulator (x86_64, 2 cores, 2 GB). **It is not a phone, and the PC was busy:** the same work took from 25 to 62 s. Only what came out the same in three runs counts; the whole tables are in the [results](../../spikes/mobile-store/RESULTS.md).

| | expo-sqlite | op-sqlite |
|---|---|---|
| Page of the list, median in each run | 7 to 18 ms | 2 to 7 ms |
| 2,000 rows, one by one | 1.1 to 2.9 s | 0.10 to 0.13 s |
| The same in one parameter | 50 to 110 ms | 60 to 150 ms |
| First search of a word, and the next ones | up to 62 ms, then 3 to 11 | up to 25 ms, then 1 to 2 |
| New process: open and first list | 36 to 431 ms | 8 to 103 ms |
| Everything, from nothing | 25 to 62 s | 19 to 35 s |
| Delta of 100 messages | 75 to 280 ms | 90 to 200 ms |
| File | 151 MB | 151 MB |
| Closed by the system while writing, six times | Nothing by halves | Nothing by halves |
| Added to the APK, `armeabi-v7a` | 5.2 MB, by its files | 5.3 MB, measured (2.6 to download) |

The encryption costs 5% of file and about twice the time of what writes; on a page of the list it does not show.

**On the Galaxy A01**, 2026-12-30 (Android 12, 32 bits, 8 cores, 1.8 GB), the same 100,000 messages. Milliseconds:

| | expo-sqlite | op-sqlite |
|---|---|---|
| Page of the list, median and p95 | 38 and 45 | **13 and 15** |
| The same while a delta is applied | 18 and 95 | **6 and 13** |
| New process, three times: open + first list | — | 19, 21 and 14, and 26 to 50 for the key |
| Search, the slowest of eleven shapes | 75 | 50 |
| 2,000 rows, one by one | 1,395 | 291 |
| Delta of 100 messages, median and worst | 226 and 871 | 182 and 664 |
| — longest pause of the JavaScript thread | 133 | **143**, four times over 100 |
| Everything, from nothing | 63 s | 62 s |
| Memory over the app at rest | 14 MB | 26 MB |

### 3.3 What is chosen

**op-sqlite 19.1.0, pinned.** Speed does not decide: both are well under what the screen needs. These do:

1. **Its OpenSSL has support, and it is meant to be changed.** The other one ships a version without support, and the way out is to replace it behind the library's back in our build. Whose binary it is, is another matter: below.
2. **It says what went wrong with a number.** Full, damaged and wrong key lead to opposite actions (§10), and one of them deletes. With the other they have to be read in a sentence in English.
3. **A batch is one call.** In the other, `BEGIN`, each statement and `COMMIT` are separate trips, and anything else that uses the connection meanwhile gets inside. Its exclusive transaction opens a connection of its own, that does not have the key.

What is against it is real: **one person maintains it**, it publishes a version every week or two, and it brings in its package engines that we do not use (they are compiled only if asked for). So: the interface below; exact versions, two weeks old except for security, which puts 19.1.0 at 2027-01-07; and the way back is known, because the file is SQLCipher 4 for both. **The A01 confirmed it** (2026-12-30): it reaches §15 with room to spare, but for the pause of a delta, which is the same with both libraries and is solved with smaller batches (§10.1).

**A module of our own over SQLCipher** was left out. It is what the project did for the key and the WebView, but there the surface was a hundred lines; here it is threads, statements and conversions on two systems, for something both libraries do.

**Three conditions** (D-1), all in slice S1:

*1. OpenSSL is built by us.* Everything the phone keeps goes through that `libcrypto.so`.

| | Fixed by its checksum | Built by us |
|---|---|---|
| What it guarantees | That it is always the same file. Nothing about what is in it | That it is the source that OpenSSL signed, for whoever repeats the build |
| Who is trusted | One more person, with their account of Maven Central and their GitHub Actions. `ndkports`, 10 stars | OpenSSL and the NDK, which are trusted already |
| A security fix | When that person publishes it | When OpenSSL does. **It is also our duty to notice** |
| Source of every version (plan, M13) | A link to somebody else's workflow | In our repository |
| Cost | An hour | Some days: a job on Linux that checks the signature of the source, builds `libcrypto` for each ABI with the NDK of the app and only what SQLCipher uses, packs it as op-sqlite expects (`opensslArtifact`), and is repeated with each fix of the 3.5 line, a few times a year. An estimate, not a measurement |

**Decided: built by us, before anybody who is not a maintainer installs the app, pilots included.** The checksum is the first step and stays afterwards: our own file is taken by checksum too. Until then, for development only, `openssl-3.5.10-1.aar` with SHA-256 `9b1b92af54257af838911e10d3a34becc9a7ad06aa9ba018f3e48bef4ce5a4a9`, compared twice: by Gradle, which is who downloads it (`verification-metadata.xml`, that trusts everything else as today), and by our build script. Another file stops the build.

**It is a slice of its own (O), and a duty that does not end:**

- *Who:* the maintainers who publish the app, from a runbook that comes with the slice.
- *What tells them:* the monthly review of dependencies, where OpenSSL has its line, and a job in this repository that compares the newest version of the line with ours once a week and opens an issue.
- *When:* a fix of a flaw rated high or critical, or of any rating in what SQLCipher uses (AES, SHA-2, HMAC, PBKDF2, random numbers), is in a published version of the app within a week. The others, with the next version of the app, and a month at most.
- *What is published:* the script, the version, the key that signed the source, and the checksum of each file. A second build on another machine has to give the same files; if it cannot, the slice says what differs and why.
- *The end:* the 3.5 line has support until 2030-04-08. Moving to the next one begins a year before.

*2. No extensions.* The library turns their loading on in every connection, after the key (`cpp/OPBridge.cpp`, line 183), for SQL too. There is no `PRAGMA` that turns it off, and `SQLITE_OMIT_LOAD_EXTENSION` takes out of SQLite two functions that the library calls, so it would not link. What is left is **a patch of two places**: 0 in that line, and an error in `opsqlite_load_extension`, which turns it on again. It is applied on installing, fails if the file is not the one it was made for, and is offered upstream as a setting. On the phone `SELECT load_extension('x')` has to answer "not authorized".

*3. iOS.* To fix the pod, there has to be a version worth fixing, and the index has none with support. So: SQLCipher over Apple's CommonCrypto, as expo-sqlite does, with a patch to the podspec. If that does not work on the first Mac, the pod fixed to its tag 4.1.1000 (OpenSSL 4.1 has support until 2027-11-23), by commit. No build for iOS before that is decided.

**The interface** (`mobile/src/store/db.ts`) is `all`, `batch`, `interrupt` and `close`. Nothing else of the library is used, and **nothing that ends in `Sync`**: those calls run on the JavaScript thread without waiting for the connection's own, and its fast mode compiles SQLite without the lock that would make that safe (`SQLITE_THREADSAFE=2`). Its transactions with a callback are made of them. So the app has only `executeBatch` and `execute`, and compiles with `SQLITE_THREADSAFE=1` besides. The same SQL runs in the unit tests over `node:sqlite`.

**Settings, checked on every open and not assumed.** The library compiles SQLite with `synchronous=NORMAL` for WAL (`performanceMode`), which is wrong for `own.db`:

| | `mail.db` | `own.db` |
|---|---|---|
| `cipher_version` | Has to answer, or nothing is written: without SQLCipher in the build, a key is ignored in silence | The same |
| `journal_mode` | WAL | WAL |
| `synchronous` | NORMAL | **FULL**, and `fullfsync=ON` on iOS |
| `temp_store` | MEMORY: SQLCipher does not encrypt temporary files | The same |
| `cache_size` | 4 MB; 2 MB on a small phone | 512 KB |
| `auto_vacuum` | INCREMENTAL, set when it is created | The same |

## 4. What is stored

### 4.1 Where

```
<private, outside of every backup>/mail/<store>/         one for each sign-in
    keys, keys.2            sealed by the hardware key muu.store.<store>, twice
    whose                   recognizes its server and address, without a key (§6.2)
    <account>/mail.db       the copy
    <account>/own.db        what is the person's
    <account>/files/        attachments and pictures, sealed one by one
    <account>/outgoing/     files being attached, in clear, while they are uploaded
<…>/mail/.erase/<store>     an order to erase, from before it begins until it is told (§6.2)
<…>/mail/.aside/<name>/     what is set aside (§6.5)
```

- `<store>` is a random name, written in the record of the sign-in. It is not the sign-in's id: when the same person enters again there is a new sign-in, and it takes the store that was there (§6.4).
- `<account>` is `accountId`, encoded. A-M7 is the path: server and sign-in are the record that names the store, and the account is the folder.
- Android: `noBackupFilesDir`, which no backup and no transfer to another phone takes, whatever the manifest says. iOS: Application Support, marked as excluded from backups, with the protection class "until first user authentication".
- **An account that its session does not list** is closed and not shown. Its copy is erased when a second session object, asked for at least a minute later, does not list it either: somebody may have lost the right to read it. Its `own.db` and `outgoing/` are set aside, and come back by themselves if the account does. Suspended or disabled is an answer of its own (contract §6) and moves nothing.
- **On opening an account's folder its address is compared** with the one in `meta`, with the server's name. After a restore an `accountId` can name another mailbox of the same person, and the draft of one would leave with the From of the other: identities have the same id in all of them. If it is not the same, the copy is erased and the writing is set aside.

### 4.2 `mail.db`

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
  -- 'server', 'account', 'address', 'epoch', 'cursors', 'htmlPolicy', 'windows', 'lastSync'
CREATE TABLE mailbox (n INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, role TEXT, data TEXT NOT NULL);
CREATE TABLE message (
  pk INTEGER PRIMARY KEY,             -- receivedAt in seconds * 2^20 + a number that makes it unique
  id TEXT NOT NULL UNIQUE,            -- the server's
  blob TEXT NOT NULL,                 -- blobId: the bytes, and so the identity that survives a restore
  thread TEXT NOT NULL,
  flags INTEGER NOT NULL,             -- $seen, $flagged, $answered, $forwarded, $draft; attachment
  from_name TEXT, from_email TEXT, subject TEXT, preview TEXT,
  rest TEXT NOT NULL,                 -- the other list properties, as JSON
  seen INTEGER NOT NULL);             -- the reconciliation that last found it (§7.4)
CREATE INDEX message_thread ON message (thread, pk);
CREATE INDEX message_blob ON message (blob);
CREATE INDEX message_unread ON message (pk) WHERE flags & 1 = 0;
CREATE INDEX message_files ON message (pk) WHERE flags & 32 <> 0;
CREATE TABLE place (mailbox INTEGER NOT NULL, pk INTEGER NOT NULL, PRIMARY KEY (mailbox, pk)) WITHOUT ROWID;
CREATE INDEX place_pk ON place (pk);
CREATE TABLE label (keyword TEXT NOT NULL, pk INTEGER NOT NULL, PRIMARY KEY (keyword, pk)) WITHOUT ROWID;
CREATE INDEX label_pk ON label (pk);
CREATE TABLE convo (                  -- one for each conversation in each folder
  mailbox INTEGER NOT NULL, latest INTEGER NOT NULL, thread TEXT NOT NULL,
  count INTEGER NOT NULL, unread INTEGER NOT NULL, starred INTEGER NOT NULL,
  PRIMARY KEY (mailbox, latest)) WITHOUT ROWID;
CREATE INDEX convo_thread ON convo (thread);
CREATE TABLE base (                   -- only for messages with actions not sent yet: what the server last said
  id TEXT PRIMARY KEY, data TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE body (                   -- by the bytes of its message; used: 0 until somebody opens it
  blob TEXT PRIMARY KEY, policy TEXT NOT NULL, size INTEGER NOT NULL, received INTEGER NOT NULL, used INTEGER NOT NULL,
  files TEXT NOT NULL, text TEXT NOT NULL, data TEXT NOT NULL);  -- text: its words, for searching
CREATE INDEX body_rank ON body (used, received, size, policy, blob);
CREATE TABLE file (                   -- owner: the message that brought it
  blob TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL UNIQUE, size INTEGER NOT NULL, used INTEGER NOT NULL);
CREATE VIRTUAL TABLE words USING fts5 (
  subject, people, content, content='', contentless_delete=1, tokenize="unicode61 remove_diacritics 2");
```

- **`pk` is the date.** `receivedAt` never changes for an id (RFC 8621 §4.1.1). Seconds times 2^20 leave room for a million messages in one second, as after an import, and stay an exact number in JavaScript until the year 2242. Dates out of 0 to 2^33 seconds are brought to the edge. So the order of the table is the order of the list, and in FTS5 the newest matches come out first without reading the others.
- **Several folders for a message.** This server puts each one in one folder; JMAP allows more, and the app talks to any JMAP server (P2). `place` costs what the index would.
- **`flags`** has only keywords the app paints. Any other, labels included, is in `label`.
- **`words` keeps no text**, only the index: the text is in `message` and `body`. FTS5 cannot rebuild an index of this kind by itself, so the app drops it and fills it again from those two. No index of prefixes: with it the index goes from 44 to 96 MB. It would only help whoever searches for two letters, which on the emulator took 32 to 64 ms without it.

### 4.3 The list

`convo` is recalculated for the conversations that a transaction touched, inside it. Opening a folder is a walk of forty rows of its key. A second query brings who took part, by `message_thread`.

**A conversation is whole or it is not there.** Each message kept because of its window brings the headers of the rest of its conversation, wherever they are: the row says how many there are, who wrote and whether an older one is unread.

**"All inboxes"** asks each account's database for its next page and puts them together by `pk`, with the account's key to break ties: what `mergePages` does today. No database is attached to another: they have different keys, and one that fails leaves the others on screen.

### 4.4 `own.db`

```sql
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE draft (id TEXT PRIMARY KEY, data TEXT NOT NULL);       -- LocalDraft, version 2: without `account`, and with files named from outgoing/
CREATE TABLE quote (draft TEXT PRIMARY KEY, data TEXT NOT NULL);
CREATE TABLE action (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL, targets TEXT NOT NULL,                        -- [{id, blob, before}]
  change TEXT NOT NULL, made INTEGER NOT NULL,
  asked INTEGER,                                                    -- a request may have left
  undoes INTEGER,
  signin TEXT NOT NULL, epoch TEXT, answered INTEGER);              -- who did it, when its ids were true, and that its server has it
CREATE TABLE setting (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
```

### 4.5 Versions

`PRAGMA user_version`, one transaction for each step. For `mail.db` a step may be "from nothing", when filling it again costs less than converting it; the old one is shown until the new one has the first screen. For `own.db` every step only adds or rewrites, and has a test that starts from a file made by **each** published version. A database from a newer app is not opened nor touched: "Update Muu to see what you were writing."

## 5. Keys

### 5.1 Which

- `muu.store.<store>`: AES-256-GCM, made in the phone's security hardware and not exportable on Android (the TEE, and not StrongBox: D-8). The Secure Enclave has no keys of this kind, so on iOS it is an item of the Keychain, closed with a key of the Enclave that never leaves it, and in the app's memory while it is used (§12.3). Its only job is to open `keys`.
- `keys`: for each account, 32 random bytes for `mail.db`, 32 for `own.db`, 32 for `files/`. It also says whose they are (server, address that signed in, and the address of each account), for the day when the record is not there. Written whole or not at all (`AtomicFile`), with the store's name as associated data, and twice, one after the other: a few damaged bytes must not cost the writing of a sign-in. SQLCipher gets them as raw keys, so that it does not stretch them: stretching a pass phrase took 270 to 640 ms on the emulator, and adds nothing to 256 random bits.

`expo-secure-store` is not the place for them. On Android it seals every value of the app with one key: erasing a value there forgets where it was, and does not make what the disk still has unreadable.

### 5.2 What does not change them

The hardware key is made without `setUserAuthenticationRequired` and without `setUnlockedDeviceRequired`. So changing the PIN, adding a finger or a face, or taking the screen lock off does not lose it (Android invalidates only keys that ask for authentication), and M11 can work with the phone locked. The price is in §5.4. A lock of the app's own is out of the first version (plan §5).

### 5.3 A key that is not there

| What is found | It means | What is done |
|---|---|---|
| The alias is not there, or neither copy of `keys` opens with it (the tag is wrong) | Perhaps lost for good: files that came from elsewhere, a security chip that was reset. Perhaps a Keystore that is not itself during this start, as after an update of the system | A new store begins, with another name and another key, and the mail comes again. **The old one is set aside whole**, and every start tries its key again (§6.5). Nothing is deleted from the Keystore |
| The Keystore fails in any other way | Nobody knows. It happens on real phones, and passes | Nothing is moved nor erased. Work without a store, asking the server as today; try again on the next start. `own.db` closed means that nothing can be sent: the screen says so |
| The first unlock has not happened yet | Nothing is readable, ours or the system's | Do not start |

The first row needs a second look in the same start, after opening the Keystore again. That is enough to begin another store, because it can be undone. It would not be enough to erase.

**A phone restored from another.** Nothing of this travels: the folder is outside of every backup, and hardware keys do not leave the chip. The new phone has the app without accounts. If a maker's tool copies the folder anyway, it is the first row of the table.

### 5.4 What somebody with the phone gets

| Somebody has | They get |
|---|---|
| The phone, off or never unlocked since it was switched on | Nothing. The system's encryption covers the files, and the hardware does not give the key |
| The phone, locked, having been unlocked since | Nothing without breaking the system. **With a way into the system, the mail:** the key does not ask for the PIN. It is the same for any app that notifies with the phone locked |
| The phone, unlocked | The mail, by opening the app. The system's lock is the lock |
| Only a copy of the files (a backup, a repair shop that reads the memory) | Sizes, dates, and the server's `accountId`, which is the name of a folder. **And what is in clear at that moment:** the files being attached (`outgoing/`, D-6), the pictures of the open conversation, and the attachment opened in another app, for an hour (`MailFiles`). No other mail, no addresses |
| Root on the phone while the app runs | Everything, keys included: they are in the memory of the app, and JavaScript cannot clean its strings |
| The phone after an erase | Bytes without a key |

### 5.5 Files

Attachments are sealed one by one with AES-256-GCM in blocks of 64 KB, each with its number and whether it is the last, so that a file cannot be cut or shuffled unnoticed. Their names in the folder are random. To open one in another app it is written in clear to the folder of `MailFiles`, that empties when the process starts, but for what was lent within the hour (`ClearFiles.kt`). **What was given to another app is out of reach:** the screen does not promise otherwise.

The files somebody attaches to a message stay in clear, as now, and only while they are being uploaded (D-6). They move from `writing/` to the account's folder, so that they go where its writing goes.

## 6. Erasing

### 6.1 Which order erases

| | The copy | What is unsent |
|---|---|---|
| The person takes the account off the phone | Erased | Erased, after saying how many messages have not left |
| The server answers `wipe: true` (contract §9) | Erased | Erased |
| The session ended without that order | Kept, closed and not shown | Kept. It goes out when the person enters again |
| 90 days without reaching the server | **Erased** | Kept, closed and not shown, the same |
| Anything that is only deduced: no key, no record, not listed, another address, an unknown error | It may be erased | **Set aside** (§6.5) |

**The 90 days** count from the last answer to a session that was valid. An answer that says that the session is over does not count: the phone of somebody who left the company reaches the server every day. They are looked at on starting, before the databases are opened. The copy goes with `files/`; what is unsent keeps its key and its folder, **and the session keeps its tokens**: while the phone holds anything of that account it goes on asking (contract §9), and still hears an order that comes later. A clock put forward costs a download, and nothing else.

A notice (`session.revoked`) erases nothing. It is a reason to ask the server, which is who gives the order.

### 6.2 In which order

1. **The order is written down:** `.erase/<store>`, with who gave it. The file and its folder are synchronized with the disk (`fsync`) before going on.
2. The record of the sign-in says it too. Nothing new is opened, and the screens let go of the mail.
3. The connections are closed, which interrupts what they were doing. If one does not close in 2 s, the next steps go on without it: an open file can be deleted.
4. **The hardware key is deleted.** From here on nothing can be read.
5. The folder is deleted, and with it everything set aside that was of the same server and address (below).
6. Tokens and the key of the session, as today.
7. **It looks:** no key with that alias, no folder, no tokens. Only then the record says `erased`, and only then the screen says it. If something is left, it says that it could not, and tries again on every start.
8. When the record is gone or says `erased`, `.erase/<store>` goes, last.

**What is already on the phone never waits without a limit for the stores.** Steps 1 to 5 ask the Keystore and the disk, in a line where something else may be going on, and both can hang. Tokens, the key of the session, copied files and sealed drafts were erased before there were stores, and go on being erased by themselves: at the latest five seconds after the order arrived, whether or not the steps before answered. What was late is not forgotten and is not called done: the record says `erased` only after step 7, and the next start finishes. This is a condition for S2 to turn the stores on.

**An order is for a server and an address, and not for a folder.** What was set aside may have another name: a store whose key was lost, one that lost its record, the one of a sign-in that was entered again. None of them can hear an order by itself. So step 1 writes the names of all of them: the store of that session, and every folder set aside that says it was of that server and address. It never reaches the store of another session that is open. If they cannot be looked for at that moment, the order says so, with the server and the address until it is over: it goes as far as it can, looks again each time it is carried out, takes only what was set aside before it, and is not over until then. To find them without any key, each folder has a file `whose`: a random salt, and the SHA-256 of the salt, the server and the address in lower case. It recognizes who is asked about and does not say who it is.

Step 1 is what makes a power cut harmless. Deleting the key is durable at once, and the record may not be: without the file, the next start would find a normal record, a folder and no key, which is the first row of §5.3, and would bring back an account that somebody had removed. **An account with its name in `.erase` is being erased, whatever its record says.**

### 6.3 Halfway

Steps 4 and 5 are in native code, and the application runs them when its process starts, before JavaScript, for each name in `.erase`. So whatever starts the process, a tap or a notice, finishes the erasing first. Native code erases for that reason and no other. (`muu-store`, a module of its own: a content provider, which Android starts before anything else of the app.)

**A folder without a record is not a leftover.** The records are in `expo-secure-store`, which seals all of them with one key of the Keystore. When that key is not there, or does not open a value, it **deletes the value and answers that there is none** (read in its source, 58.0.4: `readJSONEncodedItem`). So "no accounts" can be the first sign of a bad day of the Keystore, and every folder would look like nobody's. The tidying therefore runs in JavaScript, after the records were read without an error, and what it finds is set aside. A record that has no store is a sign-in from before this epic, and gets one.

If the app is closed, the order waits for the phone to talk to its server: at the latest, when somebody opens the app. M11 shortens it to the arrival of the notice. A phone that never connects again never hears it: after 90 days it locks itself (rule 9 of the sessions spec), by the phone's clock, which its owner can move.

### 6.4 The same person enters again

"The same person" is the same server and the same address, as today. Before the new sign-in takes the store:

1. **The old session is asked**, as the contract says for one that ended (§9): with its last access token, and if that is not known any more, once with its refresh token.

| It answers | The store |
|---|---|
| `wipe: true` | Erased. An order that the phone had not heard is not undone by entering again |
| It ended without that order, or it is still open | The new sign-in takes it, with the mail, the cursor and the unsent writing, which goes out |
| It does not know that session any more, or there are no tokens to ask with | Nobody can say whether there was an order. The copy is erased. The writing is given back **as drafts**: nothing goes out by itself |
| No answer in 30 s | The new sign-in begins a store of its own. The old one is set aside with its tokens, and asked again on each start |

   **When the one that did not answer answers later**, the new sign-in has its own copy, so the old copy is erased whatever it says. With `wipe: true` the writing is erased too, and the new store stays: its session is another one, and is open. In any other case the writing is added to the new `own.db`, under the rules of what comes back (§6.5).

2. The new record is written with the name of the store, before the old one leaves the list. If the app closes between both, two records name one store: it belongs to the newer.
3. **The drafts follow without being rewritten.** A row does not say whose it is: `account` is put there when it is loaded, from the record that names the store and the folder it is in. Files are named from `outgoing/`, which is in the same folder. So `DraftFiles.adopt`, which rewrites one draft at a time, has nothing left to do, and the engine never asks for a sign-in that is gone.

### 6.5 Set aside

**What goes there:** `own.db` with its journal, `outgoing/`, and what they need to be opened: `keys` stay with them, and so does the hardware key. Moving is renaming the folder, whole or not at all, with the connections closed. A copy that was erased by deduction does not wait there.

**While it is there** it is not opened by the engine, nothing of it is sent, and no other account sees it. It obeys an order to erase like everything else of its store.

**How it comes back.** By itself, when what was missing appears: the account is listed again with the same address, or the key opens on a later start. If another `own.db` was begun meanwhile, the drafts are added to it: their ids are random and do not collide. **After more than a day everything comes back as a draft**: a message that leaves by itself three weeks later is not what anybody asked for. Within a day, a message on its way out goes on from its stage if it is the same session, or the old one was asked (§6.4); its Message-ID is what keeps it from leaving twice (§8.5). Otherwise it comes back as a draft too.

**Who may see it.** Whoever holds the phone is not always whoever wrote: a store that was closed because its session ended, and lost its record later, would open again for them; and an answer quotes a message of a mailbox that may not be theirs any more. So what was set aside is listed, copied and moved **only while the phone has a session of the same server and the same address, and it was answered as valid in this process**. Without it nothing is opened, not even to count.

**What the person sees**, on the first screen and in Settings, from the first start that finds something there:

| | It says | It offers |
|---|---|---|
| With that session | "Some messages you were writing were kept apart." | **See them:** the list, and for each one: copy the text, take it to an account of this phone (as a draft, choosing the From), erase it. "Erase all" |
| Without it | "There is something that was being written with another account." No name: whoever holds the phone may be somebody else | "Sign in". "Erase it" |
| With it, and it does not open | "This phone cannot open something you were writing in Muu. It will go on trying until January 25." It does not say how many, because it cannot know | "Try now". "Erase it" |

**How it ends.** Whichever comes first:

- The person, or an order, erases it.
- **Thirty days after the notice was shown to the person it belongs to**, with their session, for the first time, if the app was opened on at least three different days since then. A week before, it says it again.
- **Ninety days after it was set aside**, shown or not, if the phone has no session that could hear an order about it. In a lost phone nobody sees notices, and it would stay for ever next to its key. It is by the phone's clock. Since a clock can be wrong, it has to be true on two starts of different days, and the date of an answer of any server, when there is one, corrects it: only backwards, because a server whose clock runs fast must not end anything either.

**When the key is gone for good** the ending is the same, and it is only then that the writing is lost: the phone waits for a key that may come back, and what it holds meanwhile says nothing to anybody. At the end it says it once, plainly: "What you were writing on this phone could not be recovered. What had been saved in Drafts is there."

That somebody else saw the notice begins nothing (decided on 2026-12-30). The ninety days do not depend on who saw it.

## 7. Keeping it equal to the server

### 7.1 What the server does today, and has to change first

Checked with PostgreSQL 17 against the code of this branch. The cursor of `Email/changes` is a date (`max(updated_at)`), and `now()` in PostgreSQL is when a transaction *began*:

| # | What happens | Checked |
|---|---|---|
| SV-1 | **A page cuts a transaction in two.** Everything one transaction changes has the same date, and the next page asks for what is *after* it. Marking many as read, emptying a folder or an import do this | 10 messages changed at once, pages of 4: the client heard of 4 |
| SV-2 | **A transaction that begins first and ends last is never heard of.** Its date is before the cursor the client already has | 2 changed, 1 heard, also when asking again |
| SV-3 | **A change between reading the rows and reading the state is lost.** They are two queries | 1 changed, 0 heard |
| SV-4 | **A restored server is not noticed.** The check is "the client is ahead of everything". One new message after the restore passes it | What was undone by the restore is not told |
| SV-5 | **After a restore, or a store filled again, ids start again from where they were.** `e4f2` can be another message, and the phone may be about to archive it | By reading: they are the table's own counter |
| SV-6 | A folder deleted is never reported by `Mailbox/changes` | Documented in the code |
| SV-7 | **The date it answers is not the one it sorts by.** `receivedAt` is the internal date of IMAP, as RFC 8621 §4.1.1 says; the order, `before` and `after` use the `Date` that the sender wrote (`messages.date`, with the internal one when that is missing or absurd) | By reading: `adapter.go`, `sync/message.go`, `store/search.go`. Found writing v2 |

Of the first six nothing shows in the web, which asks for the list again with each notice. The seventh does: a message with a date of next year stays on top. On a phone with a copy, each one is a message that stays unread, or in the Inbox, for ever.

**The contract with the server.** It is being built apart: `L2-exact-changes.md`, on its own branch, decides how, and it is what counts when both differ. What this design rests on:

1. *Exact changes.* For any sequence of transactions **and any size of page**, whoever follows `newState` hears at least once of every change committed. One number for each transaction is not enough: RFC 8620 §5.2 forbids answering more ids than `maxChanges`, so a transaction that marks 5,000 as read has to be cut, and the state in the middle has to say where. (The mechanism that v1 recommended had SV-1 again.)
2. *The state and the data are one reading*, in `/get` and in `/changes`.
3. *An epoch*, that changes when ids or states stop meaning what they meant: a restore, a store filled again. The session says it, and `sessionState` changes with it, so that a client hears of it in its next answer (RFC 8620 §3.4). What a restore cannot notice by itself has an order of `muuctl`, that the runbook names.
4. *No id is given twice.* An id that the phone holds names the message it named, or nothing: never somebody else's. The same for folders, conversations and submissions. (Its spec does it by moving the counters forward with each epoch, and not by writing the epoch in the ids: an id from before a restore stays good if it was right.) The state of another epoch is `cannotCalculateChanges`.
5. *`blobId` depends on the bytes and on nothing else, and its form never changes.* It is what recognizes a message on both sides of an epoch (§7.5): if it changed, nothing would be recognized.
6. *One submission for each Message-ID* that was not canceled (§8.5).
7. *Order, `before` and `after` go by the `receivedAt` that is answered* (SV-7). Without it, no walk by date is right: the oldest `receivedAt` of a page says nothing about where the next one begins.
8. *`htmlPolicy`*, which changes when the server's sanitizer does (§9).

All but the sixth are on the server's branch, and the sixth is on the one of the compose epic.

SV-6 is solved here: folders are few, and are asked for whole.

**The app asks for a minimum version of Muu** (D-2). With an older one it works, says that the server should be updated, and defends itself as with any other JMAP server that does not announce all this, without looking inside the state:

- It asks from a state that is at least two minutes old, asks for pages of 4,096 and for the messages in a second request, takes a page that was not the last one for a gap (§7.4), and reconciles once a week. It hears more things twice. What a transaction of more than two minutes changed is found in the weekly pass.
- It walks a window by position, and not by date (§7.6).
- **It trusts no id that was not checked:** every action asks first (§8.3), whatever its age.

### 7.2 One round

One line for each account: first what the person did (§8), then what the server has. **On starting, before either, the session is asked for and its epoch compared** with the one in `meta`: nothing that changes anything leaves this process until then. Never both at once: an answer from before an action would undo it on the screen.

```
Email/get {ids: []}                              → S, the state before anything is asked
Email/changes {sinceState: cursor, maxChanges: 500}
Email/get {#ids: created, list properties and blobId}
Email/get {#ids: updated, [id, blobId, mailboxIds, keywords, threadId, receivedAt]}
Mailbox/get {ids: null}
```

It is one HTTP request. Its answer is applied in **one transaction**: rows, `place`, `label`, `convo` of the conversations it touched, `words`, and the cursor. Either all of it is there or none, and doing it twice gives the same. While `hasMoreChanges`, the cursor is `newState`; at the end, S.

- `updated` for an id that is not on the phone: if it now belongs to a window (somebody moved it to the Inbox), its headers are asked for. `receivedAt` is what tells it. If not, nothing.
- `created` with an old date is normal: the server is still filling itself from IMAP. With more than 100, only `id`, `mailboxIds` and `receivedAt` are asked for first, and the headers of those that belong.
- A message of a conversation that is not whole on the phone brings the rest: `Thread/get`, and the headers that are missing (§4.3).
- `destroyed`: the row, its places and its words go. Its body waits until the end of the round, in case the same `blobId` comes back under another id.
- **Another epoch in the session**, or a `blobId` that is not the one the phone has for that id, which is a server that changed epoch without saying it. The round is dropped, and §7.5 begins.
- After the round, the actions not sent yet are painted again over the rows it touched (§8.2).

### 7.3 When

On opening the app and coming back to it, with each notice of the event stream after its pause of today, on pulling the list, and after sending actions. M11 adds the arrival of a push notice. **No timer in the background**: without push, the phone asks when somebody opens the app (D-5).

### 7.4 A gap: `cannotCalculateChanges`

RFC 8620 §5.2 says that the client must invalidate its cache. Here that is: *nothing is trusted until it is seen again*, not a white screen.

1. In one transaction: S is the cursor, and there is a new number of reconciliation, under way. From here rounds go on as always, and what they bring has the number.
2. Walk each window's ids, newest first (§7.6). Those on the phone get their folders, keywords and thread again, and the number; the others, their headers.
3. At the end of a window, what is in it without the number is **asked for by its id**. What answers `notFound` goes, and what answers another folder moves. Not having been seen in a walk is not a proof, and erases nothing. After the last one, the reconciliation is over.

The list stays on the screen meanwhile, and an action on a row that was not seen again yet goes with its `blobId` (§8.3). It can be cut and goes on from the last date of each window. For 100,000 headers it is about 16 MB, against 57 MB of downloading them again.

**UIDVALIDITY.** The server refills the folder matching messages by their bytes, and ids stay: the phone sees some `updated`. A server from before that fix answers with everything `destroyed` and `created`; bodies are kept by `blobId`, so only headers travel.

### 7.5 Another epoch

A server restored from a backup, moved, or filled again. The same walk, but **ids mean nothing**: rows are matched by `blobId` and folder, and get the id they have now, which is the same one when the server gives none twice. Folders are matched first: by role, and those without one by their whole name. Headers, bodies, index and attachments stay.

What is the person's was written with the old ids:

- **Actions** look for their messages by `blobId`, and for the folders they go from and to by role or name, which `change` keeps next to the id. Those that find no message are dropped. If a folder is not there any more, the action is not sent to another one: it is dropped too. The screen says how many of each.
- **Drafts** forget their copy on the server and look for it by Message-ID; if it is not there, they are saved again.
- **A message on its way out** is the delicate one: the server may have forgotten that it sent it. Its Message-ID was chosen when Send was pressed (§8.5), and is looked for in Sent and in Drafts: in Sent, it left. If it was in `submitting` or `submitted` and is not in Sent, **it does not go out by itself**: "We don't know whether this message was sent", and the person decides.

The engine already does nothing to a message by its id alone: to submit, call back, put back in Drafts or throw away, it has to carry the Message-ID it was made under (`isMessage`, on the branch of the compose epic). It is part of this contract, and has to stay in every `destroy` it makes.

### 7.6 The first time

| | What | Why in this order |
|---|---|---|
| 1 | Session, folders, preferences, identities | |
| 2 | S, and it is the cursor from here on | What changes while the rest arrives is heard |
| 3 | The first 50 conversations of the Inbox | There is something to read, as fast as today |
| 4 | Inbox, 90 days, and its bodies of 30. The text of the newest 200 messages takes turns with its pages | What somebody reads first does not wait for the list of three months |
| 5 | The other folders, 90 days | |
| 6 | The rest of the Inbox | |

**The walk.** With a server that announces the contract, by date, newest first, and not by position: positions move when mail arrives or leaves. `before` counts seconds, and an import can put thousands of messages in one, so:

1. Ask for a page `before` B, from position 0. If it comes with fewer than were asked for, the window is over.
2. T is the date of its oldest message. Everything newer than T is complete. **The second T may be cut**: ask for `after` T and `before` T + 1 s, by position, page after page, until one comes short.
3. B is T, and again. B always goes down, so it ends.

Inside one past second positions almost never move. If they do and a message is missed, nothing is erased for it (§7.4, step 3), and the count below finds that it is missing. `anchor` would not do: this server looks for it only inside the first page. With any other server, by position, each page beginning twenty messages before the end of the last one. If those twenty are not the ones that were there, it goes back a page. It can miss a message, and the two nets are the same: nothing is erased for not having been seen, and the count.

A second with more than 100,000 messages, which is as far as the server lets anybody walk, is cut there, and the screen says that there is more on the server.

Each page is a transaction that also writes how far it got, so that a cut loses one page. At the end of a window its count is compared with the folder's; if they differ, §7.4 for that window.

**The next page is asked for while the one before is written.** It is used only if nothing was heard in between: a round lets go of it. Not with data that costs money, nor while everything is looked at again.

While it lasts the app works as today, asking the server for what it does not have. It goes on only with the app on the screen; a bar says how much is left, and nothing waits for it.

### 7.7 What is kept

| | Default (approved in the plan) | Most |
|---|---|---|
| Headers of the Inbox | All | 100,000 for each account. Past them, the list asks the server |
| Headers of other folders | 90 days, and the rest of their conversations | |
| Bodies | 30 days, and 30 days more after being opened | 512 KB each, as the server cuts them; 150 MB in all, 50 MB on a small phone |
| Bodies of Spam | None | |
| Attachments | On demand, or "Keep on this phone" | 500 MB, the least used leave first |

"Days of mail to sync" (30, 90, 365, all) is a setting of the account and the phone. What leaves a window goes once a day, after a round and never before it, with `incremental_vacuum` so that the disk gets the room back.

### 7.8 Data and battery

- With a metered connection: rounds, the first screen, and up to 5,000 headers and the bodies of the last 7 days. The rest waits for one without a limit, or for the person to say "Download now" (D-4).
- Two requests at a time. After a failure, the pauses of `@muu/core/api/patience`; with `Retry-After`, that long.
- The server answers `Email/get` without compressing it. With gzip the headers of 100,000 messages would be about 14 MB instead of 57 (D-7).

## 8. What is done without a connection

### 8.1 A wish about certain messages

An action names **messages**, the ones the person saw, not a conversation: an answer that arrives later is not archived with the others.

| Action | What is asked | Again, after a lost answer | If somebody else moved it meanwhile |
|---|---|---|---|
| Read, unread, star, label | `keywords/x: true` or `null` | The same | The last to arrive stays |
| Archive, move, spam, **delete** | `mailboxIds/<from>: null, mailboxIds/<to>: true` | The same: it is in `<to>` already | This server refuses it, because the result would be two folders. It stays where the other device put it, and nobody is told |
| Snooze, mute | Their own objects | It asks first what there is | M7 decides |
| Delete for good, empty Trash | `destroy` | — | **Never stored.** They need a connection |

**Delete is a move to Trash and never `destroy`.** `destroy` takes to Trash what is not there and deletes for good what is: repeated after a lost answer, it deletes for good. Today's list uses it; it changes with this epic, before anything repeats a request by itself.

### 8.2 On the screen at once

> Built in another way, that gives the same: nothing is written in `mail.db`, there is no `base`, and what waits is painted over each page as it is read. See "What building S5 changed".

1. The action is committed in `own.db`. It is what counts.
2. In `mail.db`, in one transaction: what the server had said of those messages goes to `base`, if it is not there, and the rows are painted as they will be.
3. The line of the account sends it when it can.

A round writes what it brings for such a message in `base`, and the row is painted again from it. When the last action of a message ends, its `base` goes.

The two databases do not commit together. If the app closes between 1 and 2, on starting every action not sent is painted again: painting twice gives the same. **What is on the screen is what the server said with the pending actions on top**, always calculated by one pure function (`project.ts`), and a property test compares it with a server in memory for any order of actions, deltas, cuts and restarts.

### 8.3 Sending them

- In the order they were made. Those next to each other, of the same kind and about different messages, go in one request, up to the server's limit.
- `asked` is committed before the request. An action that is not `asked` never left.
- With a JMAP server where a message can be in several folders, a move adds one and takes one away, and that is right.
- **None leaves before the epoch was compared in this process** (§7.2). If it is another, §7.5 goes first, and gives them the ids of now. It is the first ten seconds of the app that are dangerous: the list on the screen is the one on the disk, and the server may have been restored yesterday.
- *With a server that gives no id twice*, nothing else is needed: an id is the message it was, or `notFound`.
- *Without that*, every action asks first, in a request before it, for the `blobId` and folders of its messages, and for the folders themselves: the one it goes to has to have the role and the name it had. If something is not the same, it is another message or another folder, and it is not touched. The age of the action says nothing: what matters is when the server last said that this id is this message. Between that answer and the action there is still an instant, that only the server can close.
- **Accepted:** the action goes, and the round of §7.2 follows. **Refused for a message:** that message is asked for again. If it is not where the person saw it, or is gone, that is the end of it. If it is, the screen says what could not be done. The others go on. **No answer, 429, 5xx, or a session that ended:** it stays and is repeated; nothing is discarded.
- An account without permission to write refuses all of them: they go, with one notice.
- Actions of more than 30 days are not sent by themselves: "You archived 12 messages on November 20 and they were not sent. Do it now?"

### 8.4 Undo

If the action was not `asked`, it is taken out and the rows are painted again from `base`; it never existed. If it was, another action follows it that puts back what `before` says for each message (what the person saw when they did it), under the same rules. The offer lasts what it lasts today.

### 8.5 The outbox moves in

`Writing` keeps its rules and its stages; only what is under `WritingFiles` changes: `seal` and `unseal` of drafts, quotes and settings become rows of `own.db`. **`seal` resolves when the commit is on the disk**, because the engine's promise rests on it: each stage is written *before* its request. That is why it is FULL.

**It is not enough.** A database can go back in time without a power cut: SQLite takes a frame of the journal whose checksum is wrong for the end of it, and leaves out in silence whatever came after; and there are memories that say that something is written before it is. A message that was `submitted` can be `queued` again. So it must not matter which of its states comes back:

- **The Message-ID is chosen and stored when Send is pressed**, in the same commit that says `queued`, and every later stage has it. (It is how the compose epic does it, and the outbox takes it as it is. v1 had it chosen on creating: gone back, it got another one and was sent twice.)
- **A message found on its way out when the process starts is asked about**, in Drafts and in Sent, whatever its stage, `queued` too. Only one whose Send was pressed in this process goes without asking.
- **The server takes one submission for each email and for each Message-ID** that was not canceled (migration 0020), and answers the second with the one there is. Undoing and sending again is another Message-ID.

With a server without the third, the first two are left. What they do not see is a message that is in neither folder for a moment, or that somebody moved out of Sent.

**What is left:** the database goes back to before Send was pressed. Then there is a draft, and nothing leaves by itself. If it had a copy in Drafts, the engine finds that it is not there any more and says "changed on another device" before sending. If it had none, whoever presses Send again sends it again, and nobody could know.

**From the sealed files to the database**, once, before the engine loads:

1. For each `<sign-in>/<draft>.draft`: read it and its `.quote`, write both rows in one transaction, without `account` and with the files named from `outgoing/`, read back that they are there. The row and a mark that it was taken in are one transaction, so nothing is compared. Then the settings, the same way.
2. Move the draft's folder of files to `outgoing/`, by renaming it. A row whose files are still in the old place finds them there: this step is done again on the next start. Only then erase the sealed files.
3. If a draft is in both places, the row wins: from the moment it exists, only the row is written.
4. A file that does not open stays where it is, and is counted. It is not a reason to stop the others.
5. When a sign-in's folder is empty, it goes, and its key.

So whatever the moment of a cut, a draft is read from exactly one place, and it is the newest. No request is made until all of it is done.

**Nothing leaves by two ways:** one engine and one line for each draft, in one process (§12.2). Actions never touch messages with an open draft of this phone: archiving a message that is being sent waits for it.

### 8.6 Answering and passing on

Reply, Reply all and Forward open from the phone, and the draft waits as any other (§8.5). What is written there goes to somebody, so **nothing is made from a part of a message as if it were all of it**:

- The phone's is used only when it is whole: every piece of its text, none cut by the server, and who it is from and to, `Reply-To`, `Message-ID`, `References` and its files, each one said, also to say that there is none. What is not there is not taken for "none": an answer could go to another address than the sender asked for.
- If it is not whole its server is asked, with the 4 MB of text that it was always asked for. Without an answer, the screen says that the phone does not have all of it, and no draft is made.
- The addresses the account writes from are kept with the rest of what its server said of it (`lastIdentities`). Without them nobody knows which one the message was written to, and it is said in the same way. They are not enough to send: that waits for the session (`reach`). The draft keeps the address it opened with: if the server does not have it any more when it leaves, it does not leave, and the person chooses another.
- **The files of a message that is passed on are not brought to the phone.** The draft names them by where the server has them, as with a connection, and while there is none the screen says so. If the server does not have them any more when it leaves, it does not leave, and the person is told.
- A message that the phone follows well is not asked for again with a connection either: it never changes.

A draft that is only on the server still needs it: it may have a date, or have changed.

## 9. Bodies

`body.data` is the answer of `Email/get` as it came: `bodyValues`, the parts, and the headers the reader needs. It has been through the server's sanitizer and through nothing of ours. On opening a message, from the network or from the disk, the way is one: `useMailDocument` runs `sanitize.ts`, writes the document, and `MailWebView` shows it without scripts nor network. The database is as little trusted as the network was, and **the result of our sanitizer is never stored**: a message kept in January is cleaned in March with March's rules.

The server's half has the opposite problem: what it let through in January stays on the phone. So when `htmlPolicy` changes, every body stored under another is deleted, and comes again when it is needed. Without a connection such a message shows its headers and says that it needs one.

- Pictures from outside are never stored. Without a connection there is the space, and it says why.
- Pictures inside the message are parts: `files/`, in the limit of attachments.
- `content` in `words` is the plain text, up to 32 KB for each message. Without a body, the preview.

## 10. A small phone, and a bad day

### 10.1 Two gigabytes

The Galaxy A01 (Android 12, 32 bits, 2 GB) is the floor. "Small" is `isLowRamDevice` or less than 3 GB. On it: pages of 200 instead of 500, **deltas applied in smaller batches** (with 100 changes at once the A01 stopped the JavaScript thread for up to 143 ms; S4 finds the size that stays under 100), caches of 2 MB, one account's database open at a time besides the ones on screen, and no bodies in advance while somebody is scrolling. On `onTrimMemory` the databases that are not on screen are closed. Each account that is open has two connections to `mail.db`, one that writes and one that reads, so that a list never waits for a delta (on the emulator, 26 to 44 ms for 95 of each 100 pages, with a delta being written).

### 10.2 The disk is full

Before filling: with less than 500 MB free it does not download bodies in advance; with less than 200 MB, only rounds. When SQLite says that it is full (`code` 13):

1. Attachments go, then bodies that were never opened, then `words`. Deleting needs room for the journal too, so `files/` is first: it needs none.
2. Next to `own.db` there is a file of 4 MB that is only there to be deleted at this moment.
3. The transaction is repeated once. If it is `mail.db` that has no room, the app goes on without storing, as today, and says so.
4. If it is `own.db`, the draft is marked as not stored, which exists today: the engine asks nothing of the server until it is.

### 10.3 The database is damaged

What the library says, checked by turning over 64 bytes, by limiting the pages, and with another key:

| `code` | Means |
|---|---|
| 13 | No room. The transaction left nothing, and the database goes on working |
| 11 | A page is not what was written. **Without encryption SQLite did not notice, and gave the data changed**: SQLCipher signs each page |
| 26 | The first page does not open: another key, or damaged |
| 5, 6 | Somebody else is writing: it waits 5 s, and it is a defect of ours if it happens |
| 10 | The disk itself. It is tried again |
| **Any other** (7, 8, 14, 15…), or an error without a code | **Nobody knows. Nothing is erased nor moved.** The database is closed, the app works without it as in §5.3, and it is tried again on the next start |

- **It is damage only with 11 or 26, seen twice**, the second time after closing and opening again.
- `mail.db`: closed, deleted, and filled again, with one notice that asks nothing. **At most twice in seven days.** The third time the phone stops keeping mail, says that its memory seems to be failing, and offers to try again: filling 150 MB over and over on a memory that is dying only makes it worse.
- `words` only: dropped and filled from the other tables.
- `own.db`: opened to read, and each row on its own copied to a new one. The damaged file is set aside (§6.5), and the screen says how many messages could not be read. The copies in Drafts on the server are the second net.
- **A wrong key and a damaged first page look the same.** So 26 is damage only if `keys` opened well, and it always does or does not: its tag says so.

`PRAGMA quick_check` runs after a start that found the app had been closed in the middle of a write three times in a row, not every time: it reads the whole file.

## 11. What is never written

SQL with its values, addresses, subjects, ids of messages or keys do not go to any log, nor to the error of a screen. Only codes, counts, sizes and times. The text of an error is one of those things: FTS5 repeats in it what was searched for. A lint rule forbids `console` and reading `error.message` in `src/store`.

## 12. For the epics that follow

### 12.1 M7, list and triage, and M10, search

```ts
page(view, before?, count): Promise<Page>      // rows, from the store; asks the server past the window
watch(view, listener): () => void              // after each transaction that touched it
conversation(account, thread): Promise<…>
act(action, targets): ActionId; undo(id)
search(account, query): Promise<{ rows, whole: boolean }>
status(account): { lastSync, filling?, pending, offline, trouble }
```

`MailState` keeps its shape; `MailStore` asks this instead of the network. Past the window ("Archive, a year ago") the list goes on with the server's pages, and says so without a connection. Search asks the server when there is one. Without it, `words` answers, with the operators of `@muu/core/mail/searchQuery` that it can (`from:`, `to:`, `subject:`, `is:`, `in:`, `label:`, `has:attachment`, `before:`, `after:`), and the screen says that it looked only in what is on the phone.

### 12.2 M11, notifications

- **A notice is shown without the databases.** It brings the sender and the subject, and its keys are its own (push §6.9). Neither the Kotlin service nor the iOS extension opens `mail.db`: they would need SQLCipher of their own and the keys, and on iOS a lock held on a shared file while the app is suspended makes the system close it (`0xdead10cc`).
- After showing it, Android may start one round without a screen, in the same process and through the same line of the account: only with a network, without battery saver, and not on a small phone. If it does not run, the round is made on opening. `muu:seq` tells when there was a gap.
- "Archive" and "Mark as read" from a notice are actions of §8, written to `own.db` by the app's process, which both systems wake for that.
- `session.revoked`: ask the server; `wipe: true` goes to §6, whose native half needs no JavaScript.
- **One renewal of tokens at a time for each session, and one line for each account.** Both live in the memory of one JavaScript engine. How a notice keeps it so (built in M11):
  - Every part of the app is in **one process**: no component names another.
  - React Native has **one engine for the process** (`ReactHost`). What Android runs without a screen (`Acting.kt`) asks for that one, and starts it if there is none; the screens that open meanwhile use it.
  - In the engine there is **one `PhoneMail`** (`src/mail/phoneMail.ts`), with the sessions, the store, the wishes and the drafts. It used to be made by the screens, and each time they were made there was another. Now they and the task of the notices ask for the same one, and it is open while any of them uses it.
  - What was done from a notice waits in a box of its own, sealed, until it is in `own.db`. Only one engine takes from it: the first that asks, until it leaves.
  - **Closed between `own.db` and the box, the act is taken again.** An action says again how the same message has to end up (§8.1). An answer has the name of its act for its draft and for its Message-ID, and is looked for before it is made, like any message found on its way out (§8.5).
  - An action on a message that this phone has not heard of has no proof but its id and its second (§8.3): it is looked for, and one of another time is not touched.

### 12.3 iOS

The folder and the native half of §5 and §6, in Swift. Two differences: the hardware key is an item of the Keychain ("after first unlock, this device only"), which **outlives the app**, so the start of a new installation erases what it finds, as today with the tokens: whoever deleted the app deleted its files, and there is no writing left that the key could open; and the databases stay in the app's own container, not in the group shared with the extension. The encryption is §3.3, condition 3.

*What building it changed.* The Swift half is `modules/muu-store/ios`, and `folder/` is the Kotlin one step by step, with the same tests on a disk that stops at each of them.

- The key is 32 random bytes, closed with a P-256 key made in the Secure Enclave (ECIES, AES-256-GCM) before they go to an item of the Keychain. A copy of the Keychain opens nothing without that phone. Both are "after first unlock, this device only", and ask for no finger. **It is still not the same as on Android**: to seal and open `keys` the Enclave gives the 32 bytes to the app, that has them in memory for that moment. A simulator has no Enclave, and there the closing key is a common one; a phone whose Enclave does not answer gets no key, and not a weaker one.
- A key that cannot be opened is "lost" only when it is sure: its closing key is not there, or it opens other things and not this. Then it is as in §6: the copy is brought again, `own.db` is set aside whole, and the person is told. While the Enclave opens nothing nobody knows, and nothing is moved nor erased.
- A new installation is told by a setting that iOS deletes with the app, **and** by the folder not being there. With only one of the two no key goes: a phone that nobody has unlocked yet does not read its settings.
- A file is on the disk after `F_FULLFSYNC`, and not after `fsync`. SQLite does the same for `own.db` (`fullfsync = ON`).
- "Metered" is what iOS calls expensive or constrained. Before the system says, it is metered.
- iOS stops an app a few seconds after it leaves the screen. The module asks for ten more, for what is halfway.
- `onTrimMemory` is sent when iOS warns of memory and when the app leaves the screen.
- SQLCipher is over CommonCrypto, by a patch of two lines to the podspec. The pod of OpenSSL is not in the app.

### 12.4 What other apps share, on iOS

On Android the app itself is asked, and copies what it was lent to its own folder. On iOS the share sheet runs **another program**, `MuuShare`, without the app, and what it takes has to go through a folder that both have: an App Group of their own, `group.<id>.share`, that is not the one of the notices (push §6.11).

**The share sheet can put things in and cannot read any.** That is what decides the rest:

- The app makes a P-256 key in the Secure Enclave, in its own part of the Keychain, and hangs the public half in the group. That half is all that the extension gets from the app: no Keychain group, no key of the mail, of the writing or of a session, and no name of any account. Neither is the code that uses those compiled in it (`tools/withExtensions.test.ts`).
- Each thing that is shared is sealed with a key that is made for it (AES-256-GCM, in blocks, each with its number and whether it is the last), and that key is closed with the public half (ECIES). Once closed, not even the extension opens it.
- In the group there are names that are random, sizes, and nothing in clear but the public half. Files have the protection of the rest: closed until the first unlock, in no backup.
- It is made under a name that the app does not look at, and renamed when all of it is on the disk. One that was left halfway goes after an hour.

The app takes it in each time that it is opened (`LetterboxKey.swift`, `Arrivals.swift`): it opens it into its own folder, where the files of a message that is being written live, and erases it from the group. From there on it is the same as on Android and as a link: one draft of each, that nobody sends but the person.

| Limit | As on Android |
|---|---|
| Waiting at once | 5, in the group and again in the app. One more is refused, and the sheet says so |
| For how long | A day |
| Files of each | 30, and 50 MB together. What does not fit is named in the message |
| Words | 200,000 of text, 10,000 of subject |
| An app that never gives what it offers | 5 minutes for each file, and the person can leave at any moment |

- **A file of ours is not taken.** Another app may say only where a file is, and then it is the extension that reads it: one inside our own folders, also through a link, is refused. A folder that looks like a file is too.
- **The last account that leaves, and an order to erase, take what waits** in the group too, and the key with it: a copy of the folder opens with nothing.
- **It does not open the app.** iOS gives a share extension no way to, and the ways around it are not for a published app. So the sheet says that it is in Muu and that the app has to be opened, and the message is there when somebody does.
- **Two things are different from Android:** while the app is open beside another one on an iPad, what is shared is taken in when the person goes back to it; and the app has to have been opened once since it was installed.

## 13. Threats

| # | Threat | Answer |
|---|---|---|
| T1 | Somebody copies the app's files | §5: sealed, and the key is in the chip |
| T2 | The phone is lost | §6: order to erase; 90 days; §5.4 says what is left |
| T3 | An erase that says it was done and was not | §6.2, step 7: it looks |
| T12 | A doubt that erases somebody's work | §6.5 |
| T4 | An erase cut in the middle | §6.3: finished before JavaScript exists |
| T5 | A build without SQLCipher writes in clear | §3.3: `cipher_version` or nothing; a test looks for a known subject in the bytes of the file |
| T6 | Hostile HTML stored before a fix | §9 |
| T7 | A hostile server, or a message made to break the parser | Values are always parameters, never SQL. Sizes and counts have limits. A row that does not parse is skipped and counted. No extension can be loaded (§3.3) |
| T8 | A server that says other ids | §7.2 and §8.3: `blobId` |
| T9 | Mail of one account shown or acted on in another | §4.1: there is no query that sees two accounts |
| T10 | Another app asks for our files | Only through `MailFiles`' provider, one file at a time, as today |
| T11 | An update of the library brings something else | Exact versions, two weeks of waiting except for security, provenance and hash checked, and the diff of its native code read. OpenSSL, which cannot be read in a binary, is built by us (§3.3) |

## 14. Slices

Sizes as in the plan: S is days, M one or two weeks, L two to four.

| | What | Size | Needs | Review |
|---|---|---|---|---|
| **A** | *Apart:* exact changes, epoch, no id given twice, `htmlPolicy` (`L2-exact-changes.md`), and one `receivedAt` for answering, sorting and filtering (SV-7) | — | — | Reinforced |
| **B** | *Apart:* one submission for each Message-ID, chosen when Send is pressed; "Delete" as a move to Trash (compose epic) | — | — | Reinforced |
| **S0** | The minimum version of Muu: which one, and how the app says it | S | A | |
| **G** | The benchmark on the A01. It decides D-1 | S | — | |
| **S1** | The library, with OpenSSL by checksum, extensions off and iOS decided; the interface, native keys and folders, erasing, setting aside. Nothing is stored yet, **and nothing is switched on**: the app makes no folder and no key, and does not wait for the module. The library stays out of the app until D-1 is confirmed on the A01, and not before 2027-01-07 | L | G | Reinforced |
| **O** | OpenSSL built by us (§3.3). **Nobody who is not a maintainer installs the app before it, pilots included** | M | S1 | Reinforced |
| **S2** | The stores are switched on, with the limit of §6.2. `own.db`: the outbox and settings move in; entering again | M | S1, B | Reinforced |
| **S3** | `mail.db`: schema, queries, `convo`, all inboxes. The list reads from it | M | S1 | |
| **S4** | Rounds, gap, epoch, walks, first time, windows, and the defence against other servers | L | S3, A, S0 | Reinforced |
| **S5** | Actions without a connection, undo | M | S2, S4 | Reinforced |
| **S6** | Bodies and attachments; the reader without a connection | M | S4, S0 | Reinforced |
| **S7** | Local search | S | S4; better after S6 | |
| **S8** | Full disk, damage, small phone; measured on the A01 and on a recent one | M | All | Reinforced |

- G, S0 (once A is there) and what of S1 does not depend on the library (keys, folders, erasing, setting aside) can go at the same time.
- S1 grew with setting aside. O does not hold up any other: it holds up the first build that is given to somebody.
- S2 goes before S3 although it does not need it, because it is the one that cannot be redone: unsent writing gets its rules before there is a copy to look after. It is not published without the messages of §6.5: a rule that sets aside, without a screen that says it, is a loss with another name.
- S4 can be written against a server in memory that has the contract, and one that has the defects of today. It is not finished until A and S0 are in a server.
- Between S3 and S4 the app is usable, and stores nothing new after the first page.
- "Delete" as a move to Trash is in B and not in S5, because it already closes a deletion for good. S5 rests on it.

## 15. Acceptance

Each one has a test with its name. "Phone" means on a device or an emulator; the rest run in Node, over the same SQL and a server in memory that can fail at any request. Those with + are new in v2.

**Exact (A, S4)**
1. Ten messages changed in one transaction are heard with pages of 1, 4 and 10. The transaction that ends last is heard. So is the change between the rows and the state. *(The three fail today.)*
2. A store restored, by dump and by copying the disk with `muuctl`'s order, has another epoch. The old state answers `cannotCalculateChanges`, and no old id names another message.
3. For any sequence of 500 changes, cuts, repeated answers and restarts, after a round without failures the phone has what the server has in every window. Property test, 1,000 seeds.
4. + The same against a server with SV-1 to SV-7, after a round and a weekly pass.
5. After a gap: nothing is left that the server does not have, bodies are not downloaded again, and the list was never empty.
6. + Three pages of messages in one second, in the first load and in a reconciliation, with one arriving and another leaving in the middle: none is missing, and none that the server has is erased. Mutation: erasing what the walk did not see makes it fail.
7. + Messages whose `Date` is years away from their arrival: `before`, `after` and the order go by the `receivedAt` answered, and the walk finds all of them. *(Fails today.)*

**Once, and to the right message (S2, S5)**
8. The app closed at each step of the move from files to rows: each draft is there once, with its last text and its files.
9. The tests of `writing.test.ts` pass unchanged over `own.db`, and `live.test.ts` against a real server, with a request lost at each step.
10. `own.db` answers `synchronous=2` on the phone, after opening it in every way there is. It proves the setting and not what the disk does: no test of ours cuts the power.
11. + `own.db` replaced by each of its earlier states, from Send on, with the message already sent: it does not leave twice. The same with a server that takes two submissions with one Message-ID, while the message is in Sent. Mutation: choosing the Message-ID on creating makes it fail.
12. The same action sent three times leaves the server as sent once. Mutation: with `destroy` in place of the move, a message disappears and the test fails.
13. + An action made ten seconds after opening, on the list that was on the disk, with the server in another epoch and its ids given out again: nothing is touched but the message the person saw. With a server that gives no id twice, and with one that does.
14. + A move that was waiting, when another epoch gave the id of its folder to another folder: it arrives at the one with that role or name, or is not sent and is said.
15. After another epoch, a message in `submitting` that is not in Sent does not go out by itself.
16. + Entering again with a message waiting and a file not uploaded: it leaves once, with its file.
17. + Entering again when the old session had an order to erase that was not heard: it is erased, and nothing is inherited. When the old session is not known any more: drafts, and nothing leaves by itself. When it does not answer: a new store, and the old one waits; answering later with each of the others erases the old copy, and the writing is erased, or added to the new store, whose mail is not touched.
18. + A folder whose address is not the one of the session: nothing of it is sent, and it is set aside.

**Erased, and not erased (S1, S2)** — phone
19. After each order of §6.1: no alias, no folder, nothing set aside, no tokens; and a known subject and address are not in any file of the app, WAL included.
    - + With the Keystore, or the disk of the stores, never answering: tokens, the key of the session, copied files and sealed drafts are gone in five seconds, nothing says `erased`, and the next start finishes.
    - + With the folder of what was set aside impossible to list when the order arrives: the order is not over until it was listed.
20. + The same subject and address are not in clear **with the app in use**: the whole data folder, WAL, caches and logcat, after receiving, searching, writing and making each error of §10.3 happen. What §5.4 says that is in clear is the only exception.
21. The process killed after each step of §6.2: on the next start, before any screen, nothing is left. Also when a notice starts it. Killing is not cutting the power: for that, the state that a cut would leave is put together by hand, with the key gone and the record as it was, with and without `.erase`.
22. A session that ended without the order keeps the files and opens none.
23. + An account that disappears from the session, suspended, disabled, and with an answer that lists none: its unsent writing is there when it comes back.
24. + The alias missing in one start and there in the next: the unsent writing is back, together with what was written in between.
25. + The records unreadable, and the records empty: no folder is erased, and the app says what happened.
26. + Set aside: the notice is seen, nothing of it is sent, copying, moving and erasing work, and it ends after thirty days shown and three days of use, not before.
    - *Who* (N-1): with no session, with one that ended, with one of another address or another server, and with one that was not answered yet, nothing is opened, listed nor counted: only signing in and erasing. Mutation: leaving out any of the five conditions.
    - *Orders* (N-2): an order erases at once what was set aside with another name: a store whose key was lost, and one without a record. It does not touch what is of another address, nor the store of another session that is open.
    - *The ceiling* (N-3): at ninety days without a session that can hear, on two starts of different days, it goes without having been seen. With a clock put forward a year and corrected, or contradicted by a server, it stays.
    - *Coming back* (N-4): a message on its way out, set aside for a day and a minute, is a draft. For less, it goes on.
27. + An error outside of the table on opening each database: nothing is erased. Nor the third time.
28. A Keystore that fails once moves nothing. After changing the PIN, adding a finger and taking the lock off, it opens.
29. A build without SQLCipher refuses to create a database, and so does one that is not made for threads. + `load_extension` is refused, asked on each opening. + A build with another OpenSSL file stops.
    - + Nothing outside the keeper's line opens a database: a test reads the sources and fails if something else imports `openDatabase` or the library.
30. Two accounts in a sign-in: when one leaves, the other's file is byte for byte the same.

**Fast (S3, S8)** — phone, with 100,000 messages, on the A01
31. From the tap to the list, without a network: under 2.5 s. From the open process: under 300 ms. *(A01, the store alone: 45 to 70 ms with its key.)*
32. A page of the list, p95 under 50 ms, also while a delta is applied. No pause of the JavaScript thread over 100 ms from the store. *(A01: 15 ms, and 13 with a delta. **Not met:** 143 ms of pause with deltas of 100. S4, smaller batches.)*
33. A search without a connection, p95 under 300 ms, with and without accents. *(A01: under 60 ms; the first one, 50.)*
34. Memory of the app with the store open: at most 60 MB more than without it. *(A01: 26.)*

**Bad days (S8)** — phone
35. A full disk while writing: the draft is stored thanks to the reserve; the mail gives room.
36. `mail.db` with 64 bytes turned over in any page: noticed, and filled again; the third time in a week, not. `own.db` the same: every row in other pages is rescued.
37. + Ninety days without the server: the copy is gone and what is unsent is there. With a session that ended and is answered about every day, the same, and an order that comes on day 100 is still heard and obeyed.
38. + O: a second build gives the files with the published checksums. Gradle and the build script each refuse another file with the other one turned off.
39. A body stored with another `htmlPolicy` is never shown. The sanitizer's corpus passes over bodies read from the store.

## 16. Decisions for the maintainers

**Decided on 2026-12-25:**

| # | Question | Decided |
|---|---|---|
| **D-1** | The library | op-sqlite, **confirmed on the A01 on 2026-12-30**, with extensions off and iOS decided before its first build (§3.3). OpenSSL, in D-10 |
| **D-2** | The server changes first | Yes, and the app asks for a minimum version |
| **D-3** | Unsent writing when an order to erase arrives | Erased. **Only with `wipe: true`** or when the person takes the account off |
| **D-4** | How much to download with mobile data | 5,000 headers and the bodies of 7 days; the rest with Wi-Fi or by asking |
| **D-5** | Ask in the background without push | No |
| **D-6** | Seal the files that are being attached | Not now, and §5.4 says it |
| **D-7** | Compress the answers of the API | Yes, reviewed apart: compressing, in the same answer, what a stranger wrote and what is private tells something to whoever sees the sizes |
| **D-8** | StrongBox for the key of the store | No: the TEE. It is needed on every start, and when it fails nothing can be sent. Against a copy of the files both are worth the same |
| **D-9** | The downloaded copy, 90 days after the last answer to a valid session | Erased. Unsent writing keeps its own rule (§6.1, §6.5). The app contract, rule 1, says it |
| **D-10** | Who builds OpenSSL | We do, before anybody who is not a maintainer installs the app, pilots included. By checksum until then (slice O) |

## 17. What was not verified

- **The app itself on a real phone.** §3.2 has the library on the A01, and not the app around it. The emulator has had all of it (§19, S8).
- **iOS on a real iPhone.** It was compiled and tried in a simulator (§12.3), where files are not closed when the phone is locked.
- That a database written by one library opens with the other. It is the same format, and it was not tried.
- The real size and compression of headers. 569 bytes each, 140 with gzip, is from the invented ones.
- How often the Keystore fails and comes back on cheap phones. §5.3 does not depend on the number any more.
- That what `expo-secure-store` writes is on the disk when it says so. §6.2 does not depend on it.
- Building OpenSSL, its cost and its size; the patch of the extensions; SQLCipher over CommonCrypto with op-sqlite. None of the three was tried.
- What SV-7 costs in a store with hundreds of thousands of messages: a new index, and the queries that were measured with the old one.
- The contracts of A and B, in a server that has both.
- What the system does with a process started by a notice on a phone with 2 GB (§12.2). On an emulator it is given the time; a real phone has to say.
- The behaviour of the tools of each maker that copy app folders (§5.3).

## 18. Sources, read on 2026-12-24 and 25

- Packages, from the registry and their tarballs: [expo-sqlite 58.0.20](https://www.npmjs.com/package/expo-sqlite/v/58.0.20), [op-sqlite 19.1.0](https://www.npmjs.com/package/@op-engineering/op-sqlite/v/19.1.0). The versions of SQLite, SQLCipher and OpenSSL are from their own `sqlite3.c` and `build.gradle`, and from the running benchmark.
- [expo-sqlite for SDK 58](https://docs.expo.dev/versions/v58.0.0/sdk/sqlite/): SQLCipher, a key ignored in silence, exclusive transactions. [Expo issue 51975](https://github.com/expo/expo/issues/51975). [op-sqlite 19.1.0](https://github.com/OP-Engineering/op-sqlite/releases/tag/19.1.0).
- [OpenSSL downloads](https://openssl-library.org/source/) and [release strategy](https://openssl-library.org/policies/releasestrat/): 3.5 is LTS until 2030-04-08; 3.3 and 3.6 are out of support.
- [SQLCipher releases](https://github.com/sqlcipher/sqlcipher/releases), [API](https://www.zetetic.net/sqlcipher/sqlcipher-api/), [licence](https://www.zetetic.net/sqlcipher/license/).
- SQLite: [`synchronous`](https://www.sqlite.org/pragma.html#pragma_synchronous), [WAL](https://www.sqlite.org/wal.html) (the WAL-reset bug, fixed in 3.51.3, needs two connections as here; both libraries are newer), [FTS5](https://www.sqlite.org/fts5.html).
- Android: [Keystore](https://developer.android.com/privacy-and-security/keystore), [backups](https://developer.android.com/identity/data/autobackup), [WorkManager](https://developer.android.com/develop/background-work/background-tasks/persistent/getting-started/define-work).
- Apple: [`0xdead10cc`](https://developer.apple.com/forums/thread/126438). It is from the forum; the page about the Keychain's classes could not be read, and what §12.3 says of them is to be checked with the first build.
- [RFC 8620](https://www.rfc-editor.org/rfc/rfc8620) §5.2, §5.3; [RFC 8621](https://www.rfc-editor.org/rfc/rfc8621) §4.
- [`expo-secure-store` 58.0.4](https://github.com/expo/expo/tree/main/packages/expo-secure-store), `SecureStoreModule.kt`: what it does when its key is not there. [SQLite's journal](https://www.sqlite.org/fileformat2.html#walformat): each checksum depends on the frames before it.
- [`ndkports`](https://github.com/ronickg/ndkports) and [its OpenSSL in Maven Central](https://central.sonatype.com/artifact/io.github.ronickg/openssl). [`OpenSSL-Universal`](https://trunk.cocoapods.org/api/v1/pods/OpenSSL-Universal) in CocoaPods, and [its tags](https://github.com/krzyzanowskim/OpenSSL/releases).

## 19. What changed from v1 to v2

| | v1 | v2 |
|---|---|---|
| Erasing by deduction | A missing key, a missing record or an account not listed erased unsent writing | Only an order erases it; the rest is set aside (§4.1, §5.3, §6.1, §6.5) |
| Entering again | Said that drafts needed nothing. They name the old sign-in, and their files stayed behind | Rows without `account`, files in the store, the old session asked first, the address compared (§4.4, §6.4, §8.5) |
| Actions on opening | By id, without looking, if they were less than a minute old | None before comparing the epoch; without epoch in the ids, always asking (§7.2, §8.3) |
| Sending | Rested on `synchronous=FULL` | On the Message-ID, chosen when Send is pressed (§8.5) |
| Walking a window | "By date" | What to do with one second, and nothing erased for not having been seen (§7.4, §7.6) |
| Erasing halfway, unknown errors | The record could be older than the deleted key; five codes | `.erase`, on the disk first (§6.2). Unknown erases nothing; a limit to filling again (§10.3) |
| The server's contract | A counter for each account, which cut transactions too | Properties, built apart; ids with the epoch (§7.1) |
| Found while writing v2 | — | The server sorts by another date than the one it answers (SV-7); `expo-secure-store` erases what it cannot read (§6.3) |
| What was set aside | — | Who may see it, an order reaches it by server and address, ninety days at most, back as a draft after one (§6.2, §6.5) |
| Library | Chosen | With three conditions (§3.3) |
| Acceptance | 23 | 39, and one that promised more than it could prove was corrected (10) |

### What making it fast changed

Every number is of an emulator (Android 15, x86_64, four cores), with 100,000 invented messages and the same release build but for the change. **On the A01 they have to be measured again** (`mobile/tools/speed-check`).

| | |
|---|---|
| **Searching without a connection** | It took 1.1 to 1.3 s with 43,000 texts, and takes 0.3 to 0.5 s. The words were found in some milliseconds; what took long was `textSince`, that goes through every message with a text until one has none, each time and before looking. Now it goes at the same time, what it said is good until something is written, and it is looked for when there is nothing else to do |
| A search when nobody answered a moment ago | Is for the phone from the beginning, and does not wait to hear it again. "Try on the server" and a network that comes back ask |
| The words that were found | Are marked before the list is drawn, for up to 150 ms, and not in a second drawing of all of it |
| **The texts** | 55 in a second, and now some 430. Between one and the next the thread of the screen gave way with a timer, that waits for the next frame: now only after 8 ms of work. Ten in each request and not five, within the same bytes. What there is is counted again only when it may be too much, and what is missing is looked for from the last one on, and not from the top |
| **The list** | 1,030 headers in a second, and now 1,440, with a server that took 95 ms for each page |
| Opening a database | Its settings are sent together. They are still seen one by one, and nothing else is asked until all of them are right. What says that it is encrypted goes before, alone |
| The first list | Is asked for before the first screen is drawn. What was drawn from the phone is not drawn again when the server says the same |

**A file of 100 MB takes 200 MB, and both halves are needed.** One is sealed and stays (§5.5). The other is in clear, because an app that opens it reads a file and not our keys; it goes after an hour, or when the process starts if it was not lent to anybody. Giving it from the sealed one, block by block, would save it, and is another design: every app that reads it would wait for this one to be alive.

### What building S8 changed

It is switched on, and has its bad days. The rules are in `mobile/src/store/keeper.ts`, what the rounds do in `sync.ts`, and `mobile/src/state/badDays.test.ts` has them all.

| | |
|---|---|
| **A phone whose stores cannot be used** | Is the app of before, while there is a connection: the list, the reader and the search ask the server, news from it is read there, and what somebody does and cannot be stored is asked for at once, once, after looking where those messages are. It can be taken back. Without a connection nothing is done, and it is said. What waits of the same message and cannot leave holds it up: it would come afterwards, and win |
| A Keystore that never answers | Is waited for 5 s, by whoever asks first. Nobody else waits until it answers, whatever they ask for. When it does, what waits goes out by itself |
| **Full** | Every transaction is repeated once after making room. Room is `files/` of every account, that needs none to go. For `own.db`, also its reserve: `reserve`, 4 MB, made when the database opens if there are 64 MB left. For the copy, bodies that nobody opened, 50 at a time and with 5 s in between, with their words: their pages stay in the file, because what goes back to the phone is of any other app. If there is still none, the copy stays as it is, the list asks the server and a banner says it; it is tried again after a minute, and each time later, up to an hour |
| With less than 200 MB | No page of a walk is asked for, and no body. What the phone has is still looked at again after another epoch: until then what waits could not leave |
| **Damaged** | Whoever reads or writes finds it, and goes on with the server. The keeper closes the database, opens it again and runs `PRAGMA quick_check` over the whole of it: only that decides. Any other error, or none, erases nothing |
| `mail.db` | Its times are in the record of the sign-in (`damaged`), that is encrypted. The third in seven days is not filled again until somebody taps the banner, or the seven days are over |
| `own.db` | Is set aside whole (§6.5), with its keys, and the account begins another. Each row that can be read comes back by itself as soon as the session of its person answers; a message that was leaving goes on, if it is the same day. What cannot be read stays there for its days, and is said. **Not how many**: when the names cannot be read, nobody knows |
| What was done to the mail and waits | Goes on. What is known in memory is written again in the new one. If nobody had read it yet, each action is read by itself from the damaged one, with its proof and whether it was asked for, before anybody has the new one, and once (`rescue.ts`). The marks that say which ones were taken go on from each database to the next. What was done before keeps its place before what came after, and never takes the number of another. While nobody can say which damaged ones there are, or one does not open for a moment, the new one does not open either: the app goes on with its server, and it is tried again by itself, five times in five minutes at least. Then it is told as lost. What cannot be read is said above the list, and that nobody knows how much it was; the same when the file does not open at all |
| Several damaged ones | The newest is looked at first, and what was sent or thrown away since does not come back from an older one. Three of an account wait at the most. In one more the oldest goes, if all that can be read of it is in the one in use; and that something was lost is said until somebody sees it |
| The copy, when `own.db` is damaged | Goes with it, because an account is set aside whole. Without a connection there is no mail until there is one. **Owed** (below) |
| **A database that takes long to close** | Is not given to anybody from the moment it is asked to. Whoever wants it waits 2 s, once; until it ends nothing is opened over its files nor deleted, because SQLite writes there when it closes. If it never does, the app asks the server until the next start |
| `words` alone | Is not looked at apart: the whole copy is filled again |
| **Memory** | On `onTrimMemory`, of any phone, the copy of every account that is not on the screen closes. It opens again with its news, or when somebody looks |
| `small` | Less than 3 GB, or what Android calls a phone with little memory. Not being able to ask counts as small, and as data that costs money |
| A network that comes back | Ends the pause of the rounds at once |
| **In clear, out of the stores** | React Native keeps an HTTP cache in `cache/http-cache`. A Muu forbids it in each answer; now the app asks for it too (`no-store`), because another server left there the session with the person's address |

**Seen on an emulator** (Android 15, a release build, real SQLCipher and Keystore, `tools/kept-check`): opening without a network and reading; archiving, starring and deleting without one, with its notice and Undo; the process killed with that pending, and each thing done once when the network was back; searching, and a file opened before, without one; the disk without a free byte, where the reserve and the files went and what was done stayed; `mail.db` with 64 bytes changed in each page, three times; `own.db` with one page changed, whose drafts came back; what is not looked at closed by `send-trim-memory`; an account taken off, and one wiped by its server, with nothing left; and none of the words of the mail in any file of the app nor in its log.

**Owed:**

1. **To set aside only `own.db` and `outgoing/`,** and not the account whole, so that a damaged file of some kilobytes does not take the copy of the mail with it. The account needs new keys for `own.db` alone, and it is native work (`StoreFolders.kt`).
2. **A limit to the size of an answer,** in the native half of the network. A very large one ends the process on a phone with 2 GB, and the next start asks for it again.

**Not done here:** that limit, the second one above. The numbers of what it brings have limits (S4), and its bytes do not: counting them in JavaScript would make every answer cross the bridge in pieces, and nobody measured that on the A01. It belongs in the native half of the network. Nor "one account's database open at a time besides the ones on screen" (§10.1), only when Android asks; nor `quick_check` after three starts that were cut (§10.3): SQLCipher signs each page, so what is damaged is found when it is read.

**To be measured on the A01:** criteria 31 to 34 with the app around the store, a file of 100 MB (S6), and how long `quick_check` takes with 150 MB.

### What building S7 changed

What a search finds here is in `mobile/src/store/question.ts` and `MailRows.search`, what can be found in `mobile/src/store/words.ts`, and where the list meets it in `mobile/src/state/storedPages.ts`. How it looks to the person is in [L2-mobile-search.md](L2-mobile-search.md) §4.

| | |
|---|---|
| **One grammar** | The question is the filter that the server would get (`planSearch`), and not what was typed. What the server refuses, the phone refuses with the same words |
| What it does not have | `cc:` and `bcc:`, because the list does not bring them. Such a search is not made, and says why |
| **Spam** | Has nothing in `words`. Going there takes a message out of the index, and coming back puts it in again. So does a folder that becomes Spam, stops being it, arrives after its mail or goes away: its messages are noted with it (`meta`, `wordsBehind/…`) and followed 200 at a time, and meanwhile none in Spam is found. So its words are not searched for, and that is said; `in:spam is:unread` is answered, from the rows |
| The text | Every text part of a message, with its markup taken out, and first the one that the reader shows. (The server leaves the HTML out when there is a plain part next to it.) Up to 32 KB of it in `body.text`, next to `data`: with it the words of a message are made in SQL, in the same transaction as the message, whichever of the two came first. When a text goes, the message is found by its preview again |
| **Taking words out of the file** | `contentless_delete` only marks a row: the words stay in the file until FTS5 happens to rewrite that part, and FTS5's `secure-delete` does nothing in such a table. So `meta.wordsLeft` says that something is to go, and the index is rewritten 64 pages at a time ('merge'), when nothing is being downloaded, with six hours between two times **at least**. What was erased for good waits one hour, and not six (S8): who empties Trash one by one does not write the index each time. **The most is 24 hours of clock from when the open app first sees it**: then it goes on in turns with whatever else there is to do. It needs neither data nor a server. With the app closed nothing is done: what is late goes when it is opened. Never while a list moves. Until then the words are there, encrypted, and nothing finds them; with the key, the text could be put together again from them. `secure_delete` is on, so that a freed page is written over |
| The other way | A table with its text and FTS5's `secure-delete` erases at once. Measured on the development server with 100,000 messages: 2.5 times as large, and 50 ms for each message whose text arrives, against 1. Taking everything out here is 4 s of work in 230 steps |
| A walk for each branch | An OR is several walks down the dates, put together. Each goes by its words, or by the shortest list there is: its label, what is unread, what has a file, its folder |
| One letter | Is a word, and not the beginning of one: half of all the messages have it. Not so in Chinese or Japanese |
| What waits to be sent (S5) | Is on the results: a conversation that was read here is not in `is:unread`. On the server's results too, where nothing comes in that has only the beginning of a word |

| **A network that hangs** | A search waits 5 s for its server (`SEARCH_PATIENCE_MS`), and then the phone answers, if it can answer that. A page is two or three requests one after another, which a bad mobile network does in some 2 s. No other list waits less than before |
| The budget of texts (§7.7) | Counts each text two and a half times: as it is, and in the index |
| When the phone fails | It is said to be so. It is not a lack of connection |

**Accepted:** what comes after the first 32 KB of a message is not searched, and the screen does not say it; text that the design of a message hides is found, as on the server; a message taken out of Spam here is not found by its words until its server has it; a search with a size (`larger:`) goes through all that has the word.

**Measured on the development server,** 100,000 messages and 10,000 texts: a page of results in 10 to 60 ms, 180 the worst (two letters, with 100 messages waiting to be sent), and 270 for a size that no message has. **On the A01 it has to be measured again** (criterion 33): the 60 ms of §3.2 were of the words alone, without folders, conversations nor what waits.

**Not done here:** the names of files; letting go of texts when the disk fills (S8).

### What building S5 changed

What is done to the mail waits in `mobile/src/store/wishes.ts`, one line for each account, and `KeptSource` (`mobile/src/state/keptMail.ts`) is where the list meets it.

| | |
|---|---|
| **The copy is not written** | §8.2 painted the rows in `mail.db` and kept what the server had said in `base`. Now `mail.db` has only what the server says, and every page is read with what waits painted on it (`MailRows.pageOver`): each conversation in its place, also when it left the folder, came into it, or an older message stands for it. There are not two databases to put in agreement after a cut, the rounds go on being the only ones that write there (S4), and nothing has to be put back. `base` stays in the schema, empty |
| Pages that come from the server | Are painted too, and get what was put in that list here and the server does not have there. They always begin above the last row that there was, as at the seam of S4: the page before may have been of the phone, and counted what the phone has |
| How long it is painted | Until its server answered **and a round that began afterwards ended**. Before that the copy may be from before it. Forgetting it with the answer shows again, for a moment, what was put away. While the phone looks at everything again (§7.4, §7.5) no round counts: it brings only what changed since the look began |
| `settled` is for the disk | What was done is done for the person when it is in `own.db`. How it ended is told apart |
| **Which message** | An action has, of each message, its id, its bytes, its date and its folders; and of each folder, its role or its name. With the epoch that its ids are of, they are used as they are. With another, nothing leaves until the copy looked at everything again; then each one is looked for by its id, that has to have the same bytes and date, and if it is not there, by its bytes **in the folder where it was**. The same bytes in another folder are another message. What is not found is let go, and said |
| An epoch that nobody had heard of | The session is asked for its epoch before the first action that leaves each time that the app comes to the screen: what the rounds heard may be of hours ago. And "not found" is not believed until it was asked again |
| Folders | The one with the same id and another name, in another epoch, is not trusted: the one with that role or name is, or none. In the same epoch a folder that was renamed is still the folder |
| Snooze | The server takes a message from wherever it is. So where they are is asked for first, as every other move does (`carryOut`). One whose hour came before there was a connection is not asked for: the message is where it was |
| Undoing a first snooze | Its folder may not be known yet. The action says "the folder of what is snoozed", and gets its id when it is sent |
| What is never stored | Deleting for good, and waking. They wait for everything that was done before, and are refused if that cannot leave. For the same message, what waits for the person's yes was done before too. Before erasing, it asks where those messages are: one that another device took out of Trash is not touched |
| Another sign-in | What the one before left is not painted nor sent. The person is asked, once for all of it, and if they say yes it is of the new sign-in. The same after thirty days. It leaves in its place, before what was done after it, and what was said again of the same message since then is taken out of it: an old yes never wins over something newer. An order to erase takes it with `own.db`, and what was set aside with a store is never sent |
| A server that says that it cannot | `serverFail`, `rateLimit` and `stateMismatch` are asked for again up to eight times, each time later. A network that is not there does not count. **Only the messages that it could not do are asked for again**: the others were done, and somebody may have moved them back since. After that a message is said to be refused, and a request that nobody understands is said to be unknown |
| One request | Has the actions that follow each other and want the same, up to 500 messages |
| **What did not go well** | Stays on the disk, and above the list, until the person says that they saw it. Each thing apart: refused, a folder that is not there, nobody knows, or lost, that is let go because the message was not found again. Only the same thing of the same day is counted together. The bar at the bottom says it too, and goes by itself |
| A server that does not keep the contract any more | What waits is not sent nor painted, and the list says that it waits. It leaves when the server does again |
| Taking an account off | Says first how many messages have something that would be lost |
| Behind | What was done with the app on the screen leaves although it is not on it any more. Nothing begins there |
| `own.db` | Is made with the first thing that is done, reading a message included, and not only with the first letter. So a store that loses its record is set aside, instead of deleted, more often. With no draft in it, it goes as soon as the session of its person sees it |
| **Opening without a network** | `MailStore` puts the accounts that are known over their copy before asking any server. The last that was heard of an account (labels, preferences, what is muted) is in `meta` of the copy. Nothing can be written from it until its session opens: the addresses to send from are not kept |

**Accepted:**

- An action whose answer was lost is asked for again. If another device had put the message back in between, it moves twice: the last to arrive stays, as the table of §8.1 says.
- Between asking where a message is and snoozing it, or erasing it, there is an instant in which another device can move it. Only the server could close it: a snooze that says from where.
- What is older than what the phone keeps (§7.7) is not found by its bytes: if its server gives everything another id before the action leaves, it is let go, and said. And taking back what left the copy meanwhile shows it when the server has it.
- The same for a mark on a row that was read before its message moved: it is looked for where the person saw it.
- Of a message that was only in a page of the server, and never on the phone, nobody knows the bytes. If its server gives everything another id before the action leaves, it is let go, and said.
- The same with the Undo of this phone in the place of the other device: a request that arrives after its own Undo does it again. Only a name for each request, that the server remembers, could close it.
- A snooze taken back when the server has no folder for them is nothing to take back, and is not said. When this phone does not know what that folder is called, it is said that nobody knows.
- What another device moved or deleted, and a snooze whose hour came, end without saying it.
- One process sends the actions of an account. Notifications (M11) will need a lock if theirs is another one.
- After a backup is restored, what had been answered before it is not done again. The screen shows what the server has.
- The counters of the menu are those that the server said last. What waits is not counted in them.
- While the phone looks at everything again and its server is another one, a page that comes from the server is painted by the ids that are known so far.

**Not done here:** an action on a message whose draft is open on this phone does not wait for it (end of §8.5); drafts after another epoch (§7.5).

**Switched on** in `MailProvider`, and nowhere else (S8): `SignIns.keepMail` makes the one `KeptMails` with the keeper of the sign-ins, `sealed`, `isMetered` and `small`; `MailStore` takes it; `onHeard` goes to `MailStore.reread`, `onReport` to `MailStore.report`, `onWaiting` to `MailStore.waitingChanged` and `onTrouble` to `MailStore.copyChanged`; and it is told when the app comes to the screen and leaves it (`setFront`), when the network changes (`networkChanged`) and when Android asks for memory (`letGo`). `kept-app.test.tsx` breaks if one of them is missing.

### What building S6 changed

What is kept is in `mobile/src/store/contents.ts`, when it comes in `bodies.ts`, the files in `files.ts` and `folder/SealedFiles.kt`, and where the reader has it from in `mobile/src/state/reading.ts`.

| | |
|---|---|
| **Who writes in `mail.db`** | The rounds, and now the text of messages too. It is safe because a body is of its bytes, that never change: written late, it brings back nothing. What could, is in the SQL: nothing goes in for a message that is not here or is Spam, nor under another policy than the last one heard |
| `htmlPolicy` | Next to each body, and compared in the query that gives it. The new one is written before anything else is asked, and that is enough: the old bodies leave later, a few at a time |
| **When it is heard** | With the session, that a server changes when its policy does. Whoever opens a message as the app starts, or comes back, waits up to 3 s for it, once. Who has one open is told, and it is read again. Without an answer, what is shown is of the last policy the phone was told. Then the app's own sanitizer and the WebView are what there is |
| A server that says no policy | Has one that never changes. The day it says one, everything kept before goes |
| In which order it downloads | The list of the last 90 days, the text of the last 30, and then what is old of the Inbox |
| No room | What was received or opened last stays. With the 150 MB full, only what is newer than the least wanted is asked for. Without that rule, one would leave for the other for ever |
| Not in advance | Without knowing how much room there is; while a list moves, on any phone; in battery saver. A message that makes the server fail is asked for alone, and then not again until the app starts. Three failures in a row are an hour without asking, and the rounds go on |
| Larger than 1.5 MB | Is not kept, and it is remembered that it is so. Only the server has it |
| The names of files in the list | Come from the body. A row that has none, as with mobile data after seven days, shows the clip and no name |
| A conversation from the phone | Only when nothing is left to hear, or nobody answers. While a round is due, the server is asked as before |
| Reading without its text | Does not mark the message as read |
| Files | Kept when somebody opens them, and with them the pictures inside a message, as it is read. Whether one came whole is for its HTTP answer to say (`Content-Length`, or an end without an error). The size in the message can be of another version of the server: one that differs opens, and is not kept, and one that goes a tenth and 1 MB past it is cut. At most 125 MB each, with 500 MB left on the phone. They go when their message does |
| **Pictures inside a message are in clear while it is read** (§5.4) | The WebView takes them from the folder of `MailFiles`, as before this epic. They go when the conversation is left, and when the process starts. Drawing them from the sealed file is native work, and has no slice yet |
| `size` | Is that of the whole message, with its files, and the only thing known before asking. So few of the large ones go in each request |

| A session that ended | Nothing of the phone is given from the moment the server says no, also when the network fails afterwards, and the open conversation leaves the screen |
| What left, or went to Spam | Is not given either, although it is still on the disk until things are put in order |

`KeptMails` (`mobile/src/state/keptMail.ts`) has all of it for each account, and `MailStore.reading` is where the reader gets it. **For who switches it on**, by handing one to `MailStore`:

- `sealed` is the native module, and `sealed.random` gives the names of the files: from the phone's cryptographic generator (`device/random.ts`), in letters, digits, `-` and `_`.
- `openBlock` brings 64 KB as text, and derives the key of the file for each block. To be measured on the A01 with a file of 100 MB before switching on.
- With several accounts the limits are of each one: 650 MB, or 550 on a small phone. The 500 MB that are left free are of all.

**Not done here:** "Keep on this phone" for a file that nobody opened; answering without a connection with what is kept, that quotes by asking the server; letting go of things when the disk fills (S8).

### What building S4 changed

The rounds are `mobile/src/store/sync.ts`. `docs/specs/L2-exact-changes.md` is what they ask of the server.

| | |
|---|---|
| **S0: which server is enough** | One whose session has the capability `…/ns/sync` with an epoch. It came in the same release as exact changes, one `receivedAt` and ids that are never given twice, so no version number is compared. A Muu without it is said to be old (`status.oldServer`, `phone.sync.oldServer`); any other server is only treated with care |
| **Who writes in `mail.db`** | Only the rounds. S3 wrote what a page of the list brought: one asked for before a round and written after it brings back what the round took away, and nobody tells again. The list only reads, and past what is kept it shows the server's pages without keeping them |
| One thing at a time | What was asked is written before anything else is asked, for each account. It is what makes a page of a walk and a round safe with each other. Two requests at a time is for all the accounts together |
| The state after a round | Is `newState`, and not the state S from before asking: the contract makes it exact. S is for a gap, for the first time, and for a server without the contract |
| Pages of a walk | 200, and not 500: it is what a query of this server gives at most. It says so (`limit`), and "fewer than were asked for" is measured against that. The first one is of 50 |
| The oldest second of a page | Is not asked for apart: the next page begins one second later than that, so it has it again, whole. Only a page that is all of one second goes on by position, with the overlap that was only for other servers |
| A conversation | Its members are asked for in the same request (`Thread/get`), for everything that is heard. New mail is one request, unless its conversation has something old that the phone does not have |
| Transactions | An answer is written in parts of 50 messages, 25 on a small phone, and never cuts a conversation in two. The state goes with the last part: after a cut, the old state tells of all of it again. The size is by the measure of 143 ms with 100, and **has to be measured on the A01** |
| Flags and folders | Do not write the words again: it was most of the work of a change |
| What is said to be here | `covered(walk)`: from which second a folder is complete. A message is let in down to there, also when it is older than the window by then, and `trim` raises it before anything leaves. With a clock that was wrong, the walk goes on from it |
| Headers after a refill | Are taken from the row with the same bytes. Nothing is downloaded but the ids |
| How many times it looks at everything | Three in a day, with 10 minutes and an hour between them, and then once a day. Without it, a server that always answers `cannotCalculateChanges` would make the phone download its list for ever. Meanwhile the list asks the server |
| The count of a folder | Of each one that is said to be all here, and not only of the Inbox: compared after a round without news, twice in a row. If looking at everything did not make them equal, not again for a week. A folder with nothing older than the window goes on being all here, and counted |
| A server with the contract | Is looked at whole once a month, with data that costs nothing. It is the only net against a defect of the contract that no count sees |
| An answer and its session | It counts only if its `sessionState` is the one of the session read after it. With two stores behind one name, the epoch of the session said nothing of who had given the answer |
| A round | Has a ceiling: 250 pages, or five in a row that say that there is more and bring nothing. What was heard stays, and the rest goes on after a pause |
| More than anybody can walk | A second with more than 100,000 messages ends the walk of its folder there, and the list goes on with the server under it. The same for any folder at 100,000, and for a walk of 2,000 pages |
| The seam of the list | The page of the server has to begin at the last row of the phone, or above it. If it does not, it is asked for from higher up: another device may have archived hundreds |
| Metered data | The look at what no walk saw counts too, and looking at everything again does not begin the count again |
| A server without the contract | Only a folder that was walked to its end is said to be complete, because its order may be by another date (SV-7). In practice, the Inbox; the others ask it for their list while there is a network |
| What a server says and makes no sense | An answer of another account, an id that nobody says anything of, more changes from the same place: nothing of it is written, and it is asked less each time |

**Not done here:** bodies (S6); actions after another epoch, which are the person's (S5), and drafts after one; the limits by free disk (S8); the setting "Days of mail to sync", that has its number in one place; and the limits by size of an answer (S8). An Inbox of more than 100,000 stops there, and what arrives afterwards is added to it.

**Switching it on.** `KeptMails` (`mobile/src/state/keptMail.ts`) is the only place that makes the rounds of an account and that closes them: one for each account, and until the keeper says that something leaves, before it closes or erases anything. "What building S5 changed" says who hands it to `MailStore`. Nothing is kept of a server without the contract: an action goes with ids that may be of days ago, and nobody could check them (§7.1).

### What building S2 changed

| | |
|---|---|
| Entering again, when the store does not close | It is treated as an old session that did not answer: a new store begins, and what was written comes back from aside |
| The old session, while it waits | Its record, its tokens and its key stay apart from the accounts (`former`), and it is asked again on each start and each hour. Until it answers, what it wrote is not listed: the screen says that it waits for its server, and offers to erase it |
| An order for the new session | Reaches the old one that waits too: its writing, its key and its tokens |
| Taking the account off the phone | The record says `ended`, with an order, before anything goes, and leaves the list last. So the next start finishes also when the order could not be written because the stores did not answer |
| "It is the same session" (§6.5) | It is known by the name of the store. After a key that was lost the store has another name, so what comes back then comes as a draft, whatever time went by |
| A draft that is brought in | Leaves a mark in `meta`, with the state it had where it was. Without it, a sealed file that could not be erased would be brought in again after its message had been sent. Another state of the same draft stays next to it, with nothing of the server: the copy in Drafts is of the first |
| An account that the session does not list | Closes the first time. It is set aside the second |
| Files to attach | `modules/muu-write` reaches `outgoing/` of an account and nothing else there, and never makes the folder of an account: a file that is still being copied when an order comes brings nothing back |
| It is said | A message that was on its way and came back as a draft shows above the list until somebody opens it: it did not go out, and the person thinks that it did |
| One that was sent | Can still have a row, while its earlier copies are taken away. It is never offered as something to write |
| Orders that cannot be read (§6.3) | While the module of the stores does not say what orders there are, no store opens in that start: one could be of an order. What is written meanwhile is marked as not stored |
| A clock set back by hand | Opens again what the ninety days had closed, as §6.3 admits: the phone's owner can move it, and an answer of the server puts it right only when it is ahead |
| A draft that comes back as such | Keeps the Message-ID it was leaving under as its copy in Drafts. If it had been sent, the engine finds it out before sending it again, and says it |
| Folders of sealed files without a sign-in | Were erased on starting. Now they stay: a record that is missing is not an order (ST-12). They end at ninety days, seen on two different days, by a clock that the servers correct: no order can reach them |
| "As drafts" is done once (§6.4) | When the account opens. What was sealed and moves in later comes as a draft too, if the sign-in had another store before: the file can be an old state of a letter that went on there, and was called back |
| Screenshots and the list of recent apps | Show what is on the screen, as any app that does not ask Android to hide it (`FLAG_SECURE`). Not asked for now: people share what they read |
| A sealed draft of an account that is not listed | Has no database to move to. It is told with what was set aside, to who has the session, and nothing ends it |
| A database for each account | Is made with its first letter. Whoever only reads has no `own.db`, and a store without one is deleted, and not set aside, when its record is lost. Once there was a letter the file stays, also empty: then a lost record is told although nothing is left to see |
| The vault hangs too | It is the Keystore. Saying it in the record has the limit of §6.2, and an order stays written until the record says that it was carried out |
| No request before everything was moved (§8.5) | It is so for each account, and not for all of them together: a draft can only be read from the database of its own |
| Seven days before the end (§6.5) | The notice does not come back because it does not leave: it is on the first screen until there is nothing set aside |

### What building S3 changed

| | |
|---|---|
| The star | Is a bit of `flags` and a row of `label` too: "Starred" is a view, and is walked like a label |
| `convo.unread`, `convo.starred` | Are of the whole conversation, like `count`, in each folder where it has a message |
| `blob` | Is empty for what a page of the list brought: the list does not ask for `blobId`. An id that comes with other bytes, or with another date, is another message and takes nothing of the one there was. Rounds ask for it (§7.2) |
| Before there are rounds (S4) | The server is asked for each page, and what it says is kept. Without an answer the list is what is on the phone. What a first page should have brought and did not is asked for by its id: not having come erases nothing |
| Marks in the SQL | Each one gets its value in order. Not every library binds `?1` |

### What building S1 changed

| | |
|---|---|
| An account set aside takes its keys with it, and no other | They are sealed apart, and if they do not open it is not moved. If the id is listed again it gets others. So one file `keys` never opens what belongs to two mailboxes, and the keys of an account are refused for another address (§4.1) |
| What counts as writing | Everything in the folder of an account that is not known to be of the copy. A file that nobody knows, as one that a rescue left, is kept |
| "I cannot read it" | A folder that cannot be listed is an error, and never an empty one. Without that, setting aside would erase a store that a bad moment made look empty |
| Names | A store or something set aside has a name of ours: letters, digits, `-` and `_`. An order with anything else erases nothing at all, because to a disk an empty name is the folder with everybody's |
| Whether there is a key | It is asked for the key itself. From Android 12, the question "is there one?" is also answered "no" when the Keystore fails |
| Keys that nothing uses | None is erased when it is not known which ones are needed |
| The clock | By how much it is wrong is known for each sign-in, from its own server. For what was set aside, it is wrong only if every server that answered says so: one with a slow clock does not hold up the rest |
| Leaving while something is on its way | The keeper looks at the sign-in again after each answer of the phone, so a late list of accounts makes no store for somebody who left |
| An empty store | One with nothing written in it is not set aside: it is deleted, key and all. It is what a cut while making it leaves |
| The key of something set aside | It may be the one of a store that is in use. An order that erases one leaves the key while anything else needs it, and says that it is done by looking |
| **The library makes the folder of a database that is not there** | Seen on the emulator, when the keeper set a folder aside under an open database: the next opening made another in its place. An opening that arrives after an order would bring back an account's folder. So S2 opens databases only in the keeper's line, after `open` said that the store is there, and an order closes them first. With a test |
| The three conditions of the library | Extensions off by a patch of two lines (`tools/patch-native.mjs`); OpenSSL by checksum, in Gradle and in the build script (`tools/openssl.json`); on iOS there is no OpenSSL: CommonCrypto, by a patch of the podspec |
