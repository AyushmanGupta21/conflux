-- File claims conflict case-insensitively (docs/plans/multi-device-agents.md, slice 4).
-- Windows and macOS file systems are case-insensitive: `src/A.ts` and `src/a.ts` are the
-- same file there, so two agents must not hold both. `resource_key` keeps the path as the
-- agent gave it (for display); conflicts compare `lower(resource_key)`, served by this index.

DROP INDEX IF EXISTS claims_resource_idx;
CREATE INDEX claims_resource_ci_idx ON claims (project_id, resource_type, lower(resource_key)) WHERE status = 'active';
