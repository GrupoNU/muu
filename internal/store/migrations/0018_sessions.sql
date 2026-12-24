-- Muu — migration 0018: one table for every kind of session
-- (docs/specs/L2-device-sessions.md §5.10).
--
-- delegated_sessions becomes sessions: the portal's sessions stay exactly as
-- they are, and a phone's session is a row of the same table, so there is one
-- place to look a session up and one place to revoke it.
--
-- LIVE DELEGATED SESSIONS SURVIVE. The rename keeps every row, and the token a
-- browser holds still finds its row by the same hash.
--
-- WHAT CHANGES FOR AN ACCOUNT'S DELETION: account_id is now ON DELETE SET NULL.
-- A revoked session outlives its account as a tombstone, because a phone that
-- was offline when the mailbox was deleted must still be told, the next time it
-- calls, that its session is over. A row with no account and not revoked would
-- be a session nobody can end, so a constraint forbids it; the deletion
-- therefore revokes the account's sessions in its own transaction
-- (store.DeleteAccount).
--
-- COST AND LOCKS: everything runs in one transaction, holding ACCESS EXCLUSIVE
-- on this table from the start and on accounts from the change of the foreign
-- key, until it commits: nothing else reads either meanwhile. The new public_id
-- is random per row, so adding it rewrites the table once. Measured: about two
-- seconds for 100,000 sessions, nothing noticeable for the few hundred a real
-- installation has. muud does not serve while it migrates; a pg_dump under way
-- makes the migration wait for it.

-- +goose Up
-- +goose StatementBegin

ALTER TABLE delegated_sessions RENAME TO sessions;
ALTER SEQUENCE delegated_sessions_id_seq RENAME TO sessions_id_seq;
ALTER TABLE sessions RENAME CONSTRAINT delegated_sessions_pkey TO sessions_pkey;
ALTER TABLE sessions RENAME CONSTRAINT delegated_sessions_token_hash_key TO sessions_token_hash_key;
ALTER TABLE sessions DROP CONSTRAINT delegated_sessions_expiry_order;
ALTER INDEX delegated_sessions_account_live RENAME TO sessions_account_live;

-- One ALTER, so the table is rewritten once.
--
-- The defaults of public_id, kind, scopes and authn exist only to fill the rows
-- already here, which are all delegated; they are dropped below, so that a
-- later INSERT that forgets one of them fails instead of becoming a portal's
-- session.
ALTER TABLE sessions
    -- The id a session is shown and named by: ss_ or dv_ plus 22 base64url
    -- characters. gen_random_uuid() is PostgreSQL's own strong random (122
    -- bits), so no extension is needed.
    ADD COLUMN public_id text NOT NULL DEFAULT
        'ss_' || rtrim(translate(encode(uuid_send(gen_random_uuid()), 'base64'), '+/', '-_'), '='),
    ADD COLUMN kind text NOT NULL DEFAULT 'delegated',
    -- What the session may do. Never empty by omission: no default remains.
    ADD COLUMN scopes text[] NOT NULL DEFAULT '{urn:ietf:params:oauth:scope:mail}',
    -- What the person proved to get it: delegated, mailbox_password,
    -- app_password, unverified, pairing.
    ADD COLUMN authn text NOT NULL DEFAULT 'delegated',
    -- The front door it was created on. NULL for the rows older than this
    -- migration, which did not record it.
    ADD COLUMN host text,

    -- Access token generations (§5.8). token_hash is the current token.
    ADD COLUMN token_gen integer NOT NULL DEFAULT 0,
    ADD COLUMN prev_token_hash bytea UNIQUE,
    ADD COLUMN prev_token_gen integer,
    ADD COLUMN prev_token_expires_at timestamptz,

    -- The refresh token is derived, never stored: this is the sealed key it is
    -- derived from.
    ADD COLUMN rt_key_sealed bytea,
    ADD COLUMN rt_gen integer NOT NULL DEFAULT 0,
    ADD COLUMN rt_confirmed boolean NOT NULL DEFAULT false,
    ADD COLUMN rt_retry_streak integer NOT NULL DEFAULT 0,
    ADD COLUMN rt_gen_retried boolean NOT NULL DEFAULT false,

    -- The inactivity limit of a device. Its expires_at is the ACCESS TOKEN's.
    ADD COLUMN idle_expires_at timestamptz,
    ADD COLUMN dpop_jkt text,
    ADD COLUMN app_password_id bigint,
    -- When Mailcow last said that what the session was opened with still holds.
    ADD COLUMN credentials_checked_at timestamptz,
    ADD COLUMN trusted_at timestamptz,
    ADD COLUMN paired_by text,
    ADD COLUMN pw_marker text,

    -- What the client says about itself. None of it is verified.
    ADD COLUMN client_name text,
    ADD COLUMN client_software_id text,
    ADD COLUMN client_hash bytea,
    ADD COLUMN device_name text,
    ADD COLUMN device_platform text,
    ADD COLUMN user_agent text,
    ADD COLUMN created_ip inet,
    ADD COLUMN last_seen_ip inet,

    -- Why it ended, and what is still owed about it. NULL in a row revoked
    -- before this migration: the reason was not recorded.
    ADD COLUMN revoked_reason text,
    ADD COLUMN wipe boolean NOT NULL DEFAULT false,
    ADD COLUMN wipe_signaled_at timestamptz,
    ADD COLUMN hook_done_at timestamptz,
    ADD COLUMN notice_state text;

ALTER TABLE sessions
    ALTER COLUMN public_id DROP DEFAULT,
    ALTER COLUMN kind DROP DEFAULT,
    ALTER COLUMN scopes DROP DEFAULT,
    ALTER COLUMN authn DROP DEFAULT,
    ALTER COLUMN issuer DROP NOT NULL,
    ALTER COLUMN absolute_expires_at DROP NOT NULL,
    ALTER COLUMN account_id DROP NOT NULL,
    DROP CONSTRAINT delegated_sessions_account_id_fkey,
    ADD CONSTRAINT sessions_public_id_key UNIQUE (public_id),
    ADD CONSTRAINT sessions_account_id_fkey
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE SET NULL,
    ADD CONSTRAINT sessions_kind CHECK (kind IN ('delegated', 'device', 'browser')),
    ADD CONSTRAINT sessions_notice_state
        CHECK (notice_state IN ('pending', 'sent', 'failed', 'skipped')),
    -- Only a session that has ended may have no account.
    ADD CONSTRAINT sessions_live_has_account
        CHECK (account_id IS NOT NULL OR revoked_at IS NOT NULL),
    -- What 0013 said with NOT NULL, now only about its own kind.
    ADD CONSTRAINT sessions_delegated_complete
        CHECK (kind <> 'delegated' OR (issuer IS NOT NULL AND absolute_expires_at IS NOT NULL)),
    -- A device's expires_at is its access token's, which may outlast the
    -- session's own ceiling.
    ADD CONSTRAINT sessions_expiry_order
        CHECK (kind <> 'delegated' OR expires_at <= absolute_expires_at + interval '60 seconds'),
    -- A device session without its key binding would be a bearer session.
    ADD CONSTRAINT sessions_device_complete
        CHECK (kind <> 'device' OR (host IS NOT NULL AND rt_key_sealed IS NOT NULL
               AND dpop_jkt IS NOT NULL AND client_hash IS NOT NULL));

-- What the sweep looks for: sessions that are over (PurgeSessions), and
-- revocations nobody has been told about yet.
CREATE INDEX sessions_ended ON sessions (COALESCE(revoked_at, expires_at))
    WHERE revoked_at IS NOT NULL OR kind = 'delegated';
CREATE INDEX sessions_hook_pending ON sessions (id)
    WHERE revoked_at IS NOT NULL AND hook_done_at IS NULL;

COMMENT ON TABLE sessions IS
    'Every session Muu issues: a portal''s (delegated) and a phone''s (device). '
    'token_hash is SHA-256 of an opaque token; no token is ever stored. '
    'A revoked row stays as a tombstone, also after its account is gone.';

-- Authorization codes: single use, ten minutes, bound to everything the
-- exchange has to present again (§5.6). A used row stays until it expires,
-- because a second exchange of the same code is evidence.
CREATE TABLE oauth_codes (
    -- SHA-256 of the code; the code itself is never stored.
    code_hash       bytea PRIMARY KEY,
    account_id      bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    host            text NOT NULL,
    client_hash     bytea NOT NULL,
    redirect_uri    text NOT NULL,
    code_challenge  text NOT NULL,
    dpop_jkt        text NOT NULL,
    scopes          text[] NOT NULL,
    authn           text NOT NULL,
    app_password_id bigint,
    pw_marker       text,
    device_name     text,
    device_platform text,
    created_at      timestamptz NOT NULL,
    expires_at      timestamptz NOT NULL,
    used_at         timestamptz,
    -- The session the first exchange produced.
    session_id      bigint REFERENCES sessions(id) ON DELETE SET NULL
);

CREATE INDEX oauth_codes_expires ON oauth_codes (expires_at);

COMMENT ON TABLE oauth_codes IS
    'Authorization codes of the native app sign-in, by SHA-256. Ten minutes, one use.';

-- Where each mailbox signed in from, so that a person at their usual address is
-- not kept out by failures strangers caused (jmaphttp, knownAddress). The
-- address is an HMAC under a key derived from the master key.
CREATE TABLE signin_addresses (
    account_id   bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    address_mac  bytea NOT NULL,
    last_seen_at timestamptz NOT NULL,
    PRIMARY KEY (account_id, address_mac)
);

CREATE INDEX signin_addresses_last_seen ON signin_addresses (last_seen_at);

COMMENT ON TABLE signin_addresses IS
    'Addresses a mailbox signed in from in the last thirty days, by HMAC.';

-- What the clock said the last time it was believed (internal/clockguard). Apart
-- from the dates of the sessions, which are written whatever the clock says.
CREATE TABLE clock_trace (
    one         boolean PRIMARY KEY DEFAULT true CHECK (one),
    believed_at timestamptz NOT NULL
);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

-- Phones sign in again; the portal's sessions stay. A tombstone whose account
-- is gone has no place in the old table, which required one: the old schema
-- would have deleted it with the account.
DROP TABLE oauth_codes, signin_addresses, clock_trace;

DROP INDEX sessions_ended, sessions_hook_pending;

DELETE FROM sessions WHERE kind <> 'delegated' OR account_id IS NULL;

ALTER TABLE sessions
    DROP CONSTRAINT sessions_kind,
    DROP CONSTRAINT sessions_notice_state,
    DROP CONSTRAINT sessions_live_has_account,
    DROP CONSTRAINT sessions_delegated_complete,
    DROP CONSTRAINT sessions_device_complete,
    DROP CONSTRAINT sessions_account_id_fkey,
    DROP CONSTRAINT sessions_expiry_order,
    ADD CONSTRAINT delegated_sessions_expiry_order
        CHECK (expires_at <= absolute_expires_at + interval '60 seconds'),
    DROP COLUMN public_id,
    DROP COLUMN kind,
    DROP COLUMN scopes,
    DROP COLUMN authn,
    DROP COLUMN host,
    DROP COLUMN token_gen,
    DROP COLUMN prev_token_hash,
    DROP COLUMN prev_token_gen,
    DROP COLUMN prev_token_expires_at,
    DROP COLUMN rt_key_sealed,
    DROP COLUMN rt_gen,
    DROP COLUMN rt_confirmed,
    DROP COLUMN rt_retry_streak,
    DROP COLUMN rt_gen_retried,
    DROP COLUMN idle_expires_at,
    DROP COLUMN dpop_jkt,
    DROP COLUMN app_password_id,
    DROP COLUMN credentials_checked_at,
    DROP COLUMN trusted_at,
    DROP COLUMN paired_by,
    DROP COLUMN pw_marker,
    DROP COLUMN client_name,
    DROP COLUMN client_software_id,
    DROP COLUMN client_hash,
    DROP COLUMN device_name,
    DROP COLUMN device_platform,
    DROP COLUMN user_agent,
    DROP COLUMN created_ip,
    DROP COLUMN last_seen_ip,
    DROP COLUMN revoked_reason,
    DROP COLUMN wipe,
    DROP COLUMN wipe_signaled_at,
    DROP COLUMN hook_done_at,
    DROP COLUMN notice_state,
    ALTER COLUMN issuer SET NOT NULL,
    ALTER COLUMN absolute_expires_at SET NOT NULL,
    ALTER COLUMN account_id SET NOT NULL;

ALTER INDEX sessions_account_live RENAME TO delegated_sessions_account_live;
ALTER TABLE sessions RENAME CONSTRAINT sessions_token_hash_key TO delegated_sessions_token_hash_key;
ALTER TABLE sessions RENAME CONSTRAINT sessions_pkey TO delegated_sessions_pkey;
ALTER SEQUENCE sessions_id_seq RENAME TO delegated_sessions_id_seq;
ALTER TABLE sessions RENAME TO delegated_sessions;
ALTER TABLE delegated_sessions
    ADD CONSTRAINT delegated_sessions_account_id_fkey
        FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE;

COMMENT ON TABLE delegated_sessions IS
    'Delegated sign-in sessions (M2). token_hash is SHA-256 of the opaque '
    'mds1_ token; the token itself is never stored. Revocation and expiry are '
    'checked on every request — see internal/jmaphttp/delegated.go.';

-- +goose StatementEnd
