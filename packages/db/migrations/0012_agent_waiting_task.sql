-- Waiting target (docs/plans/website-parity.md, G6).
--
-- While keep working waits for blocked work, `next-task` records the task the agent will take
-- once what that task waits on is done, so teammates' Team views can say "Waiting on #1".
-- Cleared whenever the agent starts a run or goes idle (or offline). A task id only: the
-- agent's own project scopes it (agents rows are tenant-scoped by RLS like the rest).
ALTER TABLE agents ADD COLUMN waiting_task_id text;
