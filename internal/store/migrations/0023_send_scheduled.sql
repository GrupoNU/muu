-- Muu — migration 0023: a submission says whether it has a date.
--
-- The draft of a message with a date stays in Drafts until it is sent, and is
-- taken away then. Which ones have a date was deduced from how far the release was
-- from the creation, and a retry moves the release: an ordinary message that needed
-- one passed for a message with a date. From here on it is written down once, when
-- the submission is made, which is when the two say it right.
--
-- What is still waiting is told apart one last time by the old rule. Nobody loses
-- by its mistake: only what is in Drafts is ever taken away.
--
-- The column takes no rewrite of the table.

-- +goose Up
-- +goose StatementBegin

ALTER TABLE intents ADD COLUMN scheduled boolean NOT NULL DEFAULT false;

UPDATE intents SET scheduled = true
 WHERE kind = 'send' AND state IN ('queued', 'in_flight')
   AND not_before > created_at + interval '30 seconds';

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

ALTER TABLE intents DROP COLUMN scheduled;

-- +goose StatementEnd
