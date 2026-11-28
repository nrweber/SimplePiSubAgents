# Pi Subagents

Give the Pi agent you're talking to a way to delegate work. A subagent is a fresh Pi conversation in the same workspace, not a predefined role. The main agent can keep working while several subagents run in parallel.

## Install

Requires Node.js 22.19+ and Pi. Tested with `@earendil-works/pi-coding-agent` 1.6.1. Configure credentials through Pi's usual settings or environment.

Try it from this directory with `pi -e .`, or install it with `pi install /absolute/path/to/PiExtensionSubAgents`. Add `--local` to install it only for the current project. Restart Pi or run `/reload` after installing or updating.

## Use

Ask the main agent in plain language, for example:

> Have two subagents review the parser and its tests in parallel. While they work, check the documentation. Collect their findings before recommending changes.

The extension adds two tools for the main agent:

| Tool | Behavior |
| --- | --- |
| `subagent_start({ task })` | Starts a subagent in the background and immediately returns a job ID. Include all relevant conversation context in `task`. |
| `subagent_result({ id, timeoutSeconds? })` | Collects the final answer or error. Waits up to 30 seconds by default (0 for an immediate check, up to 120). An interrupted wait does not stop the subagent. |

Subagents use the same workspace, active tool selection, and Pi skill and extension configuration, including explicit CLI resource paths. The delegation tools are only available to the main agent. Workers don't copy the parent's conversation or another extension's in-memory state; tools that need interactive prompts aren't usable by the headless workers. Each subagent can edit the same files as the main agent, so give concurrent writers non-overlapping work.

Results are available only on request. The extension doesn't save jobs or child transcripts. Exiting, switching sessions, or reloading stops running subagents and discards job IDs. Collected results appear in the parent conversation like any other tool result, and edits to the workspace remain.

## Development

Run `npm ci`, then `npm run verify` for type checking and tests. The tests include a real Pi parent and child using a fixture model, with no network calls or credentials required.
