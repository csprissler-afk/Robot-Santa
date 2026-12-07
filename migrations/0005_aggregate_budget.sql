ALTER TABLE limits ADD COLUMN aggregate_cents INTEGER;
UPDATE limits SET aggregate_cents=500 WHERE id=1 AND aggregate_cents IS NULL;
CREATE TRIGGER check_aggregate_cost BEFORE INSERT ON costs WHEN NOT EXISTS(SELECT 1 FROM costs WHERE id=NEW.id) BEGIN
  SELECT CASE WHEN (SELECT aggregate_cents FROM limits WHERE id=1) IS NOT NULL AND COALESCE((SELECT SUM(COALESCE(actual_cents,reserved_cents)) FROM costs),0)+NEW.reserved_cents>(SELECT aggregate_cents FROM limits WHERE id=1) THEN RAISE(ABORT,'aggregate_budget') END;
END;
