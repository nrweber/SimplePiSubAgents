# Changelog

## Unreleased

- Replace role-based delegation with two tools: `subagent_start` and `subagent_result`.
- Run generic subagents in parallel in the parent's workspace with its configured tools and skills. Each gets a fresh conversation and cannot spawn subagents.
- Collect results on demand with an optional bounded wait. Remove automatic follow-ups, dependency scheduling, and persistent job/session storage.
- Use `/subagents` to open a read-only live transcript of a running or finished job, with short tool results inline and longer results expandable.
- Stop workers and forget all jobs and transcripts when the parent session ends or reloads. Existing job files from older versions are not migrated or deleted.

## 0.1.0

- Manage isolated Pi RPC workers with background job IDs and saved sessions.
- Display live status, tool activity, usage, and an interactive agent inspector.
- Start, inspect, wait, message, cancel, and explicitly continue jobs.
- Schedule dependency chains and bounded parallel work, serializing overlapping workspace writers.
- Preserve diagnostics and interrupted work across reloads and parent-session resumption.
- Bundle seven roles and support personal Markdown role definitions.
- Distribute as a local, Git, or npm Pi package without a build step.
