-- An 8-second workshop film reserves 64c, so a worst-case visit is now
-- 24 turns x (1c conversation + 3c voice) + 10c image + 64c video + 1c email = 171c.
-- Raise the per-visit cap only when it is still the untouched 150c default: never when an
-- admin set any value (including 150) or persisted sessionLimitCents in the configuration.
UPDATE limits SET session_cents=180
WHERE id=1
  AND session_cents=150
  AND NOT EXISTS (
    SELECT 1 FROM configuration
    WHERE id=1 AND json_extract(value, '$.sessionLimitCents') IS NOT NULL
  );
