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

### Watch a subagent

In interactive Pi, run `/subagents` and pick a job by task summary and status. Running jobs appear first; completed and failed jobs can be reopened. The read-only viewer starts at the beginning of the transcript and shows streamed replies, tool calls, and partial and final tool results. Short results show inline; longer output starts collapsed. Images are indicated by a placeholder.

- **↑/↓**, **Page Up/Down**, and **Home** let you browse without being pulled away by new output. Press **End** to follow the latest output. If the transcript already fits when you open a running job, it follows automatically.
- **Tab** and **Shift+Tab** jump between tools with collapsed details. **Enter** expands or collapses the marked tool's details.
- **Esc** returns to the main conversation without interrupting the subagent.

Transcripts are kept in memory for the current Pi session, not saved to disk or added to the parent conversation. Exiting, switching sessions, or reloading stops running subagents and discards transcripts and job IDs. The main agent still collects final results on request with `subagent_result`; those results appear in the parent conversation like any other tool result. Edits to the workspace remain.

## Development

Run `npm ci`, then `npm run verify` for type checking and tests. The tests include a real Pi parent and child using a fixture model, with no network calls or credentials required.
