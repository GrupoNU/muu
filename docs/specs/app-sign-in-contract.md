# Signing in from a native app: the wire contract

> **For whoever writes an app that talks to Muu.** What to send, what comes back, and what
> to do with each answer. The reasons are in
> [L2-device-sessions.md](L2-device-sessions.md) *(Spanish)*; how an operator turns this on
> is in [`deploy/README.md`](../../deploy/README.md) §4.8.
>
> It follows `draft-ietf-mailmaint-oauth-public-08`, with one deliberate difference: DPoP
> (RFC 9449) is always required.
>
> **In development.** It can change until the first release that turns it on by default.
> A client that does all of this, step by step, is `internal/jmaphttp/app_client_test.go`.

## Two rules before anything else

1. **Nothing that exists only on the phone is ever erased unless an answer carries `wipe: true`**
   (`muu_wipe` at `/oauth/token`): what somebody was writing, what was not sent yet, the actions
   that are waiting. Not for a session that ended, whatever the reason, not for a token refused,
   not for an account suspended or missing from the session, not for an error or a key that is
   not there. The person taking the account out of the app is not an answer, and erases it.
   An app that cannot place or open such writing any more sets it aside, tells the person, and lets
   it go when they say so, or thirty days after telling them; or after ninety days, told or not, if
   the phone has no session left that could bring an order about it.
   **The downloaded copy of the mail is a cache, and this rule does not cover it.** The app may
   erase it when it is damaged, when it is in doubt, or 90 days after the last answer to a session
   that was valid. "Sign in again" is not one of those reasons: the mail stays, and so does what was not
   sent yet.
2. **Only an answer ends a session.** No network, a timeout, a 429 or any 5xx decide nothing:
   keep the tokens, wait and repeat. Wherever this document says that a refresh *fails*, it
   means that the server answered `invalid_grant`, or `dpop_key_mismatch`.

## 1. Signing in

1. **Find the server.** `GET https://<host>/oauth/discovery?domain=example.com` says whether
   the domain signs in at that host. Send the domain, never the address.
2. **Read the metadata.** `GET https://<host>/.well-known/oauth-authorization-server`, without
   following redirects. `issuer` must be exactly `https://<host>`.
3. **Register.** `POST /oauth/register`, `application/json`. There is no list of approved apps.
   ```json
   {"client_name":"Example Mail","redirect_uris":["org.example.mail:/oauth/callback"],
    "token_endpoint_auth_method":"none","grant_types":["authorization_code","refresh_token"],
    "response_types":["code"],"dpop_bound_access_tokens":true,
    "scope":"urn:ietf:params:oauth:scope:mail https://github.com/GrupoNU/muu/ns/scope/devices https://github.com/GrupoNU/muu/ns/scope/push"}
   ```
   Keep the `client_id` for that server. The redirect is a private-use scheme in reverse
   domain notation; `https` redirects are refused.
4. **Make a key**: P-256, in the Secure Enclave or StrongBox, one for each sign-in.
5. **Open the sign-in page** in the system's sheet (`ASWebAuthenticationSession`, Auth Tab),
   never in a web view:
   ```
   GET /oauth/authorize?response_type=code&client_id=…&redirect_uri=…&scope=…&state=…
       &code_challenge=…&code_challenge_method=S256
       &resource=https://<host>/.well-known/jmap&dpop_jkt=<thumbprint of the key>
       &login_hint=ana@example.com&device_name=Pixel&device_platform=android
   ```
   `dpop_jkt` is the RFC 7638 SHA-256 thumbprint. The last three are optional.
6. **Check the answer.** The redirect brings `code`, `state` and `iss`. Drop it unless `state`
   is the one you sent and `iss` is the `issuer`. `error=access_denied` means that the person
   went back without signing in; the page has told them why.
7. **Exchange the code** within ten minutes:
   ```http
   POST /oauth/token
   Content-Type: application/x-www-form-urlencoded
   DPoP: <proof>

   grant_type=authorization_code&code=…&code_verifier=…&client_id=…&redirect_uri=…
   ```
   Everything goes in the body, nothing in the URL. `code_verifier` has 43 to 128 characters.
   `resource` may be repeated here, with the same value.
   ```json
   {"token_type":"DPoP","access_token":"mat1_…","expires_in":3600,"refresh_token":"mrt1_…",
    "scope":"…","muu_device_id":"dv_…","muu_login":"ana@example.com","muu_limited":false,
    "muu_jmap_session":"https://<host>/.well-known/jmap"}
   ```
   `scope` may be less than you asked for. `muu_limited` marks a session with a shorter access
   token and no device management. The accounts are in the JMAP session object, not here.

   **If this answer is lost, start the sign-in again**, and say why: "The connection dropped
   just as you were signing in. Please do it once more." Exchanging a code twice ends the
   session of the first time, so trying again with the same code gives `code_invalid`. It is
   the only answer an app cannot recover by itself.

## 2. The proof

A JWT for each request, signed with the key; never the same one twice, not even when retrying.

| Where | Member | Value |
|---|---|---|
| Header | `typ` | `dpop+jwt` |
| | `alg` | `ES256` |
| | `jwk` | the public key: `kty`, `crv`, `x`, `y`, and nothing private |
| Claims | `jti` | random, 16 to 64 characters |
| | `htm` | the method, as sent |
| | `htu` | the URL as sent, without query or fragment |
| | `iat` | now, in seconds |
| | `nonce` | the last one from **this** endpoint |
| | `ath` | base64url(SHA-256(access token)). Not at `/oauth/token` |

- The signature is R and S, 32 bytes each, side by side. The Secure Enclave and the Android
  Keystore give ASN.1: convert it.
- **Nonces.** Every answer brings a `DPoP-Nonce` header; use it in the next proof. Keep two:
  one for `/oauth/token`, one for everything else. A nonce lasts five to ten minutes. The
  first request has none and is told to repeat, which is not an error.
- **If your HTTP library repeats a request by itself** after a dropped connection, it repeats
  the proof, and gets `dpopInvalid`. Make a new proof and send it again, once.
- **How many.** A session may use 4096 proofs while a nonce lasts: seven requests a second,
  all the time. Past that it waits with a 429, for up to ten minutes. Ask for several things in
  one JMAP request, and download attachments a few at a time.

## 3. Using the session

```http
GET /.well-known/jmap
Authorization: DPoP mat1_…
DPoP: <proof with ath>
```

- Take `apiUrl`, `downloadUrl`, `uploadUrl` and `eventSourceUrl` from the session object. They
  are on the host of the sign-in; the token works nowhere else. Never send it to another origin.
- An event stream takes the same two headers. It outlives its access token and ends with the
  session: when it closes, reconnect, and the answer will say if there is a reason.

## 4. Refreshing, and signing out

```http
POST /oauth/token
Content-Type: application/x-www-form-urlencoded
DPoP: <proof>

grant_type=refresh_token&refresh_token=mrt1_…&client_id=…
```
```json
{"token_type":"DPoP","access_token":"mat1_…","expires_in":3600,"refresh_token":"mrt1_…","scope":"…"}
```

- Refresh shortly before the access token runs out, or on `tokenExpired`. An app nobody is
  using has no need to. A session ends after 90 days without a refresh, and after one day if
  it was never used: make the first request right after the exchange.
- The mailbox password changing, or the app password it was opened with going away, ends the
  session here: the refresh answers `session_revoked`, with `muu_reason`.
- **Every answer has a new refresh token. Store it before using the new access token for
  anything.** The first use of either makes the old one worthless, and an app that then comes
  back with the old one is taken for a thief: the session ends.
- **One at a time**, for each session and across every process of the app, the notification
  extension included.
- **No answer, or a 5xx: send the same refresh token again**, with a new proof, for as long as
  it takes. The answer that was lost comes back with the same refresh token. Until then the old
  access token goes on working as long as it lasts.
- **After repeating, ignore whatever arrives late for an earlier attempt.** Its access token no
  longer works. Close that connection, or drop its answer unread.
- Throw the refresh token away only for `invalid_grant`, and for `dpop_key_mismatch`, which
  means that the key is lost: no other token would work with it either. With `invalid_client`,
  register again with the same metadata and repeat.
- Three refreshes in a row whose answers had to be repeated end the session: it is what a
  copied key looks like. It should never happen to one app on one phone.

**Signing out**: `POST /oauth/revoke` with `token=<refresh token>&client_id=…`. No proof. The
answer is 200, also when there was nothing left to end. The person asked to leave, so erase the
mail at once; but **without a network, or on 429 or 5xx, keep the refresh token and the
`client_id`, and repeat until the 200 arrives**, when there is a network again. Without it the
session stays open on the server for 90 days. An access token is refused
(`unsupported_token_type`).

## 5. Answers of `/oauth/token`

None of these erases anything, except `muu_wipe: true`. 400 unless the table says otherwise. Decide by `error` and `muu_code`; `error_description` is
for a log.

| `error` | `muu_code` | What it means | What to do |
|---|---|---|---|
| `use_dpop_nonce` | — | A nonce is missing or old | Repeat with the one in `DPoP-Nonce` |
| `invalid_grant` | `code_invalid` | Unknown, expired, used, or not yours | Start the sign-in again |
| `invalid_grant` | `account_unavailable` | `muu_reason`: `suspended`, `disabled`, `deleting`, `not_provisioned`, `wrong_host`, `credential_revoked`, `too_many_devices` | Show the reason. Erase nothing |
| `invalid_grant` | `token_invalid` | Not a refresh token of this session, app or server | Sign in again |
| `invalid_grant` | `refresh_reuse` | The session was ended because its tokens seem to have been copied | Sign in again, and say so. The mail stays |
| `invalid_grant` | `session_revoked`, `session_expired` | The session is over, with `muu_reason` and `muu_wipe` | Section 7 |
| `invalid_client` | `client_unknown` | The `client_id` is no longer good | Register again and repeat |
| `invalid_dpop_proof` | `dpop_invalid` | The proof is missing, repeated or wrong | Make a new one, once. If that is refused too it is a defect of the app: show an error and keep the session |
| `invalid_dpop_proof` | `dpop_key_mismatch` | Another key than the session's: this phone no longer has it | Throw the tokens away and sign in again |
| `invalid_dpop_proof` | `clock_skew` | The phone is more than 15 minutes off | "Check the date and time" |
| `invalid_target` | `resource_not_here` | `resource` is another server's | A bug |
| `invalid_scope` | `scope_not_granted` | More than the session has | A bug |
| `invalid_request` | `malformed` | Something missing, or twice | A bug |
| `rate_limited` (**429**) | `rate_limited` | With `Retry-After` | Wait that long |
| `temporarily_unavailable` (**503**) | `backend_unavailable`, `verification_unavailable` | Nothing was decided, or nobody knows | Repeat the same request with a new proof, waiting longer each time. Discard nothing. `verification_unavailable` can last hours, until the person's mail server answers: go on showing what is on the phone |

## 6. Answers of everything else

`application/problem+json` with a `code`. A 401 also says it in `WWW-Authenticate: DPoP error="…"`.

| Status | `code` | What to do |
|---|---|---|
| 401 | `dpopNonce` | Repeat with the one in `DPoP-Nonce` |
| 401 | `dpopInvalid` | Make a new proof, once. If that is refused too it is a defect of the app: show an error and keep the session |
| 401 | `clockSkew` | "Check the date and time" |
| 401 | `tokenExpired` | Refresh |
| 401 | `tokenInvalid` | Not a token of this server, this host or this key. Refresh once. If that answers `invalid_grant`, sign in again; if it has no answer, a 429 or a 5xx, repeat it as in section 4 |
| 401 | `sessionRevoked` | The session is over: section 9 |
| 403 | `suspended`, `disabled`, `notProvisioned`, `wrongHost` | Show the reason. Erase nothing |
| 403 | none | The account is being deleted, or something newer than the app. Show a general message |
| 403 | `insufficientScope` | Hide what asked for it |
| 429 | `rateLimited` | Wait for `Retry-After` |
| 5xx | — | Repeat later. Discard nothing |

Codes never change their meaning and new ones appear without notice: treat one you do not know
as its status says.

## 7. The person's devices

Like any other request of the session, with its token and a proof.

| Request | Answer |
|---|---|
| `GET /oauth/sessions` | `{"sessions":[…],"canManage":true,"canWipe":false}` |
| `POST /oauth/sessions/{id}/revoke` | 204. Also if it was closed already. 404 if it is not a device of this mailbox |
| `POST /oauth/sessions/revoke-others` | `{"revoked":3,"wipe":false}` |

```json
{"id":"dv_k3J9s0QxT1u2V3w4X5y6Zg","kind":"device","current":true,"state":"active",
 "clientName":"Muu","deviceName":"Pixel","platform":"android",
 "authn":"mailbox_password","limited":false,
 "createdAt":"2026-12-23T14:02:11Z","lastSeenAt":"2026-12-23T18:40:00Z"}
```

- `state` is `active`, `revoked`, `expired`, or something newer. The last two come with a
  `reason` (section 9), and a revoked one with `revokedAt` and, if it was told to erase its mail,
  `"wipe":true` and, once it connected and was told, `wipeSignaledAt`. `lastSeenAt` is `null` until
  the first use.
- **`canManage: false`**: only this device is listed, and the others answer 403
  `insufficientScope`. It is so with an app password, and for the first ten minutes or so of a new
  sign-in: the scope comes with the first refresh after that. Say that the others can be seen later,
  or from the webmail.
- **An app cannot have another device erase its mail.** Do not offer it. A body `{"wipe":true}`
  closes the session and answers `200 {"wipe":false}`: closed, and nothing is erased.
- The two POSTs need `Content-Type: application/json`, also with an empty object for a body, or
  answer 415. Send no `Origin`: any but the server's own is a 403.
- Names are what each app said about itself. Show them as text, and never as a proof of anything.
- To sign out of this device use `/oauth/revoke` (section 4), which works without a valid access
  token.

## 8. Adding an account with a QR code

Another way in, where the metadata has `muu_pairing_endpoint`. The webmail shows a code, the app
reads it, and the person types in the webmail a number that the app shows.

The code says `https://mail.example.com/pair#v=1&c=9Qm2…`. Take it only if it is `https`, on port 443,
with a host name, the path `/pair`, no query, and `v=1`. **Show the host and ask before going on**: the
person may have been given somebody else's code. Then read the metadata of that host and register, as
in section 1.

```http
POST /oauth/pairing/claim
Content-Type: application/json
DPoP: <proof for this address>

{"code":"9Qm2…","client_id":"mc1_…","code_challenge":"E9Mel…","device_name":"Pixel","device_platform":"android"}
```
```json
{"matchCode":"47","interval":2,"expiresIn":97}
```

Show `matchCode`, large, and say that it goes in the computer. It is two characters: keep the leading
zero. The scopes are the ones registered. If the answer is lost, repeat with the same key and
challenge: the number is the same. Then ask every `interval` seconds, until `expiresIn` runs out:

```http
POST /oauth/token
DPoP: <proof>

grant_type=https%3A%2F%2Fgithub.com%2FGrupoNU%2Fmuu%2Fns%2Fgrant%2Fpairing&code=9Qm2…&code_verifier=…&client_id=mc1_…
```

| `error` | `muu_code` | What to do |
|---|---|---|
| `authorization_pending` | — | Go on asking |
| `slow_down` | — | Add five seconds to the interval, and go on |
| `access_denied` | `pairing_denied` | The number was wrong, the person said no, or two phones read the code. Offer to scan another |
| `expired_token` | `pairing_expired` | The two minutes are over. The same |
| `invalid_grant` | `code_invalid` | Not a code of this host, or it is not this app's. The same |

The first two are part of it, and not failures: do not count them as such. Anything else is as in
section 5. A session comes as in section 1, and lasts and refreshes like any other. **Before keeping
the account, show `muu_login` and ask**: somebody may have had the person scan a code of *another*
mailbox, to have them write from it. If they say no, sign out (section 4). The code is a secret while
it lasts: do not log it.

## 9. When a session ends

```json
{"type":"about:blank","status":401,"code":"sessionRevoked","reason":"user_revoked","wipe":true}
```

At `/oauth/token` the same thing is `muu_reason` and `muu_wipe`. The server tells only who
proves the key of the session.

- **`wipe: true`**, received over valid TLS from the host of the sign-in: erase what the phone
  keeps of that sign-in — database, keys, attachments — and only then say so. Missing means `false`.
- Otherwise keep everything (rule 1 says what is a cache), stop showing the mail, and ask the
  person to sign in again. When they do, it is a new session: what was waiting to be sent goes out with it, and what follows does not
  apply any more to the old one.
- **Go on asking.** Keep the last access token, the refresh token and the key of a session that ended
  without `wipe: true`, for as long as the phone keeps anything of that account. Each time the app is
  opened, and at most once an hour while it stays open, repeat `GET /.well-known/jmap` with that
  token and a new proof. The person may have changed their password first, which ends the session, and
  told the phone to erase its mail afterwards: then this answer comes with `"wipe": true`, and is
  obeyed like any other. An expired access token does not matter here.
  - `sessionRevoked` with `"wipe": false`: nothing new. Ask again the next time.
  - `tokenInvalid`: ask once at `/oauth/token`, with the refresh token, and obey `muu_wipe`. If that
    says `token_invalid` too, the server has forgotten the session. Stop asking and keep the mail locked.
  - No answer, 429 or 5xx: ask again the next time.
- `reason` is for the screen: `user_revoked`, `user_signed_out`, `admin_revoked`,
  `account_suspended`, `account_deleted`, `account_disabled`, `credential_revoked`,
  `password_changed`, `app_password_revoked`, `refresh_reuse`, `code_reuse`, `idle_expired`,
  `max_lifetime`; anything else is unknown.
- 90 days after the last answer to a session that was valid, erase the downloaded copy, and lock the
  rest until the person signs in again: an order to erase may have been waiting, and the server does
  not keep it for ever. Go on asking all the same, with the tokens that are kept.
