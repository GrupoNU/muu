-- Muu — migration 0021: exact changes (docs/specs/L2-exact-changes.md).
--
-- The cursor of /changes was a date, and now() is when a transaction BEGAN: a
-- page could cut a transaction in two, and one that ended late was never told.
-- From here on each change has a number, given under a lock that lasts until the
-- commit, so that the numbers of an account become visible in order.
--
-- # Triggers, and not the callers
--
-- A writer that forgets its number loses a change in silence, and no test of
-- that writer would notice. These cannot be forgotten, psql included. What the
-- callers do is the ORDER of the locks: whoever writes mail calls
-- muu_lock_changes() first (internal/store/changes.go), and so two of them never
-- wait for each other. One that does not is still exact, and may be the victim
-- of a deadlock.
--
-- # What it costs to apply
--
-- No row of mail is rewritten. The columns have a constant default, which
-- PostgreSQL keeps in the catalog; the new tables are empty, and the index of
-- message_state is partial and begins empty. What is there has the number 0:
-- before everything.

-- +goose Up
-- +goose StatementBegin

-- ---------------------------------------------------------------------------
-- The numbers.
-- ---------------------------------------------------------------------------

-- fillfactor: the row is updated by every transaction, and room in its own page
-- is what keeps that cheap.
CREATE TABLE change_counters (
    account_id bigint NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    kind       text   NOT NULL CHECK (kind IN ('mail', 'submission', 'identity', 'prefs')),
    seq        bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (account_id, kind)
) WITH (fillfactor = 20);

INSERT INTO change_counters (account_id, kind)
SELECT a.id, k FROM accounts a, unnest(ARRAY['mail', 'submission', 'identity', 'prefs']) AS k;

COMMENT ON TABLE change_counters IS
    'The last number given to a change of an account. Its row is locked from the first change of a transaction to the commit, so the numbers become visible in order.';

-- One number for each transaction. It is remembered in a setting that lasts as
-- long as the transaction, and that a savepoint undoes together with the lock.
CREATE FUNCTION muu_change(p_account bigint, p_kind text) RETURNS bigint
LANGUAGE plpgsql AS $$
DECLARE
    slot text := 'muu.change_' || p_kind;
    held text := current_setting(slot, true);
    s    bigint;
BEGIN
    IF split_part(held, ':', 1) = p_account::text THEN
        RETURN split_part(held, ':', 2)::bigint;
    END IF;
    -- The account before its counter, as whoever deletes it does.
    PERFORM 1 FROM accounts WHERE id = p_account FOR KEY SHARE;
    UPDATE change_counters SET seq = seq + 1
     WHERE account_id = p_account AND kind = p_kind
    RETURNING seq INTO s;
    IF s IS NULL THEN
        RAISE EXCEPTION 'account % has no counter of % changes', p_account, p_kind;
    END IF;
    PERFORM set_config(slot, p_account || ':' || s, true);
    RETURN s;
END;
$$;

-- The lock without a number, for who is about to lock rows as well.
CREATE FUNCTION muu_lock_changes(p_account bigint) RETURNS void
LANGUAGE sql AS $$
    SELECT 1 FROM accounts WHERE id = p_account FOR KEY SHARE;
    SELECT 1 FROM change_counters WHERE account_id = p_account AND kind = 'mail' FOR NO KEY UPDATE;
$$;

-- +goose StatementEnd

-- +goose StatementBegin
-- ---------------------------------------------------------------------------
-- What changed: the objects that have a row of their own, and stay in it when
-- they die.
-- ---------------------------------------------------------------------------
ALTER TABLE message_state ADD COLUMN created_seq bigint NOT NULL DEFAULT 0,
                          ADD COLUMN changed_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE intents       ADD COLUMN created_seq bigint NOT NULL DEFAULT 0,
                          ADD COLUMN changed_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE identities    ADD COLUMN created_seq bigint NOT NULL DEFAULT 0,
                          ADD COLUMN changed_seq bigint NOT NULL DEFAULT 0;
ALTER TABLE account_prefs ADD COLUMN created_seq bigint NOT NULL DEFAULT 0,
                          ADD COLUMN changed_seq bigint NOT NULL DEFAULT 0;

-- Partial, so that over a full store they are born empty.
CREATE INDEX message_state_changed ON message_state (account_id, changed_seq, message_id)
    WHERE changed_seq > 0;
CREATE INDEX intents_send_numbered ON intents (account_id, changed_seq, id)
    WHERE kind = 'send' AND changed_seq > 0;
-- "What was sent of this email", asked for each one that is deleted or threaded.
CREATE INDEX intents_send_email ON intents (account_id, email_id) WHERE kind = 'send';

-- The dates are not a cursor any more, and each of these cost a write per change.
DROP INDEX message_state_acct_updated;
DROP INDEX intents_send_changed;
DROP INDEX threads_account_updated;

-- ---------------------------------------------------------------------------
-- What changed: folders and conversations, which outlive their rows here. One
-- that is not in the table has not changed since this migration.
-- ---------------------------------------------------------------------------
CREATE TABLE mailbox_changes (
    account_id  bigint  NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    mailbox_id  bigint  NOT NULL,
    created_seq bigint  NOT NULL DEFAULT 0,
    -- The last change of any kind, and the last of something other than the four
    -- counts: RFC 8621 §2.2 asks for the difference.
    changed_seq bigint  NOT NULL,
    row_seq     bigint  NOT NULL DEFAULT 0,
    destroyed   boolean NOT NULL DEFAULT false,
    PRIMARY KEY (account_id, mailbox_id)
) WITH (fillfactor = 50);

CREATE TABLE thread_changes (
    account_id  bigint NOT NULL REFERENCES accounts (id) ON DELETE CASCADE,
    thread_id   bigint NOT NULL,
    created_seq bigint NOT NULL DEFAULT 0,
    changed_seq bigint NOT NULL,
    PRIMARY KEY (account_id, thread_id)
);
CREATE INDEX thread_changes_feed ON thread_changes (account_id, changed_seq, thread_id);

COMMENT ON TABLE mailbox_changes IS
    'The last change of each folder, for Mailbox/changes. Outlives the folder.';
COMMENT ON TABLE thread_changes IS
    'The last change of each conversation (messages.thread_id), for Thread/changes. One without live messages is destroyed.';

-- +goose StatementEnd

-- +goose StatementBegin
-- ---------------------------------------------------------------------------
-- Messages. They change their folder, and sometimes their conversation, with
-- them.
--
-- The trigger functions keep their plans. The database plans every statement
-- again (0001, for the searches), and here that was nine tenths of the time: each
-- of these looks for one row by its key, and has only one plan.
-- ---------------------------------------------------------------------------
CREATE FUNCTION muu_folder_counted(p_account bigint, p_mailbox bigint, s bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    -- Most of the time another message of the same transaction was here before.
    PERFORM 1 FROM mailbox_changes
      WHERE account_id = p_account AND mailbox_id = p_mailbox AND changed_seq = s;
    IF NOT FOUND THEN
        INSERT INTO mailbox_changes (account_id, mailbox_id, changed_seq)
        VALUES (p_account, p_mailbox, s)
        ON CONFLICT (account_id, mailbox_id) DO UPDATE SET changed_seq = s;
    END IF;
END;
$$;

CREATE FUNCTION muu_thread_touched(p_account bigint, p_thread bigint, s bigint, born boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO thread_changes (account_id, thread_id, created_seq, changed_seq)
    VALUES (p_account, p_thread, CASE WHEN born THEN s ELSE 0 END, s)
    ON CONFLICT (account_id, thread_id) DO UPDATE SET changed_seq = s
     WHERE thread_changes.changed_seq <> s;
END;
$$;

-- An EmailSubmission says the threadId of its email, or null without one.
CREATE FUNCTION muu_submission_touched(p_account bigint, p_message bigint) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
    UPDATE intents SET updated_at = clock_timestamp()
     WHERE account_id = p_account AND kind = 'send' AND email_id = p_message;
END;
$$;

CREATE FUNCTION muu_message_changed() RETURNS trigger
LANGUAGE plpgsql SET plan_cache_mode = force_generic_plan AS $$
DECLARE
    s bigint := muu_change(NEW.account_id, 'mail');
    t bigint;
BEGIN
    NEW.changed_seq := s;
    IF TG_OP = 'INSERT' THEN
        NEW.created_seq := s;
    ELSIF NEW.mailbox_id <> OLD.mailbox_id THEN
        PERFORM muu_folder_counted(NEW.account_id, OLD.mailbox_id, s);
    END IF;
    IF TG_OP = 'UPDATE' AND OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
        -- Taken for dead, and it was only moved (Store.MoveMessages). To a client
        -- that was told so it is a new one.
        NEW.created_seq := s;
    END IF;
    IF TG_OP = 'INSERT' OR NEW.mailbox_id <> OLD.mailbox_id THEN
        -- In place of a foreign key, that would take the marks of the dead away
        -- with their folder. Whoever deletes a folder holds the same lock.
        PERFORM 1 FROM mailboxes WHERE id = NEW.mailbox_id;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'there is no mailbox %', NEW.mailbox_id USING ERRCODE = 'foreign_key_violation';
        END IF;
    END IF;
    PERFORM muu_folder_counted(NEW.account_id, NEW.mailbox_id, s);
    IF TG_OP = 'INSERT' OR NEW.deleted_at IS DISTINCT FROM OLD.deleted_at THEN
        SELECT thread_id INTO t FROM messages WHERE id = NEW.message_id;
        PERFORM muu_thread_touched(NEW.account_id, t, s, TG_OP = 'INSERT' AND t = NEW.message_id);
        IF TG_OP = 'UPDATE' THEN
            PERFORM muu_submission_touched(NEW.account_id, NEW.message_id);
        END IF;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER message_state_born BEFORE INSERT ON message_state
    FOR EACH ROW EXECUTE FUNCTION muu_message_changed();

-- What a client sees. A new UID, or what the sync engine notes for itself, is
-- not a change; whoever moves updated_at says that something is.
CREATE TRIGGER message_state_changed BEFORE UPDATE ON message_state
    FOR EACH ROW WHEN (
        OLD.flags IS DISTINCT FROM NEW.flags OR OLD.keywords IS DISTINCT FROM NEW.keywords OR
        OLD.mailbox_id IS DISTINCT FROM NEW.mailbox_id OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR
        OLD.updated_at IS DISTINCT FROM NEW.updated_at)
    EXECUTE FUNCTION muu_message_changed();

-- A message that changes its conversation is a change of the message and of both
-- conversations. Deferred: threading takes a while, and the lock would last as
-- long.
CREATE FUNCTION muu_thread_changed() RETURNS trigger
LANGUAGE plpgsql SET plan_cache_mode = force_generic_plan AS $$
DECLARE
    s bigint := muu_change(NEW.account_id, 'mail');
BEGIN
    UPDATE message_state SET updated_at = clock_timestamp() WHERE message_id = NEW.id;
    PERFORM muu_thread_touched(NEW.account_id, OLD.thread_id, s, false);
    PERFORM muu_thread_touched(NEW.account_id, NEW.thread_id, s, false);
    PERFORM muu_submission_touched(NEW.account_id, NEW.id);
    RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER messages_thread_changed AFTER UPDATE OF thread_id ON messages
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW WHEN (OLD.thread_id IS DISTINCT FROM NEW.thread_id)
    EXECUTE FUNCTION muu_thread_changed();

-- +goose StatementEnd

-- +goose StatementBegin
-- ---------------------------------------------------------------------------
-- Folders.
-- ---------------------------------------------------------------------------
ALTER TABLE message_state DROP CONSTRAINT message_state_mailbox_id_fkey;

CREATE FUNCTION muu_mailbox_changed() RETURNS trigger
LANGUAGE plpgsql SET plan_cache_mode = force_generic_plan AS $$
DECLARE
    s bigint;
BEGIN
    IF TG_OP = 'DELETE' THEN
        -- An account that goes takes everything with it, and nobody is left to
        -- be told.
        PERFORM 1 FROM accounts WHERE id = OLD.account_id;
        IF NOT FOUND THEN
            RETURN OLD;
        END IF;
        s := muu_change(OLD.account_id, 'mail');
        UPDATE message_state SET deleted_at = now(), updated_at = now()
         WHERE mailbox_id = OLD.id AND deleted_at IS NULL;
        INSERT INTO mailbox_changes (account_id, mailbox_id, changed_seq, row_seq, destroyed)
        VALUES (OLD.account_id, OLD.id, s, s, true)
        ON CONFLICT (account_id, mailbox_id) DO UPDATE SET changed_seq = s, row_seq = s, destroyed = true;
        RETURN OLD;
    END IF;
    s := muu_change(NEW.account_id, 'mail');
    INSERT INTO mailbox_changes (account_id, mailbox_id, created_seq, changed_seq, row_seq)
    VALUES (NEW.account_id, NEW.id, CASE WHEN TG_OP = 'INSERT' THEN s ELSE 0 END, s, s)
    ON CONFLICT (account_id, mailbox_id) DO UPDATE SET changed_seq = s, row_seq = s;
    RETURN NULL;
END;
$$;

-- AFTER: a BEFORE INSERT also runs for the upsert of each LIST, that inserts
-- nothing.
CREATE TRIGGER mailboxes_born AFTER INSERT ON mailboxes
    FOR EACH ROW EXECUTE FUNCTION muu_mailbox_changed();
CREATE TRIGGER mailboxes_changed AFTER UPDATE ON mailboxes
    FOR EACH ROW WHEN (
        (OLD.name, OLD.delimiter, OLD.role, OLD.subscribed, OLD.selectable) IS DISTINCT FROM
        (NEW.name, NEW.delimiter, NEW.role, NEW.subscribed, NEW.selectable))
    EXECUTE FUNCTION muu_mailbox_changed();
CREATE TRIGGER mailboxes_gone BEFORE DELETE ON mailboxes
    FOR EACH ROW EXECUTE FUNCTION muu_mailbox_changed();

-- ---------------------------------------------------------------------------
-- Submissions, identities and preferences: each is a row and nothing else.
-- ---------------------------------------------------------------------------
CREATE FUNCTION muu_row_changed() RETURNS trigger
LANGUAGE plpgsql SET plan_cache_mode = force_generic_plan AS $$
BEGIN
    NEW.changed_seq := muu_change(NEW.account_id, TG_ARGV[0]);
    IF TG_OP = 'INSERT' THEN
        NEW.created_seq := NEW.changed_seq;
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER intents_send_numbered BEFORE INSERT OR UPDATE ON intents
    FOR EACH ROW WHEN (NEW.kind = 'send') EXECUTE FUNCTION muu_row_changed('submission');
CREATE TRIGGER identities_numbered BEFORE INSERT OR UPDATE ON identities
    FOR EACH ROW EXECUTE FUNCTION muu_row_changed('identity');
CREATE TRIGGER account_prefs_numbered BEFORE INSERT OR UPDATE ON account_prefs
    FOR EACH ROW EXECUTE FUNCTION muu_row_changed('prefs');

-- +goose StatementEnd

-- +goose StatementBegin
-- ---------------------------------------------------------------------------
-- The epoch (§6 of the spec).
-- ---------------------------------------------------------------------------
CREATE TABLE store_epoch (
    only_one         boolean     PRIMARY KEY DEFAULT true CHECK (only_one),
    epoch            text        NOT NULL,
    renewals         bigint      NOT NULL DEFAULT 0,
    renewed_at       timestamptz NOT NULL DEFAULT now(),
    -- Who the database was when the epoch began (muu_store_identity).
    identity         text        NOT NULL,
    -- Only grows, so that a copy from before an account was made can be told
    -- from an account that was deleted.
    accounts_created bigint      NOT NULL DEFAULT 0
);

COMMENT ON TABLE store_epoch IS
    'One row. The epoch goes in every JMAP state; a store that was restored or moved gets another. After putting back a copy of the disk: SELECT muu_renew_epoch();';

-- The cluster, its timeline, this database and one of its tables. A dump makes
-- other tables, wherever it is restored; recovery to a point in time begins
-- another timeline. A copy of the disk is the same in all of them.
CREATE FUNCTION muu_store_identity() RETURNS text
LANGUAGE sql AS $$
    SELECT concat_ws('/',
        (SELECT system_identifier FROM pg_control_system()),
        substr(pg_walfile_name(pg_current_wal_lsn()), 1, 8),
        (SELECT oid FROM pg_database WHERE datname = current_database()),
        'change_counters'::regclass::oid);
$$;

-- A new epoch, and ids that were never given: the counters move to a number that
-- only the clock can reach. p_above is how many times the store is known to have
-- been renewed, and p_was the epoch that is being replaced: if somebody did it
-- first, theirs stays. By hand neither is needed.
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
    -- Everything whose number a client gets to see.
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

SELECT muu_renew_epoch();
UPDATE store_epoch SET accounts_created = (SELECT count(*) FROM accounts);

CREATE FUNCTION muu_account_born() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO change_counters (account_id, kind)
    SELECT NEW.id, k FROM unnest(ARRAY['mail', 'submission', 'identity', 'prefs']) AS k;
    UPDATE store_epoch SET accounts_created = accounts_created + 1;
    RETURN NULL;
END;
$$;

CREATE TRIGGER accounts_born AFTER INSERT ON accounts
    FOR EACH ROW EXECUTE FUNCTION muu_account_born();

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TRIGGER accounts_born ON accounts;
DROP TRIGGER account_prefs_numbered ON account_prefs;
DROP TRIGGER identities_numbered ON identities;
DROP TRIGGER intents_send_numbered ON intents;
DROP TRIGGER mailboxes_gone ON mailboxes;
DROP TRIGGER mailboxes_changed ON mailboxes;
DROP TRIGGER mailboxes_born ON mailboxes;
DROP TRIGGER messages_thread_changed ON messages;
DROP TRIGGER message_state_changed ON message_state;
DROP TRIGGER message_state_born ON message_state;

DROP FUNCTION muu_account_born, muu_row_changed, muu_mailbox_changed, muu_thread_changed,
              muu_message_changed, muu_submission_touched, muu_thread_touched, muu_folder_counted,
              muu_renew_epoch, muu_store_identity, muu_lock_changes, muu_change;

DROP TABLE store_epoch, thread_changes, mailbox_changes, change_counters;

-- What stayed of folders that are gone goes the way it did before.
DELETE FROM message_state ms
 WHERE NOT EXISTS (SELECT 1 FROM mailboxes mb WHERE mb.id = ms.mailbox_id);
ALTER TABLE message_state ADD CONSTRAINT message_state_mailbox_id_fkey
    FOREIGN KEY (mailbox_id) REFERENCES mailboxes (id) ON DELETE CASCADE;

DROP INDEX intents_send_email;
DROP INDEX intents_send_numbered;
DROP INDEX message_state_changed;
ALTER TABLE account_prefs DROP COLUMN created_seq, DROP COLUMN changed_seq;
ALTER TABLE identities    DROP COLUMN created_seq, DROP COLUMN changed_seq;
ALTER TABLE intents       DROP COLUMN created_seq, DROP COLUMN changed_seq;
ALTER TABLE message_state DROP COLUMN created_seq, DROP COLUMN changed_seq;

CREATE INDEX message_state_acct_updated ON message_state (account_id, updated_at);
CREATE INDEX intents_send_changed ON intents (account_id, updated_at, id) WHERE kind = 'send';
CREATE INDEX threads_account_updated ON threads (account_id, updated_at, id);

-- +goose StatementEnd
