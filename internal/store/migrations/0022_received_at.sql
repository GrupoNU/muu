-- Muu — migration 0022: lists go by the date a message arrived.
--
-- RFC 8621 has one receivedAt, the internal date of IMAP. Email/get answered it,
-- and everything else — the order of a list, "before", "after", the order of a
-- conversation — went by messages.date, which is the Date header: what the sender
-- wrote. A message from a computer with the wrong year stayed on top of the list,
-- and a client that walked by date missed messages.
--
-- From here on both are the expression that Email/get answers:
--
--     COALESCE(internal_date, date)
--
-- It is an index on the expression, and not a column, because a column would have
-- to be written into every message, with its text and its two GIN indexes: minutes
-- for a large store, while nobody can read their mail. The queries have to spell
-- it like this, character for character (internal/store/search.go), and the plan
-- tests notice when one does not.
--
-- The statistics are because PostgreSQL knows nothing of an expression until it
-- analyzes the whole table, which here takes minutes too (0002, tsv). These are of
-- two columns.

-- +goose Up
-- +goose StatementBegin

CREATE INDEX messages_acct_received ON messages (account_id, (COALESCE(internal_date, date)) DESC);
DROP INDEX messages_acct_date;

CREATE STATISTICS messages_received ON (COALESCE(internal_date, date)) FROM messages;
ANALYZE messages (internal_date, date);

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP STATISTICS messages_received;
CREATE INDEX messages_acct_date ON messages (account_id, date DESC);
DROP INDEX messages_acct_received;

-- +goose StatementEnd
