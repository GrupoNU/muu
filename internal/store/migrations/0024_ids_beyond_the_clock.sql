-- Muu — migration 0024: no id is given twice, whatever the clock says.
--
-- A renewal of the epoch moved the id counters to a number that only the clock
-- could reach, and left them where they were if they were beyond it. A clock that
-- is behind the one of the last renewal (a new machine, one that was corrected)
-- left them at what the backup said, and the ids given after the backup were given
-- again.
--
-- From here on they always move: beyond the clock, beyond where they are, and
-- beyond the last id that muud wrote down outside of the database
-- (internal/epoch). The clock is not the only net any more.

-- +goose Up
-- +goose StatementBegin

-- The counters of everything whose number a client gets to see.
CREATE FUNCTION muu_id_counters() RETURNS SETOF text
LANGUAGE sql AS $$
    SELECT pg_get_serial_sequence(t, 'id')
      FROM unnest(ARRAY['accounts', 'mailboxes', 'messages', 'threads', 'identities', 'intents',
                        'sieve_scripts', 'forwarding_addresses', 'sessions', 'push_subscriptions']) AS t;
$$;

-- The highest number any of them has reached.
CREATE FUNCTION muu_last_id() RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
    q      text;
    given  bigint;
    result bigint := 0;
BEGIN
    FOR q IN SELECT muu_id_counters() LOOP
        EXECUTE 'SELECT last_value FROM ' || q INTO given;
        result := greatest(result, given);
    END LOOP;
    RETURN result;
END;
$$;

DROP FUNCTION muu_renew_epoch(bigint, text);

-- As in 0021, and p_last_id is the last id that is known to have been given. What
-- was given after it was written down is less than a million ids.
CREATE FUNCTION muu_renew_epoch(p_above bigint DEFAULT 0, p_was text DEFAULT NULL, p_last_id bigint DEFAULT 0) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    margin constant bigint := 1 << 20;
    -- JavaScript counts up to 2^53. A number near it is not one of ours.
    most   constant bigint := (1::bigint << 53) - (1::bigint << 40);
    fresh  text := substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);
    base   bigint;
    q      text;
BEGIN
    SELECT epoch INTO q FROM store_epoch FOR UPDATE;
    IF q <> p_was THEN
        RETURN q;
    END IF;
    INSERT INTO store_epoch (epoch, identity) VALUES (fresh, muu_store_identity())
    ON CONFLICT (only_one) DO UPDATE
       SET epoch = EXCLUDED.epoch, identity = EXCLUDED.identity, renewed_at = clock_timestamp(),
           renewals = greatest(store_epoch.renewals, p_above) + 1;
    IF p_last_id > most THEN
        p_last_id := 0;
    END IF;
    base := greatest(extract(epoch FROM clock_timestamp())::bigint << 20,
                     muu_last_id() + margin, p_last_id + margin);
    FOR q IN SELECT muu_id_counters() LOOP
        PERFORM setval(q, base, false);
    END LOOP;
    RETURN fresh;
END;
$$;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP FUNCTION muu_renew_epoch(bigint, text, bigint);
DROP FUNCTION muu_last_id();
DROP FUNCTION muu_id_counters();

CREATE FUNCTION muu_renew_epoch(p_above bigint DEFAULT 0, p_was text DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    fresh text := substr(replace(gen_random_uuid()::text, '-', ''), 1, 12);
    base  bigint := extract(epoch FROM clock_timestamp())::bigint << 20;
    t     text;
    q     text;
    given bigint;
BEGIN
    SELECT epoch INTO q FROM store_epoch FOR UPDATE;
    IF q <> p_was THEN
        RETURN q;
    END IF;
    INSERT INTO store_epoch (epoch, identity) VALUES (fresh, muu_store_identity())
    ON CONFLICT (only_one) DO UPDATE
       SET epoch = EXCLUDED.epoch, identity = EXCLUDED.identity, renewed_at = clock_timestamp(),
           renewals = greatest(store_epoch.renewals, p_above) + 1;
    FOREACH t IN ARRAY ARRAY['accounts', 'mailboxes', 'messages', 'threads', 'identities', 'intents',
                             'sieve_scripts', 'forwarding_addresses', 'sessions', 'push_subscriptions'] LOOP
        q := pg_get_serial_sequence(t, 'id');
        EXECUTE 'SELECT last_value FROM ' || q INTO given;
        IF given < base THEN
            PERFORM setval(q, base, false);
        END IF;
    END LOOP;
    RETURN fresh;
END;
$$;

-- +goose StatementEnd
