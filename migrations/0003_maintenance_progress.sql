-- Independent Cloudflare D1 recovery cursors; not a Lovable-managed schema.
CREATE TABLE maintenance_progress (lane TEXT PRIMARY KEY, after_id TEXT NOT NULL);
CREATE INDEX maintenance_active_sessions ON sessions(id) WHERE status IN ('conversation','workshop') AND deleted_at IS NULL;
CREATE INDEX maintenance_pending_jobs ON jobs(session_id) WHERE state<>'failed';
CREATE INDEX maintenance_pending_mail ON mail_outbox(id) WHERE state='pending';
