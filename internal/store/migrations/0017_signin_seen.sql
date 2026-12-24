-- Muu — migration 0017: app passwords seen at sign-in
-- (docs/specs/L2-device-sessions.md §5.19, §5.21).
--
-- Muu tells an app password from the mailbox password by comparing what was
-- typed with the hashes Mailcow lists. A DELETED app password is no longer
-- listed, but Dovecot can go on accepting it: from its cache for five minutes,
-- and from an EXPIRED cache entry, of any age, while its password backend
-- fails. Without a memory that secret would pass for the mailbox password and
-- get everything the mailbox password gets. So a secret once identified as an
-- app password is remembered as one.
--
-- WHAT IS STORED: HMAC-SHA256 under a key derived from the master key
-- (label "signin-seen-v1"), over the account and the secret. Never the
-- secret, never Mailcow's hash. Without the master key a row says nothing and
-- cannot be tested against a guess.
--
-- ROTATING THE MASTER KEY changes the derived key, so the rows written before
-- match nothing afterwards and simply expire. The memory starts empty, as on
-- a new installation, and refills as people sign in.
--
-- COST: a new, empty table.

-- +goose Up
-- +goose StatementBegin

CREATE TABLE signin_seen (
    -- Deleting the account forgets its secrets.
    account_id      bigint NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    secret_mac      bytea  NOT NULL,
    -- Mailcow's id, for the log and to find the row again when its hash cannot
    -- be verified. Not a reference: it outlives the app password on purpose.
    app_password_id bigint NOT NULL,
    -- What it could do when it was last FOUND in the list: IMAP, SMTP and
    -- Sieve, and active. Its absence from a list never changes this; that is
    -- what unlisted_since is for.
    sufficient      boolean NOT NULL,
    first_seen_at   timestamptz NOT NULL,
    -- Renewed by every sign-in with it. The purge reads this one.
    last_seen_at    timestamptz NOT NULL,
    -- The first sign-in with it after it left the list; NULL while listed.
    -- Informative: no amount of time makes the secret trusted again, because
    -- Dovecot's fallback to expired entries has no age limit. An operator
    -- forgets it (muuctl signin forget).
    unlisted_since  timestamptz,
    PRIMARY KEY (account_id, secret_mac)
);

-- The hourly purge of what nobody has typed for MUU_SIGNIN_SEEN_TTL.
CREATE INDEX signin_seen_last_seen_at_idx ON signin_seen (last_seen_at);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TABLE signin_seen;

-- +goose StatementEnd
