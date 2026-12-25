-- Muu — migration 0020: an email is sent once.
--
-- Each submission of an email is one send. A client that repeats a request whose
-- answer it lost asks first whether it arrived, but two requests handled at the
-- same moment both hear "no". From here on the database decides: of the
-- submissions of one email, at most one is alive (waiting or being sent) or was
-- sent. One that was canceled, or that the mail server refused, does not count:
-- the email never left, and can be submitted again.
--
-- A database that already holds two of them is not refused, which would leave
-- the installation without mail at the next start, and nothing of what it says
-- is changed: what was sent, was, and what was waiting still goes out, as it was
-- accepted. The extra ones are marked as `repeated` and stay out of the index;
-- the one that counts is one that was sent, if there is, or else the first.
--
-- The column takes no rewrite of the table. The index is built while the daemon
-- starts, over the submissions only.

-- +goose Up
-- +goose StatementBegin

ALTER TABLE intents ADD COLUMN repeated boolean NOT NULL DEFAULT false;

UPDATE intents SET repeated = true
  FROM (SELECT id, row_number() OVER (PARTITION BY account_id, email_id
                                      ORDER BY (accepted_at IS NOT NULL OR state = 'done') DESC, id) AS place
          FROM intents
         WHERE kind = 'send' AND email_id IS NOT NULL
           AND (accepted_at IS NOT NULL OR state IN ('queued', 'in_flight', 'done'))) AS counted
 WHERE intents.id = counted.id AND counted.place > 1;

CREATE UNIQUE INDEX intents_send_once ON intents (account_id, email_id)
    WHERE kind = 'send' AND NOT repeated
      AND (accepted_at IS NOT NULL OR state IN ('queued', 'in_flight', 'done'));

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP INDEX intents_send_once;
ALTER TABLE intents DROP COLUMN repeated;

-- +goose StatementEnd
