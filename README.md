# @cynosure-mcp/codex-terminal

MCP server that lets another agent delegate coding work to OpenAI Codex.

It drives the Codex **app-server**, the JSON-RPC protocol behind Codex's own IDE integrations. Your agent gets structured results (the final answer, changed files, commands with exit codes, the diff and token usage) instead of terminal output. Codex's approval requests and questions arrive as data your agent can answer.

## Requirements

- The [Codex CLI](https://github.com/openai/codex), signed in (`codex login`). Tested with 0.166.
- Node.js 18 or later.

Set `CODEX_CLI_PATH` if `codex` is not on your `PATH`.

## Installation

```bash
npx @cynosure-mcp/codex-terminal
```

```json
{
  "mcpServers": {
    "codex": {
      "command": "npx",
      "args": ["@cynosure-mcp/codex-terminal"]
    }
  }
}
```

## Tools

| Tool | What it does |
| ---- | ------------ |
| `codex_check` | Checks that the CLI is installed, the app-server starts and you are signed in |
| `codex_start` | Gives Codex a task in a new thread and waits for the result |
| `codex_wait` | Reports on a thread, waiting for the running turn to finish or need input |
| `codex_respond` | Answers a pending approval, permission request or question |
| `codex_send` | Sends a follow-up to a thread (resuming saved threads), or steers a running turn |
| `codex_interrupt` | Stops a running turn |
| `codex_review` | Has Codex review uncommitted changes, a branch or a commit, read-only |
| `codex_list_threads` | Lists active threads and recent saved threads |

## How a task runs

1. `codex_start` creates a thread and sends the prompt as its first turn. It waits up to `wait_ms` (default 30 s, max 10 min) and returns a report. Keep the `threadId`.
2. While `status` is `running`, call `codex_wait` and pass the previous `nextCursor` as `since` to get only new progress.
3. If `status` is `needs_response`, Codex is blocked. Each entry in `pendingRequests` says what it wants and which `decisions` are allowed. Answer it with `codex_respond`.
4. When `status` is `completed`, read `turn.finalMessage`, `turn.filesChanged` and `turn.commands`. Failed commands include their output. Pass `include_diff: true` for the full diff.
5. Send corrections or the next step with `codex_send` on the same thread. Threads are saved on disk, so a thread can be continued after the server restarts.

A report looks like this:

```json
{
  "threadId": "01a2614c-…",
  "status": "completed",
  "pendingRequests": [],
  "turn": {
    "status": "completed",
    "finalMessage": "Fixed the off-by-one in pagination and added a regression test.",
    "filesChanged": [{ "path": "src/page.ts", "kind": "update" }],
    "commands": [{ "command": "npm test", "status": "completed", "exitCode": 0 }]
  },
  "progress": ["turn started", "running: npm test", "command completed (exit 0): npm test", "turn completed"],
  "nextCursor": 9,
  "tokenUsage": { "totalTokens": 51173, "lastTurnTokens": 17112, "modelContextWindow": 475000 }
}
```

Waiting ends early as soon as Codex needs a response. Clients that send a progress token receive progress notifications while a call waits.

## Safety defaults

- `sandbox: workspace-write`: Codex may edit files under `cwd`, without network access unless you pass `network_access: true`.
- `approval_policy: on-request`: Codex asks before acting outside the sandbox. Use `untrusted` to approve most commands yourself, or `never` for unattended runs.
- `codex_review` always runs read-only and never asks.
- `danger-full-access` with `approval_policy: never` removes every safeguard. Use it only in an isolated environment.

## Other options

- `output_schema`: a JSON Schema for the final answer; the parsed result is returned as `turn.structuredOutput`.
- `images`: local image paths to attach to a prompt.
- `model`, `effort`, `developer_instructions`, and `config` (Codex config overrides).

## Upgrading from 1.x

Version 2 replaces the `codex exec` jobs and PTY terminal sessions with the app-server:

| 1.x | 2.x |
| --- | --- |
| `start_codex_job`, `codex_exec` | `codex_start` |
| `read_codex_job` | `codex_wait` |
| `resume_codex_job` | `codex_send` |
| `stop_codex_job` | `codex_interrupt` |
| `start_codex_session`, `send_codex_input`, `read_codex_session` | `codex_start`, `codex_send`, `codex_respond` |
| `list_codex_jobs`, `list_codex_sessions` | `codex_list_threads` |
| `check_codex_cli` | `codex_check` |

Thread IDs from 1.x jobs can still be continued with `codex_send`. The `node-pty` native dependency is gone.

## License

MIT
