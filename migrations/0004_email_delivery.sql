ALTER TABLE jobs ADD COLUMN email_provider_id TEXT;
ALTER TABLE mail_outbox ADD COLUMN email_provider_id TEXT;
CREATE TABLE email_events (
  id TEXT PRIMARY KEY,
  email_id TEXT NOT NULL,
  type TEXT NOT NULL,
  occurred_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL
);
CREATE INDEX email_events_message ON email_events(email_id,occurred_at);
