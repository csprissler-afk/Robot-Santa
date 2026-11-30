-- Stable email bodies make ambiguous delivery retries byte-for-byte idempotent.
ALTER TABLE jobs ADD COLUMN email_html TEXT;
ALTER TABLE purchases ADD COLUMN payment_intent TEXT;
ALTER TABLE sessions ADD COLUMN deleted_at INTEGER;
CREATE TABLE refunds (id TEXT PRIMARY KEY, payment_intent TEXT NOT NULL, amount INTEGER NOT NULL, created_at INTEGER NOT NULL);
