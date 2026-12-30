-- Muu — migration 0027: one spelling for each keyword.
--
-- A keyword is the same whatever its capitals (RFC 3501 §2.3.2, RFC 8621 §4.1.1),
-- and the server says them in lower case. What Muu wrote was stored like that, and
-- what a mail filter or another program put, as they wrote it: nothing found those
-- messages by their label.
--
-- The collation names its rules, because lower() with the one of the database may
-- know nothing outside ASCII.

-- +goose Up
-- +goose StatementBegin
UPDATE message_state s
   SET keywords = (SELECT array_agg(DISTINCT lower(k COLLATE pg_c_utf8)) FROM unnest(s.keywords) k)
 WHERE s.keywords <> '{}'
   AND EXISTS (SELECT 1 FROM unnest(s.keywords) k WHERE k <> lower(k COLLATE pg_c_utf8));
-- +goose StatementEnd

-- +goose Down
-- How they were written is not known any more, and means nothing.
SELECT 1;
