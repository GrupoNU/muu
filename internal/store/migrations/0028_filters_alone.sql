-- Muu — migration 0028: "starred" and "with an attachment" over a whole account.
--
-- Email/query refused a filter with no folder and no words, because nothing but a
-- walk over the account answered it. "Unread" had a partial index since 0002; these
-- two are the same for the other filters that people use alone (internal/store,
-- alone.go, says how they are used).
--
-- Both are small, because they only have what somebody would look for, and neither
-- makes a flag change dearer: `flags` is in message_state_cover already, so such an
-- update was never heap-only.
--
-- Measured with PostgreSQL 17.12 and 420,000 messages of four accounts, one page of
-- 50 conversations out of a window of 1,000, the account of 200,000:
--
--                             before      after
--   with an attachment         15 ms      10 ms
--   ... in one that has ten   (walk)     0.6 ms
--   starred (400)             168 ms       6 ms
--   unread (1,735)            108 ms      10 ms
--   unread, all of 100,000    940 ms       8 ms
--
-- 1.9 MB and 16 kB.

-- +goose Up
-- +goose StatementBegin
CREATE INDEX messages_acct_attachments ON messages (account_id, (COALESCE(internal_date, date)) DESC)
    WHERE has_attachments;
CREATE INDEX message_state_flagged ON message_state (account_id)
    WHERE (flags & 4) = 4 AND deleted_at IS NULL;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
DROP INDEX message_state_flagged;
DROP INDEX messages_acct_attachments;
-- +goose StatementEnd
