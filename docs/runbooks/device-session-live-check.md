# Device sessions: live check

The gate of [L2-device-sessions](../specs/L2-device-sessions.md) (§11, S8). It has two
halves: one that a machine runs against a Mailcow made for it, and one that takes a
person, a phone and a real installation.

## 1. The machine's half

```sh
tools/livegate/run.sh up      # a throwaway Mailcow, PostgreSQL and edge; builds muud
tools/livegate/run.sh test    # TestLive in internal/jmaphttp; about six minutes
tools/livegate/run.sh down    # removes every trace
```

It runs the real `muud` and `muuctl`, behind the `Caddyfile` that ships, against
Mailcow's own images: its API, its database, Dovecot and Postfix. It can run on a host
that has a Mailcow: nothing is published, nothing is privileged, and its network has no
way out. Run it **before each release and after each Mailcow upgrade** (`MAILCOW=<tag>`
chooses the version). `WORK`, `PROJECT` and `NET` choose where it lives.

| Scenario | What it proves |
|---|---|
| A phone signs in, reads and refreshes | Page, code, DPoP and refresh, with a real password; the message about the new device is in Dovecot, unread and without links |
| muud is killed | The session survives; proofs from before do not |
| App passwords | With the three protocols, a limited session that ends when Mailcow deletes it; with one, none; a wrong password is a wrong password |
| A read-only API key | It gets the hashes, so it is enough to tell app passwords apart |
| A stolen phone | The new password ends every session; the order to erase, given afterwards, reaches that phone and no other. The old password, which Dovecot remembers for five minutes, gets a week at most |
| The person changes the password | In Mailcow's own page, and not through its API: it closes the phones all the same |
| Mailcow goes away and comes back | Phones go on, wait after a day, and go on by themselves |
| A new phone | It closes nobody until it is trusted, and then it cannot order to erase |
| A phone by QR code | Both halves; a mailbox with a new password cannot |
| `muuctl session` | The phone hears of it on its next request, and its open stream ends |
| The master key is rotated | Sessions go on, also what is left of the ones that ended |
| Read-only, suspended, resumed, disabled, deleted | What each does to a phone, and to its mail |
| The edge | Routes, headers and `/pair` as they ship |
| `MUU_OAUTH=0` | As if it had never been |
| The logs | No token, proof, password or key, in muud's or the edge's |

What it leaves out of Mailcow: rspamd, SOGo, the netfilter, and `dockerapi`, which would
need the Docker socket. So it says nothing about spam filtering or bans.

What it advances by hand, in the database, because nobody waits a day for a test: the 24
hours without Mailcow, and the ten minutes of observation.

## 2. The person's half

On a real installation, with a mailbox of your own. Do the first part on **an iPhone and
an Android phone**. Write down the phone, its system version, and what you saw.

**Signing in**

- [ ] The sign-in page opens in the system's sheet and not inside the app. Try it with
      Safari, Chrome, Firefox and Samsung Internet as the default browser.
- [ ] The password manager offers the password.
- [ ] The app comes back by itself. If the browser stops the return, the page has a
      button that does it.
- [ ] Close the sheet half way: the app says so and nothing is left behind.
- [ ] The page says which app asks. An app that is not Muu's is one "this mail service
      does not know".
- [ ] The message about the new device arrives in the Inbox, and has no link.

**Living with it**

- [ ] Leave the phone alone for a night, and open the app: mail, without signing in.
- [ ] Go through a tunnel, or turn the network off and on in the middle of a refresh, a
      few times: no sign-in is asked, and `muu_oauth_refresh_reuse_total` stays at zero.
- [ ] Scroll a mailbox with many pictures as fast as you can:
      `muu_dpop_proof_total{result="full"}` stays at zero.
- [ ] Restart muud: the app goes on.

**Losing it**

- [ ] *Settings → Account → Your devices* shows the phone by a name you recognize.
- [ ] With the phone in airplane mode, sign it out with the box ticked. The page says
      *pending*. Turn the network on and open the app: it says that the session was
      closed, the mail is gone, and the page says when the order was delivered.
- [ ] Sign in again. Change the mailbox password in Mailcow. Within an hour and five minutes the app asks to sign in, and
      still keeps the mail. Then, under *Closed*, ask it to erase. Open the app: the mail
      is gone.
- [ ] Sign in with an app password and delete it in Mailcow: within twenty minutes the
      app asks to sign in.

**Adding a phone with the code**

- [ ] *Add a phone* on a computer; scan it from the app. The number of the phone, typed
      in the webmail, lets it in.
- [ ] Scan it with the phone's camera instead: a page says to use the app.
- [ ] Scan it with two phones: neither gets in.
- [ ] Type a wrong number: the phone does not get in, and *Make another code* works.
- [ ] Let the two minutes pass: the same.

**Around it**

- [ ] A mailbox with two-factor authentication in Mailcow: its password is refused, and an
      app password with mail, sending and filters gets in.
- [ ] A mailbox whose password lives in LDAP or Keycloak, if you have one: it gets in, and
      a new password there does not close its phones.
- [ ] With notifications on, the other phone says that there is a new device.
- [ ] A third-party mail client that signs in with the password still works.

When it is done, note in the release what was checked and with what, and what was not.
