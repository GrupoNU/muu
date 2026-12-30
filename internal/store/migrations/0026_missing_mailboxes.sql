-- Muu — migration 0026: when a folder was first not on the server.
--
-- A folder that another program deleted stayed here for ever, with its mail. It
-- is removed when it is still not there some minutes later (internal/sync,
-- missing.go), and in between has to be written down: a restart is not a reason
-- to begin again.
--
-- A server that lost sight of its mail says the same of every folder, and makes a
-- new INBOX. So each folder also keeps with which INBOX it was last seen.

-- +goose Up
-- +goose StatementBegin
ALTER TABLE mailboxes
    ADD COLUMN missing_since timestamptz,
    ADD COLUMN seen_with     bigint;

COMMENT ON COLUMN mailboxes.missing_since IS
    'When a whole LIST of the server first came without this folder. NULL once it is there again.';
COMMENT ON COLUMN mailboxes.seen_with IS
    'The UIDVALIDITY of the INBOX in the last LIST that had this folder.';

UPDATE mailboxes m SET seen_with = i.uidvalidity
  FROM mailboxes i WHERE i.account_id = m.account_id AND upper(i.name) = 'INBOX';
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
ALTER TABLE mailboxes DROP COLUMN seen_with, DROP COLUMN missing_since;
-- +goose StatementEnd
