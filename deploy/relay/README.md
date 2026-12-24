# muu-relay — operator guide

`muu-relay` carries notifications from Muu servers to phones. It is a separate
program, usually run by somebody else than the people who run Muu.

**You probably do not need one.** Apple and Google deliver only to whoever holds
the keys of the app, so the relay belongs to the app's publisher. Run your own if
you build and publish your own app, under your own identifiers. A Muu server then
has to be told about it (`MUU_PUSH_ALLOW`, [L2-push](../../docs/specs/L2-push.md)
§9.1, when `muud` learns to send notifications).

> **Status: in development.** No released image contains it, and `muud` does not
> send notifications yet; `muuctl push probe` can. Delivery to Google has been
> tested only against a stand-in.

## What it sees and what it writes

It sees the address of the server that sends each notification, when, how big it
is (always the same size), whether it is meant to be shown, and the device it is
for. It cannot read the notification.

It writes totals, the reasons Apple and Google give, and, for a server over its
quota, a fingerprint of that server's key. It never writes an address, a request
path, a device token, a whole key, or a line per notification. **A request path is
a device's endpoint**, so whatever you put in front must not log it either:

- [`Caddyfile`](Caddyfile) here logs nothing about requests. Tests run it under
  load, together with the relay, and search all their output.
- If you use another proxy, a CDN, a load balancer or a web application firewall,
  turn off its access **and error** logs for this host. Check it; do not assume it.
- The firewall and the provider of the host may keep connection records of their
  own. That is outside this program, and part of what you tell people.

## Installing

You need a host with ports 80 and 443 reachable, a DNS name for it, Docker with
Compose, and outbound HTTPS to `api.push.apple.com` and
`api.sandbox.push.apple.com` or to `fcm.googleapis.com` and
`oauth2.googleapis.com`. Run **one** instance: quotas and revocations live in it.

**1. Get the platform credentials.**

- *Apple*: in the developer account, create a key with the Apple Push
  Notifications service enabled. Apple restricts a new key to its sandbox
  (development builds) or to production (TestFlight and the App Store), so you
  will likely want one of each. The `.p8` file can be downloaded once. Note its
  key id and your team id.
- *Google*: in the Firebase project of your app, create a service account that
  can send messages and nothing else, and a JSON key for it.

**2. Create the secrets.** In `deploy/relay/`, as root:

```bash
umask 077
# Seals the endpoints: "<name>:<key>", one per line. The name goes into every
# endpoint; k1, k2 and so on will do.
echo "k1:$(openssl rand -base64 32)" > secrets/seal_keys
# Makes the tokens a device revokes its registration with.
openssl rand -base64 32 > secrets/mac_key
openssl rand -hex 32 > secrets/metrics_token
# Blocked servers. Empty for now.
: > secrets/deny_keys

# The platform credentials, under any name you then use in .env:
#   install -m 0600 AuthKey_ABC123DEFG.p8 secrets/apns_ABC123DEFG.p8
#   install -m 0600 service-account.json  secrets/fcm.json

# Readable by the relay (group 65532), writable by nobody.
find secrets -type f ! -name .gitignore -exec chown root:65532 {} + -exec chmod 0440 {} +
chown root:65532 secrets && chmod 0750 secrets
umask 022
```

Back up `seal_keys` and `mac_key` away from this host. Losing them does not expose
anything, but it silences every phone until its owner opens the app again.

**3. Configure and start.**

```bash
cp env.example .env && $EDITOR .env
docker compose up -d --build
```

**4. Check.**

```bash
curl -s https://relay.example.com/v1/status     # platforms, limits, version
docker compose logs muu-relay                   # one line: "muu-relay is running"
```

Then send a real notification with `muuctl push probe -h`. If it is refused with
`410 relay.device_gone`, look at the relay's summary in the log for Apple's reason:
`BadDeviceToken` nearly always means a development build registered as `apns`, or
a store build as `apns-sandbox`.

### IPv6

The example publishes on IPv4 only, on purpose. The network between the proxy and
the relay has no IPv6, and when Docker publishes an IPv6 port on such a network it
relays the connection itself: the proxy then sees Docker's own address for **every**
IPv6 client. The relay notices that the address is nobody's, says so once a minute
in its log, and stops applying the limits per address, because a pause on that
address would silence everybody behind it. All those clients share one ceiling instead: 60
registrations a minute and 500 deliveries a second. Nothing breaks, but a protection is off.

To serve IPv6, enable it on the `front` network (`enable_ipv6: true` and an IPv6
subnet), add that subnet to `RELAY_TRUSTED_PROXIES`, and check that the warning
`client addresses are not visible` does not appear. The same warning means the same
thing behind any proxy that is not declared or does not send `X-Forwarded-For`.

## Watching it

Without Prometheus, the relay logs its totals once a minute while there is
traffic, and an error at once when a platform refuses its credentials.

With it, attach Prometheus to the `monitoring` network and scrape
`muu-relay:9090/metrics` with the bearer token in `secrets/metrics_token`.
[`alerts.yml`](alerts.yml) has example rules.

| Metric | Labels |
|---|---|
| `relay_requests_total` | `result`: `accepted`, or the problem code of L2-push §10.2 |
| `relay_provider_requests_total` | `provider`, `result`, `reason` (the platform's own word) |
| `relay_provider_latency_seconds` | `provider` |
| `relay_rate_limited_total` | `scope`: `key`, `address`, `address_paused`, `unseen`, `account`, `device_silent`, `young_endpoint`, `address_registration`, `device_registration`, `relay` |
| `relay_registrations_total` | `platform`, `result` |
| `relay_unknown_seal_key_total` | — . Anybody can raise it; see "If the relay does not start" below |
| `relay_revocations` | — |
| `relay_provider_token_age_seconds` | `provider`. Tokens are renewed on use, so it grows on an idle relay |
| `relay_sunset_timestamp_seconds` | — (only when a date is set) |
| `relay_build_info` | `version`, `commit`, `go` |

No label comes from a request.

## Backing up and moving

The only state is in the `revocations` volume: the revocation list, which is
hashes and no devices, and `seal-keys-seen`, the names of the seal keys used so far. Copy the list every minute, so that a spare started from the copy forgets as
little as possible:

```bash
* * * * * root docker compose -f /srv/muu/deploy/relay/docker-compose.yml cp muu-relay:/var/lib/muu-relay/revocations /srv/backup/relay-revocations 2>/dev/null
```

To move, or to replace a dead host: put the copy in the new volume, owned by
65532, bring the **same** `secrets/`, start, and point the DNS name at it.

**If the relay does not start and says the revocation list is damaged at line N**,
it is protecting the endpoints that line revoked. Restore the last copy over it. If
there is none, keep the damaged file aside, delete only line N, and start: the one
endpoint on that line works again until it expires. Do not delete the whole file.

**If the relay does not start and says a seal key has been in use and is missing**, it
has just saved every subscription: look at what changed in `secrets/seal_keys`. It was
restored from an old copy, or a line was deleted too soon. Put it right and start. If
you did give the key up, list it as `retired:<name>`. If the message names a key you
have never heard of, it is the list itself, `seal-keys-seen` in the `revocations`
volume, that is damaged: check that `secrets/seal_keys` is right, delete
`seal-keys-seen` and start. The relay makes it again.

A new host with an empty volume cannot know this. There, the sign of a wrong
`seal_keys` is `relay_unknown_seal_key_total` growing about as fast as
`relay_requests_total`: the relay answers 503, so servers wait and nothing is lost yet.

## Changing keys

Files are read at startup. Apply every change below with
`docker compose up -d --force-recreate muu-relay`. A restart takes seconds and
loses no notification: the servers retry. It does reset the quotas, which live in
memory.

### An APNs key

Apple allows two keys per environment, which is what makes this possible without
an interruption.

1. Create the new key, **for the same environment** as the one it replaces, and
   put its file in `secrets/` with the owner and mode of step 2 above.
2. In `.env`, list it **before** the old one in `RELAY_APNS_KEYS`:
   `RELAY_APNS_KEYS=NEWKEY0000:/run/secrets/apns_NEWKEY0000.p8,OLDKEY0000:/run/secrets/apns_OLDKEY0000.p8`
3. Recreate the relay and send a probe to a device of that environment. The log
   must not say `Apple refused an APNs key` with `"key":1`, unless key 1 belongs
   to the other environment: then one such line per restart is how the relay
   finds out.
4. Revoke the old key in Apple's portal. Remove it from `.env` and from
   `secrets/`, and recreate the relay.

If a key has **leaked**, revoke it first and do the rest afterwards. Notifications
wait in the servers meanwhile. Whoever had it could only show the fallback text on
devices whose token they also knew.

### An FCM credential

1. Create a new JSON key for the service account, and save it in `secrets/`.
2. Set `RELAY_FCM_CREDENTIALS_FILE` to the new file and
   `RELAY_FCM_SECONDARY_CREDENTIALS_FILE` to the old one. Recreate, and probe.
3. Delete the old key in Google Cloud. Clear the secondary variable, delete the
   file, recreate.

### The seal key

Routine change, with nobody noticing:

1. Add a line with a **new name** as the **first** line of `secrets/seal_keys`,
   keeping the old one below. Recreate. New endpoints use the new key; old ones
   still open.
2. Ninety days later (`RELAY_ENDPOINT_LIFETIME`) no endpoint under the old key is
   alive. Replace its line with `retired:<name>`, for example `retired:k1`, and
   recreate. Never use that name again.

**Do not just delete a line.** The relay would refuse to start, taking it for a
mistake. `retired:` says it is not a mistake: the
answer is 404, and servers drop the subscription.

If it has **leaked**, together with endpoints it gives away device tokens. Put a new
key first, and change the old line to `retired:<name>` at once. Every endpoint sealed
with it is gone, and each phone gets notifications again when its owner next opens
the app.

### The MAC key

Leave it alone unless it leaks: with it, and a registration id, somebody could
revoke registrations. Replacing it breaks the revocation tokens already handed
out, so for up to ninety days a phone that removes an account while offline cannot
stop its old endpoint, and may show the fallback text until that endpoint expires.

### The metrics token

Replace the file, recreate, and give Prometheus the new one.

## Blocking a server

When a server exceeds its quota the log says so, once an hour, with
`"key_fingerprint"`. To block it, put that fingerprint, or the server's whole
VAPID public key, on a line of `secrets/deny_keys` and recreate the relay. It gets
`403 relay.key_blocked`. The list is read at startup, so blocking somebody also
resets everyone's quotas once.

The fingerprint is the first 32 hexadecimal characters of the SHA-256 of the
uncompressed key. From a key somebody reports (base64url):

```bash
printf '%s' "$KEY" | tr '_-' '/+' | sed 's/$/=/' | base64 -d | sha256sum | cut -c1-32
```

The key belongs to a whole installation. Blocking it silences every user of that
server, so talk to its operator first if you can.

## Closing down

Set `RELAY_SUNSET` to the last day, well in advance. Every response then carries it
([RFC 8594](https://www.rfc-editor.org/rfc/rfc8594)), so that servers and apps can
warn people. On iOS nothing else can deliver to your app; on Android, UnifiedPush
does not need a relay.
