-- The offsite form of earlier releases stored a blank daily window hour or retention for "use the default", and the
-- hub read a blank stored value (blank as JavaScript trims it) as that default. Such rows are removed, which reads as
-- the same default; a write now stores a whole number or is refused. Rerunning changes nothing.
DELETE FROM "settings"
WHERE "key" IN ('offsite.dailyWindowHour', 'offsite.retentionDays')
  AND "value" ~ '^[ \t\n\r\v\f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*$';
