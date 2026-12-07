PRAGMA foreign_keys = ON;
CREATE TABLE configuration (id INTEGER PRIMARY KEY CHECK(id = 1), value TEXT NOT NULL);
CREATE TABLE orders (id TEXT PRIMARY KEY, package TEXT NOT NULL CHECK(package IN ('single','family')), amount INTEGER NOT NULL, credits INTEGER NOT NULL CHECK(credits IN (1,6)), consent_version TEXT NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE purchases (id TEXT PRIMARY KEY REFERENCES orders(id), checkout_id TEXT NOT NULL UNIQUE, email TEXT NOT NULL, package TEXT NOT NULL, amount INTEGER NOT NULL, credits INTEGER NOT NULL, refunded INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE payment_events (id TEXT PRIMARY KEY, received_at INTEGER NOT NULL);
CREATE TABLE credits (id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL REFERENCES purchases(id), ordinal INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'available' CHECK(state IN ('available','reserved','consumed','revoked')), expires_at INTEGER, UNIQUE(purchase_id,ordinal));
CREATE TABLE credit_ordinals (n INTEGER PRIMARY KEY);
INSERT INTO credit_ordinals(n) VALUES (1);
INSERT INTO credit_ordinals(n) VALUES (2);
INSERT INTO credit_ordinals(n) VALUES (3);
INSERT INTO credit_ordinals(n) VALUES (4);
INSERT INTO credit_ordinals(n) VALUES (5);
INSERT INTO credit_ordinals(n) VALUES (6);
CREATE TRIGGER issue_credits AFTER INSERT ON purchases BEGIN
  INSERT INTO credits(id,purchase_id,ordinal) SELECT NEW.id || '-' || n,NEW.id,n FROM credit_ordinals WHERE n <= NEW.credits;
END;
CREATE TABLE access_tokens (hash TEXT PRIMARY KEY, purchase_id TEXT NOT NULL REFERENCES purchases(id), purpose TEXT NOT NULL CHECK(purpose IN ('parent','recovery')), expires_at INTEGER NOT NULL, used_at INTEGER);
CREATE TABLE sessions (id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL REFERENCES purchases(id), credit_id TEXT NOT NULL REFERENCES credits(id), request_id TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'reserved' CHECK(status IN ('reserved','conversation','workshop','complete','failed')), setup TEXT NOT NULL, started_at INTEGER, duration INTEGER NOT NULL, silence INTEGER NOT NULL, fallback_at INTEGER NOT NULL, created_at INTEGER NOT NULL, ended_at INTEGER, turn_count INTEGER NOT NULL DEFAULT 0, turn_lock TEXT, turn_locked_at INTEGER, last_reply TEXT, gift TEXT, UNIQUE(purchase_id,request_id));
CREATE UNIQUE INDEX one_active_visit ON sessions(purchase_id) WHERE status IN ('reserved','conversation','workshop');
CREATE UNIQUE INDEX one_credit_reservation ON sessions(credit_id) WHERE status <> 'failed';
CREATE TRIGGER reserve_credit BEFORE INSERT ON sessions BEGIN
  SELECT CASE WHEN NOT EXISTS(SELECT 1 FROM credits c JOIN purchases p ON p.id=c.purchase_id WHERE c.id=NEW.credit_id AND c.purchase_id=NEW.purchase_id AND c.state='available' AND p.refunded=0 AND (c.expires_at IS NULL OR c.expires_at>NEW.created_at)) THEN RAISE(ABORT,'credit_unavailable') END;
  UPDATE credits SET state='reserved' WHERE id=NEW.credit_id;
END;
CREATE TRIGGER settle_credit AFTER UPDATE OF status ON sessions BEGIN
  UPDATE credits SET state=CASE WHEN NEW.status='complete' THEN 'consumed' WHEN NEW.status='failed' THEN CASE WHEN (SELECT refunded FROM purchases WHERE id=NEW.purchase_id)>0 THEN 'revoked' ELSE 'available' END ELSE state END WHERE id=NEW.credit_id;
END;
CREATE TABLE jobs (session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE, state TEXT NOT NULL DEFAULT 'pending', gift TEXT NOT NULL, image_key TEXT, video_key TEXT, task_id TEXT, locked_until INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, image_ms INTEGER, video_ms INTEGER, email_state TEXT NOT NULL DEFAULT 'pending', email_attempts INTEGER NOT NULL DEFAULT 0, email_next_at INTEGER NOT NULL DEFAULT 0, error TEXT);
CREATE TABLE costs (id TEXT PRIMARY KEY, session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL, day TEXT NOT NULL, kind TEXT NOT NULL, reserved_cents INTEGER NOT NULL CHECK(reserved_cents>=0), actual_cents INTEGER, usage_json TEXT, created_at INTEGER NOT NULL);
CREATE TABLE limits (id INTEGER PRIMARY KEY CHECK(id=1), daily_cents INTEGER NOT NULL, session_cents INTEGER NOT NULL);
INSERT INTO limits VALUES(1,5000,150);
CREATE TRIGGER check_cost BEFORE INSERT ON costs WHEN NOT EXISTS(SELECT 1 FROM costs WHERE id=NEW.id) BEGIN
  SELECT CASE WHEN COALESCE((SELECT SUM(COALESCE(actual_cents,reserved_cents)) FROM costs WHERE day=NEW.day),0)+NEW.reserved_cents>(SELECT daily_cents FROM limits WHERE id=1) THEN RAISE(ABORT,'daily_budget') END;
  SELECT CASE WHEN COALESCE((SELECT SUM(COALESCE(actual_cents,reserved_cents)) FROM costs WHERE session_id=NEW.session_id),0)+NEW.reserved_cents>(SELECT session_cents FROM limits WHERE id=1) THEN RAISE(ABORT,'session_budget') END;
END;
CREATE TABLE mail_outbox (id TEXT PRIMARY KEY, purchase_id TEXT NOT NULL REFERENCES purchases(id), kind TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL, created_at INTEGER NOT NULL);
CREATE TABLE rate_limits (key TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL);
