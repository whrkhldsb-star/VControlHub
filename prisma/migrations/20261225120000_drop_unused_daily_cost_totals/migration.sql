-- The daily totals of all customers' costs. Release 0.2.12 stopped writing them and nothing had read them for longer:
-- the figures people see come from "cost_entries".
DROP TABLE IF EXISTS "cost_snapshots";
