package store

import (
	"context"
	"fmt"
	"strings"
)

// What `muuctl submission` needs, which acts for no account.

// SendIntentByID reads one submission of any account.
func (s *Store) SendIntentByID(ctx context.Context, id int64) (SendIntent, error) {
	return s.getAnySendIntent(ctx, id)
}

// AcceptanceIsMissing tells whether a submission can be one that left without its
// acceptance being written down: it is being sent, and nothing says how it went.
// One that never left looks the same after a crash.
func (s SendIntent) AcceptanceIsMissing() bool {
	return s.State == IntentInFlight && !s.Accepted()
}

// RecordAcceptance writes down by hand that the mail server took a submission, and
// tells whether it did: only for one whose acceptance is missing.
func (s *Store) RecordAcceptance(ctx context.Context, id int64) (bool, error) {
	tag, err := s.pool.Exec(ctx, `
		UPDATE intents SET accepted_at = now(), accepted_reply = 'recorded by hand', last_error = NULL, updated_at = now()
		 WHERE id = $1 AND kind = 'send' AND state = 'in_flight' AND accepted_at IS NULL`, id)
	if err != nil {
		return false, fmt.Errorf("recording the acceptance of send intent %d: %w", id, err)
	}
	return tag.RowsAffected() == 1, nil
}

// UnnamedProgram stands for the ones that do not say who they are.
const UnnamedProgram = "?"

// OtherPrograms names whoever else is connected to this database, by what they say
// of themselves (Config.ApplicationName). known is false when the connection string
// gives every program the same name, and then nobody can be told apart.
func (s *Store) OtherPrograms(ctx context.Context, own string) (names []string, known bool, err error) {
	var me, others string
	err = s.pool.QueryRow(ctx, `
		SELECT current_setting('application_name'),
		       coalesce((SELECT string_agg(DISTINCT coalesce(nullif(application_name, ''), '?'), E'\n')
		                   FROM pg_stat_activity
		                  WHERE datname = current_database() AND backend_type = 'client backend'
		                    AND application_name NOT IN ($1, 'psql', current_setting('application_name'))), '')`, own).Scan(&me, &others)
	if err != nil {
		return nil, false, fmt.Errorf("reading who is connected to the database: %w", err)
	}
	if others != "" {
		names = strings.Split(others, "\n")
	}
	return names, me == own, nil
}
