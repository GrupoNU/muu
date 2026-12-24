# Signing in from a native app: the wire contract

> **For whoever writes an app that talks to Muu.** What to send, what comes back, and what
> to do with each answer. The reasons are in
> [L2-device-sessions.md](L2-device-sessions.md) *(Spanish)*; how an operator turns this on
> is in [`deploy/README.md`](../../deploy/README.md) §4.8.
>
> It follows `draft-ietf-mailmaint-oauth-public-08`, with one deliberate difference: DPoP
> (RFC 9449) is always required.
>
> **In development.** What is marked *(not yet)* does not exist in this version.
> A client that does all of this, step by step, is `internal/jmaphttp/app_client_test.go`.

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

   **If this answer is lost, start the sign-in again.** Exchanging a code twice ends the
   session of the first time.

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

## 4. Answers of `/oauth/token`

400 unless the table says otherwise. Decide by `error` and `muu_code`; `error_description` is
for a log.

| `error` | `muu_code` | What it means | What to do |
|---|---|---|---|
| `use_dpop_nonce` | — | A nonce is missing or old | Repeat with the one in `DPoP-Nonce` |
| `invalid_grant` | `code_invalid` | Unknown, expired, used, or not yours | Start the sign-in again |
| `invalid_grant` | `account_unavailable` | `muu_reason`: `suspended`, `disabled`, `deleting`, `not_provisioned`, `wrong_host`, `credential_revoked`, `too_many_devices` | Show the reason. Erase nothing |
| `invalid_client` | `client_unknown` | The `client_id` is no longer good | Register again and repeat |
| `invalid_dpop_proof` | `dpop_invalid` | The proof is missing, repeated or wrong | Make a new one, once |
| `invalid_dpop_proof` | `dpop_key_mismatch` | Another key than the sign-in's | Sign in again |
| `invalid_dpop_proof` | `clock_skew` | The phone is more than 15 minutes off | "Check the date and time" |
| `invalid_target` | `resource_not_here` | `resource` is another server's | A bug |
| `invalid_request` | `malformed` | Something missing, or twice | A bug |
| `unsupported_grant_type` | — | Refreshing *(not yet)* | Sign in again when the session ends |
| `rate_limited` (**429**) | `rate_limited` | With `Retry-After` | Wait that long |
| `temporarily_unavailable` (**503**) | `backend_unavailable`, `verification_unavailable` | Nothing was decided | Repeat with the same code and a new proof, waiting longer each time |

## 5. Answers of everything else

`application/problem+json` with a `code`. A 401 also says it in `WWW-Authenticate: DPoP error="…"`.

| Status | `code` | What to do |
|---|---|---|
| 401 | `dpopNonce` | Repeat with the one in `DPoP-Nonce` |
| 401 | `dpopInvalid` | Make a new proof, once |
| 401 | `clockSkew` | "Check the date and time" |
| 401 | `tokenExpired` | Refresh *(not yet)* |
| 401 | `tokenInvalid` | Not a token of this server, this host or this key. Refresh once; if that fails, sign in again |
| 401 | `sessionRevoked` | The session is over: section 6 |
| 403 | `suspended`, `disabled`, `notProvisioned`, `wrongHost` | Show the reason. Erase nothing |
| 403 | none | The account is being deleted, or something newer than the app. Show a general message |
| 403 | `insufficientScope` | Hide what asked for it |
| 429 | `rateLimited` | Wait for `Retry-After` |
| 5xx | — | Repeat later. Discard nothing |

Codes never change their meaning and new ones appear without notice: treat one you do not know
as its status says.

## 6. When a session ends

```json
{"type":"about:blank","status":401,"code":"sessionRevoked","reason":"user_revoked","wipe":true}
```

- **`wipe: true`**, received over valid TLS from the host of the sign-in: erase what the phone
  keeps of that sign-in — database, keys, attachments — and only then say so. Missing means `false`.
- Otherwise keep it and ask the person to sign in again.
- `reason` is for the screen: `user_revoked`, `user_signed_out`, `admin_revoked`,
  `account_suspended`, `account_deleted`, `account_disabled`, `credential_revoked`,
  `password_changed`, `app_password_revoked`, `refresh_reuse`, `code_reuse`, `idle_expired`,
  `max_lifetime`; anything else is unknown.

**In this version a session lasts as long as its access token**, an hour or less, and then
answers `sessionRevoked` with `idle_expired`.
