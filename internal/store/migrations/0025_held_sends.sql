-- Muu — migration 0025: what may have left already does not leave by itself.
--
-- A submission that was waiting when a backup was made comes back with it, also if
-- it was sent since. Nothing in the database says so, and the outbox sent it again.
--
-- A renewal of the epoch is when Muu knows that the store went back. It holds every
-- submission that had not left, and Store.ResolveHeldSends lets go of those it can
-- tell about, once the folders were read again from the mail server. The rest wait
-- for their owner, who can still cancel them: sending twice cannot be undone.

-- +goose Up
-- +goose StatementBegin

ALTER TABLE intents
    ADD COLUMN held_since     timestamptz,
    ADD COLUMN held_undecided boolean NOT NULL DEFAULT false,
    ADD COLUMN restored_at    timestamptz;

COMMENT ON COLUMN intents.held_since IS
    'When the epoch was renewed over a submission that had not left. The outbox does not send it until this is null again.';
COMMENT ON COLUMN intents.restored_at IS
    'When it was let go because its date had not come. A cancellation of after the backup was lost with it.';

CREATE INDEX intents_send_held ON intents (account_id)
    WHERE kind = 'send' AND held_since IS NOT NULL AND NOT held_undecided;

DROP FUNCTION muu_renew_epoch(bigint, text, bigint);

-- As in 0024, and it holds what waits to be sent.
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
    -- One that was accepted is not sent again: what is left of it goes on.
    UPDATE intents
       SET held_since = clock_timestamp(), held_undecided = false, state = 'queued', updated_at = clock_timestamp()
     WHERE kind = 'send' AND state IN ('queued', 'in_flight') AND accepted_at IS NULL;
    RETURN fresh;
END;
$$;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

-- Without the column nothing holds them, and an older outbox would send them now.
UPDATE intents SET state = 'canceled', canceled_at = now()
 WHERE kind = 'send' AND state = 'queued' AND held_since IS NOT NULL AND accepted_at IS NULL;

DROP FUNCTION muu_renew_epoch(bigint, text, bigint);
CREATE FUNCTION muu_renew_epoch(p_above bigint DEFAULT 0, p_was text DEFAULT NULL, p_last_id bigint DEFAULT 0) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    margin constant bigint := 1 << 20;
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

DROP INDEX intents_send_held;
ALTER TABLE intents DROP COLUMN restored_at, DROP COLUMN held_undecided, DROP COLUMN held_since;

-- +goose StatementEnd
