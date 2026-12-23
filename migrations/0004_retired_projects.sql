-- When a project was retired (epoch ms); NULL while it is active. Retiring only hides a project
-- from the dashboard: its keys, traces, totals and upkeep are unaffected.
ALTER TABLE projects ADD COLUMN retired_at INTEGER;
