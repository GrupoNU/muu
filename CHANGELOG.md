# Changelog

All notable changes to Muu are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).
What counts as the public API for versioning purposes: the JMAP surface
(standard and `https://github.com/GrupoNU/muu/ns/*` vendor capabilities), the configuration
environment variables, the `muuctl` commands, and the on-disk formats an
operator manages (`branding.json`, the database through its migrations).
Features marked **experimental** are excluded from that promise until they are
declared stable.

## [1.0.0] - Unreleased

The first release. Muu is a Gmail-class webmail for existing Mailcow and
Dovecot installations: a Go daemon (`muud`) that mirrors your mailboxes into
its own store and serves standard JMAP, and a React/TypeScript PWA in front of
it. Your Mailcow is never modified.

### Added

#### Distribution

- Two container images, `ghcr.io/gruponu/muu` (`muud` and `muuctl`) and
  `ghcr.io/gruponu/muu-web` (the Caddy edge serving the PWA), for
  `linux/amd64` and `linux/arm64`, signed with cosign (keyless) and shipped
  with an SBOM and build provenance. See [SECURITY.md](SECURITY.md) for how to
  verify them.

#### Sync engine

- Mirrors Dovecot mailboxes over IMAP into PostgreSQL 17 (metadata and a
  full-text index) plus content-addressed, reference-counted blobs for the raw
  messages. Muu's store is a cache: everything in it can be rebuilt from the
  server.
- Initial sync with crash recovery and checkpoints, incremental sync over
  CONDSTORE/QRESYNC, and a NOTIFY watcher that observes every folder of an
  account over one connection. New mail reaches the store in well under a
  second.
- A folder that is restored or migrated under a new UIDVALIDITY is matched again
  by the content of its messages: it stays readable meanwhile, and what is
  attached to each message (its conversation, a mute, a scheduled send) stays.
- A folder that another mail program renames keeps its mail, without downloading
  it again, and what is snoozed still returns to it. One that another program
  deletes goes from Muu as well, once the server denies it for some minutes; a
  server that lost sight of its mail does not empty anybody's account.
- A reconciler that detects and repairs divergence between the store and the
  server, and reports what it cannot repair.
- A MIME parser cascade (go-message, then enmime, then the raw message) that
  survives a committed corpus of 110 pathological messages, plus a decoder for
  TNEF (`winmail.dat`) attachments.
- Server-side conversation threading over the References / In-Reply-To graph,
  with a normalized-subject fallback.

#### JMAP server

- JMAP core (RFC 8620): session, batching with back-references, result
  references, upload and download, standard request errors.
- JMAP Mail (RFC 8621): `Mailbox`, `Email`, `Thread`, `Identity`,
  `EmailSubmission`, `SearchSnippet` and `VacationResponse`, with reads and
  writes.
- Sending with an **undo window**: submissions go through a transactional
  outbox, are delivered over SMTP and appended to Sent exactly once; a
  cancelled submission is never transmitted.
- Push over Server-Sent Events (`EventSource`).
- JMAP Sieve (RFC 9661) over ManageSieve, and JMAP Quota (RFC 9425) carried
  from IMAP QUOTA.
- Vendor capabilities for what RFC 8621 does not cover: per-account
  preferences (`https://github.com/GrupoNU/muu/ns/prefs`), snooze and mute
  (`https://github.com/GrupoNU/muu/ns/triage`), and the filter, forwarding and
  forwarding-address model above Sieve (`https://github.com/GrupoNU/muu/ns/filters`).
  A client that never opts in sees a plain RFC 8620/8621 server.
- **Exact changes.** A client that follows the state strings of `/changes` hears of
  every change to `Email`, `Mailbox`, `Thread`, `EmailSubmission`, `Identity` and
  `Prefs`, whatever the size of its pages. The vendor capability
  `https://github.com/GrupoNU/muu/ns/sync` tells which `epoch` of the store its ids
  and states are of, and which version of the HTML policy bodies are served with
  (`htmlPolicy`). A store that is restored or moved gets another epoch, and never
  gives out an id twice, and does not send again by itself a message that waited
  when the backup was made; `muuctl epoch renew` does it by hand after putting back a
  copy of the disk. State strings of earlier builds get `cannotCalculateChanges`
  once. Migrations 0021 and
  0022 take five seconds for a million messages.
- **Keywords in lower case**, as RFC 8621 §4.1.1 has servers return them, whoever
  wrote them: `NonJunk` comes as `nonjunk`. A client must not compare them by their
  capitals.
- **One date for a message.** Lists, `before`, `after` and conversations go by the
  date a message arrived (`receivedAt`), the one that is shown. They went by the
  one its sender wrote, and mail from a computer with the wrong year stayed on top.
- A JMAP conformance suite run in CI, cited clause by clause to the RFCs, with
  every gap listed as an explicit skip and its reason.

#### Webmail (PWA)

- A layout that follows Gmail's: top bar with centered search and settings,
  collapsible navigation rail, list and reading pane with a draggable divider,
  a floating composer card, quick settings panel, and a full settings page with
  search.
- On a phone, the menu button opens the folders and labels as a drawer over the
  list, with Settings at its foot, and Compose floats at the bottom right. Back, Escape, a tap outside or
  choosing a folder closes the drawer.
- Conversation view (can be turned off), with older messages collapsed, quoted
  text trimmed, and inline reply and forward at the foot of the conversation.
- Triage: archive, delete to Trash, star, read/unread, move, labels, report
  spam / not spam, block sender, unsubscribe, hover actions, and `z` to undo
  the last action.
- **Snooze** (a real IMAP move to a `Snoozed` folder, so other clients see it),
  **mute**, and **schedule send**.
- Search with Gmail's operators (`from:`, `to:`, `subject:`,
  `has:attachment`, `is:unread`, `in:`, `before:`/`after:`,
  `older_than:`/`newer_than:`, `OR`, `-` negation, quoted phrases),
  highlighted snippets, an advanced search panel, and visible refusal of
  operators that are not supported.
- Server-side filters, vacation responder and verified forwarding, compiled to
  Sieve on your own Dovecot. Scripts Muu did not write are preserved byte for
  byte.
- Labels stored as IMAP keywords, so other mail clients see them. A name can have
  accents, spaces or an emoji: what a keyword cannot carry is written as `^` and the
  bytes in hexadecimal, `$label:facturaci^c3^b3n`.
- The full Gmail keyboard map, matched by physical key position
  (`KeyboardEvent.code`) rather than by the character a layout produces.
- Installable PWA with real offline use: read and search what you have seen,
  write replies that wait in an Outbox and send themselves when the connection
  returns. Foreground notifications.
- Preferences stored on the server, so they follow the user between devices:
  reading pane, density, theme, undo-send window, remote images, signature,
  language (English and Spanish), and more.
- A message that did not leave is said across the top of the webmail: while the
  server goes on trying, when it gave up, and when a restored server cannot tell
  whether it left. In Sent it looks like any other.

#### Per-domain branding

- Each hostname can carry its own name, logo (with a dark-theme variant),
  icon, login image, colors and support, privacy and terms links, set with
  `muuctl branding`.
- The accent palette is derived from the brand's primary color with WCAG AA
  contrast guaranteed in both themes.
- Per-host PWA manifest, install icons and favicon (16 and 32 px), generated by
  `muud`. In the app, a host with a name and no logo shows its initial, never
  Muu's mark.
- **Brand admin panel**: a domain's administrator can edit their own host's
  brand from Settings, once an operator grants it (`muuctl branding grant`).
- **One host per mail domain**: `muuctl branding set -domains` binds mail
  domains to a host. A host that declares domains admits only their
  mailboxes; a host that declares none admits only domains no host claims;
  with no binding anywhere nothing changes. Enforced after the credentials are
  proven on every authenticated request (login, JMAP, push, blobs, the brand
  panel, delegated sessions); the webmail signs a wrong-host session out and
  links to the right address. A domain claimed by two hosts is refused on all
  of them and logged. Counted in `muu_auth_wrong_host_total{reason}`. On a
  host that declares domains, the JMAP Session advertises that host in its
  URLs, not the single `MUU_JMAP_EXTERNAL_URL`.
- A legal footer with the link to the source code of the running build, as
  the AGPL requires.

#### Security

- **Another site cannot act through a browser that remembers the password.** The
  server's challenge is Basic, and a browser where somebody once typed the password in
  its own dialog adds it to any request, also to a form on another page: enough to
  reset a brand. Every route that changes something now refuses what comes from
  another site. Mail clients and `MUU_JMAP_CORS_ORIGINS` are not affected; the short
  tokens and the image proxy ask for `application/json`.
- Three independent layers of HTML sanitization: `bluemonday` on the server
  for every HTML body served over JMAP (so third-party clients are protected
  too), DOMPurify in the client, and a sandboxed iframe without
  `allow-scripts` under a `default-src 'none'` Content Security Policy.
- A strict Content Security Policy for the application shell.
- Remote images are fetched only through an image proxy with HMAC-signed,
  account-bound URLs and SSRF protection on every redirect hop. Images are
  suppressed on mail the spam filter flagged.
- Links are never rewritten, read receipts are never sent automatically, and
  no third party is contacted to identify a sender (BIMI or initials only).
- **Credential lifecycle**: the user's password is never stored by the server.
  Muu runs each account on a Mailcow app password it mints itself, through
  one code path, with scopes derived from the account's state, a registry of
  every credential, two-step retirement, and diagnosis — not silent repair —
  of a credential Mailcow refuses. Stored credentials are encrypted with
  AES-256-GCM under a master key held outside the database, with key rotation.
- Sign-in throttling per client and account plus a global budget of failed
  logins, so Muu never gets its own address banned by Mailcow's fail2ban;
  real client IPs behind a trusted proxy (`MUU_TRUSTED_PROXIES`); offline mail
  wiped from the browser on sign-out.
- **Open push streams end with their session.** Suspending or deleting an
  account closes every event stream it has open, and signing a delegated
  session out (or its issuer revoking it) closes that session's streams and no
  others; before, a stream already open kept receiving change notifications
  until its tab closed. `muuctl account disable`, which runs in another
  process, or a delegated session expiring, reaches an open stream within a
  minute. Counted in
  `muu_eventsource_closed_total{reason}`.
- **An app password no longer gets more in the webmail than it carries.** Muu
  moves mail with its own credential, so an app password that could only read
  mail could, in the webmail, also send it and create forwarding rules. With a
  Mailcow API key configured, Muu now recognizes an app password at sign-in:
  one without IMAP, SMTP and Sieve is refused with a message asking for
  another password (403, `code: "appPasswordScope"`). An open session keeps its
  unsent mail on the device for its owner: cached mail for 24 hours, the Outbox
  for 7 days, and "Not me" on the sign-in form erases both at once. One with the three works for mail but does not administer the
  brand. Signing in with the mailbox password is unchanged, unless it has the
  same text as an app password. Without an API key everything is as before.
  The startup log says whether the check works. New: `MUU_SIGNIN_SEEN_TTL`,
  `muuctl signin forget`, `muu_signin_classification_total{where,result}`, the
  audit action `signin.app_password_refused`, migration 0017.
- **A sign-in may do what it is for, and no more.** Every route and every JMAP
  method now names the permission it needs, and what names none is refused.
  The mailbox password keeps everything it had. A session opened by an external
  portal can use the mail and **no longer administers the brand**, whoever's
  mailbox it is: the brand routes answer it 404, as they do anybody who is not
  a brand administrator.
- **Signing out of a portal session is final.** Signing out, or the portal
  revoking, at the very moment the session renewed itself could leave the
  renewed session open for hours. A renewal now loses to a revocation, and
  signing out ends every renewal of the same sign-in.
- **Signing in to the webmail says less, and fails more fairly.** Every refused
  password now takes at least 4 seconds (`MUU_SIGNIN_FAILURE_FLOOR`), so that the
  time no longer tells which mailboxes exist. The limits on failures are taken
  before an attempt and not after it, so a burst no longer slips past them. When
  Mailcow cannot check passwords the answer is 503 and not "wrong password", and
  it counts against nobody. A password over 1024 bytes or with control characters
  is refused without asking Dovecot. With `MUU_TRUSTED_PROXIES` set, a sign-in
  from an address the mailbox used in the last 30 days no longer waits for the
  budget of failures that strangers spend. New:
  `muu_signin_floor_exceeded_total{where}`, `muu_signin_refusal_seconds{where}`,
  a table in migration 0018.
- **One address cannot use up everyone's sign-in attempts.** With
  `MUU_TRUSTED_PROXIES` set, a client address may cause 5 of the 20 failed
  logins Muu allows itself every ten minutes, and then waits alone. Every limit
  per address now counts an IPv6 address by its /64.
- **A busy server no longer looks like a failed sign-in.** When the server says to
  come back later, or is restarting, the webmail waits and tries again. Before, a
  reload could show the sign-in form, and a session opened from a portal ended
  and lost its offline mail.

#### Sign-in for native apps (in development)

- **Off by default.** `MUU_OAUTH=1` serves the documents an
  app finds this server by, its registration, a page of the host's brand where a
  person signs in with their mailbox password, and the exchange that gives the
  app its session. The session is bound to a key in the phone (DPoP, RFC 9449)
  and opens the same routes a password does, except the brand's. It lasts until
  90 days pass without the app refreshing it; every refresh changes its tokens,
  and a copy of an old one ends it. It ends too
  when the mailbox password changes in Mailcow, or the app password it was opened
  with is gone. New: `MUU_OAUTH`, `MUU_OAUTH_HOSTS`,
  `MUU_OAUTH_UNVERIFIED_SIGNIN`, `MUU_DEVICE_SESSIONS_PER_ACCOUNT`,
  `MUU_OAUTH_ACCESS_TTL`, `MUU_OAUTH_LOOPBACK` and `MUU_OAUTH_ALLOW_HTTP` (both
  for development), `muu_oauth_authorize_total{result}`,
  `muu_oauth_token_total{grant,result}`, `muu_dpop_proof_total{where,result}`,
  `muu_oauth_refresh_reuse_total{rule}`, the audit actions `session.create` and
  `session.reuse_detected`.
- **Add a phone with a QR code**, from the webmail: the phone shows a number and the
  person types it. `MUU_PAIRING`, `muu_pairing_total{result}`, the audit actions
  `pairing.approve` and `pairing.deny`.
- **"Your devices", in Settings → Account**: the phones that have the mailbox open,
  signing out of one or all of them, and asking a phone to erase the mail it keeps.
  A message in the Inbox tells of each new device (`MUU_NEW_DEVICE_NOTICE`,
  `muu_new_device_notice_total{result}`, and an alert rule for the ones that could not
  be written). A phone whose session a new password closed can still be told to erase
  its mail. The guide asks for SPF and DMARC records for the webmail's name.
- **The edge dials muud by a name of its own installation**,
  `muud-<project name>`: with two Muus on one host, the plain `muud` could resolve to
  the other one. If you keep a compose file of your own, copy the alias and
  `MUU_UPSTREAM`.
- **`muuctl session list` and `session revoke [-wipe]`**: who is signed in from a
  phone or a portal, and ending one phone or all of a mailbox's. `-wipe` asks
  first, unless `-yes`.
- **Without an answer from Mailcow for a day, phones wait** instead of going on
  with a password that may have changed. They are not signed out, and go on when it
  answers. There is an error in the log from the first hour, and a new alert rule,
  `MuuMailcowSilentForPhones`.
- **A clock that jumps ahead by days signs nobody out.** New settings:
  `MUU_DEVICE_SESSION_IDLE`, `MUU_DEVICE_SESSION_MAX`, `MUU_SESSION_TOMBSTONE`,
  `MUU_SESSIONS_REVOKE_ON_PASSWORD_CHANGE`, `MUU_APP_PASSWORD_CHECK_GRACE`,
  `MUU_SESSIONS_RECORD_IP`. New metrics: `muu_sessions_active{kind}`,
  `muu_sessions_revoked_total{kind,reason}`, `muu_session_hook_pending`,
  `muu_session_credential_check_total{what,result}`.
- **`muuctl key rotate` also re-seals the keys of the phones signed in.** Run it
  before taking an old master key out, or they cannot refresh.
- **Apps find the server from a mail address.** `GET /oauth/discovery?domain=`
  says whether a mail domain signs in at a host, at another one, or neither; it
  takes no mailbox. On with `MUU_OAUTH`, off with `MUU_DISCOVERY=0`.
  `muuctl discovery print-dns <domain>` prints the DNS record and the redirect to
  publish. New metric: `muu_discovery_total{status}`.
- **An edge of your own needs three changes**, best made before the feature is
  turned on: send `/oauth/*` and `/.well-known/oauth-*` to muud, set
  `Referrer-Policy` only when the response has none (`?Referrer-Policy`), and
  keep `login_hint`, `device_name`, the `Location` response header and the `DPoP`
  request header out of the access log. `deploy/Caddyfile` has them.

#### Accounts API and delegated sign-in (experimental)

- **Experimental, off by default.** An accounts API that lets an external
  system manage the mailboxes of one domain — create, read, update, suspend,
  resume, read-only retention, export, delete — authenticated by
  service-account keys bound to that domain (`muuctl service-account`).
  Enabled only by configuring a Mailcow write key.
- **Experimental, off by default.** Delegated sign-in: a configured external
  issuer signs a short-lived JWT that Muu exchanges for a session, restricted
  to the mail domains declared for that issuer. Enabled only by configuring
  `MUU_DELEGATED_ISSUERS`.
- The contract is published in
  [`docs/specs/L2-accounts-api-contract.md`](docs/specs/L2-accounts-api-contract.md)
  with an OpenAPI 3.1 description.

#### Phone notifications (in development)

- First pieces of push notifications for a future phone app
  ([`docs/specs/L2-push.md`](docs/specs/L2-push.md)). `muud` can encrypt and
  deliver them, but this is off (`MUU_PUSH_ENABLED`) and of no use yet: there
  is no app, and no relay is published. `muuctl key rotate` covers what it
  stores, and `muuctl push status`, `test` and `vapid` operate it. With it on
  there are metrics for it, alerts in `deploy/prometheus/alerts.yml` and an audit
  line for each subscription. `muuctl push probe` encrypts a test notification and sends it to a push
  endpoint, and `muu-relay`, a separate program, carries encrypted notifications
  to Apple and Google without being able to read them
  ([guide](deploy/relay/README.md)). The relay is not part of the released
  images.

#### Operations

- `muuctl`, the operator CLI: master key generation and rotation, account
  provisioning, listing, disabling and credential rotation, branding, brand
  admins, and service accounts.
- **`muuctl submission mark-sent <intent_id>`** records that a message left when
  `muud` could not write it down (a `CRITICAL` line in its log), so that it is not
  sent again.
- The JSON log escapes control and direction characters of what others wrote, so
  that reading it in a terminal is safe.
- Prometheus metrics on a separate listener (sync lag and health, watcher
  state, HTTP and JMAP method latency, SSE connections, submissions, Sieve,
  snooze and mute, credential state, accounts API and delegated sessions,
  build info) and a `/healthz` endpoint.
- Database migrations embedded in `muud` and applied at startup.
- **Migration 0018 turns `delegated_sessions` into `sessions`**, one table for
  every kind of session, in preparation for the mobile app. Sessions opened by
  a portal stay open. It rewrites that table once (about two seconds for
  100,000 sessions). A deleted account's sessions stay in it, revoked and
  without an account, so that a device that was offline can still be told;
  sessions that are over are now deleted after 30 days instead of never.
  `muud` before this release starts on the new table but cannot open a portal
  session: to go back, follow "Rolling back" in
  [`deploy/README.md`](deploy/README.md).
- **Migration 0020 lets an email be sent once.** A second `EmailSubmission` of an
  email that has one waiting, being sent or sent, or of another email with the same
  `Message-ID`, is refused with `alreadyExists` and the id of the one there is. After canceling it, or when the mail server
  refused it, the email can be submitted again. A database that already has several
  for one email is taken as it is: what was sent stays sent, and what was waiting
  still goes out.

### Known limitations

- **Validated against one stack.** The sync engine was validated against
  Dovecot 2.3.21.1 as shipped by Mailcow. Mailcow 2026-11a and newer is
  supported (2026-11b is the tested version); older releases work only for
  mailboxes whose IMAP, SMTP and Sieve switches are all on. Other Dovecot
  deployments are untested.
- **Onboarding is per mailbox.** Each account is provisioned by an operator
  with `muuctl account add` (or by the experimental accounts API). There is
  no bulk import and no self-service sign-up.
- **Sign-in sends the mailbox password with each request.** The PWA keeps it
  in the tab's `sessionStorage` (never on disk, cleared on sign-out and when
  the browser closes) and the server validates it against Dovecot. Server-side
  sessions and "Sign in with Mailcow" (OAuth2) are planned.
- **Labels are limited to 26 per folder**, the durable IMAP keyword budget of
  Maildir, shared with the flags other mail clients set. Folders have no such
  limit.
- **Deleting a folder is slow** (seconds rather than milliseconds) because
  IMAP requires the folder to be released first.
- **One-click unsubscribe (RFC 8058) is partial**: the `mailto:` and link
  paths work; the server-side one-click POST is not built.
- **Not built:** Web Push (notifications need an open tab), multiple accounts
  in one session, mailbox delegation, S/MIME, the AI-dependent Gmail
  features (importance markers and inbox categories), and Mailcow domain
  administrators as an automatic source of brand admins. The full list, with
  reasons, is §6 of the [L3 plan](docs/specs/L3-gmail-class-plan.md).
- **JMAP gaps**, each recorded as an explicit skip in the conformance suite:
  `Email/queryChanges` always answers `cannotCalculateChanges`; a thread that
  disappears because its last message was destroyed is not reported by
  `Thread/changes`; `Mailbox/query` does not filter by name or sort as a tree;
  `EmailSubmission/query` does not filter by identity, email or thread; one
  account per credential.
- **The experimental APIs have not been exercised by a third-party issuer or
  portal in production.** Their contract may change in a minor release.

[1.0.0]: https://github.com/GrupoNU/muu/releases/tag/v1.0.0
