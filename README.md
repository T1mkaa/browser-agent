# browser-agent

An autonomous AI browser agent. You describe a task in plain English, the agent drives a real Chromium browser to complete it — clicking, typing, scrolling, reading the page, taking screenshots, and asking you for clarification when needed.

Built with **Claude (Anthropic) + Playwright + TypeScript**. Uses the native Anthropic tool-use API with prompt caching for fast, cheap multi-step reasoning. Falls back to the `claude` CLI if you prefer to run against a Claude Code subscription instead of the API.

## What it can do

- Navigate sites, click elements, fill forms, submit, scroll, switch between tabs
- Auto-dismiss cookie / consent / notification overlays
- Take viewport screenshots and feed them back to the model (vision)
- Query the DOM with CSS selectors when index-based interaction isn't enough
- Pause and ask the user before anything destructive (payments, deletions, account changes)

## Architecture

```
┌──────────┐   tool_use    ┌───────────────┐   Playwright   ┌─────────┐
│  Claude  │ ───────────▶  │   Agent loop  │ ─────────────▶ │ Chromium │
│ (API)    │ ◀──────────── │  (agent.ts)   │ ◀───────────── │  tab     │
└──────────┘  tool_result  └───────────────┘   page state   └─────────┘
      ▲                           │
      │     prompt caching        │     interactive elements,
      │   on system + tools       │     screenshots, DOM queries
      └───────────────────────────┘
```

- **`src/agent.ts`** — the decision loop: sends message history + tools to Claude via native tool-use, executes the returned tool call, appends updated page state as `tool_result`, repeats until `task_complete`.
- **`src/browser.ts`** — Playwright wrapper: launches Chromium, tracks tabs, extracts a compact page representation (visible text + numbered interactive elements), handles popup auto-dismissal.
- **`src/tools.ts`** — 17 tool handlers mapping model-issued calls to Playwright actions.
- **`src/index.ts`** — interactive REPL. `src/test-run.ts` — single-task CLI.

### Design choices worth noting

- **Two LLM modes.** Default is **SDK mode** (native `tool_use`, prompt caching, image-block screenshots). Set `USE_CLAUDE_CLI=true` to switch to **CLI mode**, which shells out to the `claude` binary and falls back to JSON-in-prompt parsing — useful if you want to run on a Claude Code subscription without an API key.
- **Native tool-use, no JSON-in-prompt parsing.** In SDK mode the model returns structured `tool_use` blocks; no regex rescue, no invalid-JSON retries.
- **Prompt caching on system + tools** (SDK mode) — system instructions and the 17-tool schema are ~3k tokens; caching them cuts per-step cost by ~90%.
- **Auto-refresh after page changes.** After navigate/click/type, the fresh page state is appended to the tool's `tool_result` — the model always sees the current view without calling `read_page` manually.
- **Vision when useful.** The `screenshot` tool returns a real image block to Claude in SDK mode; good for maps, canvases, visual layouts where the DOM snapshot isn't enough. In CLI mode screenshots are still captured but the model only sees a textual confirmation.
- **Safety over autonomy.** System prompt instructs the agent to `ask_user` before irreversible actions (payments, deletions, sending messages, account edits).

## Setup

```bash
git clone git@github.com:T1mkaa/browser-agent.git
cd browser-agent
npm install
npx playwright install chromium
cp .env.example .env
```

Edit `.env` and set `ANTHROPIC_API_KEY`.

## Run

**Interactive mode:**

```bash
npm start
```

Type tasks at the `📝 Task:` prompt. Examples:

- `open wikipedia and find the population of Kazan`
- `search for "claude playwright" on github and list the top 3 repos with stars`
- `go to hh.ru, find frontend vacancies in Moscow, report the first 3 titles`

**Single-task mode:**

```bash
npm run task -- "your task here"
```

## Alternate backends

**SDK mode, alternate endpoint.** The agent speaks the Anthropic API but can route to any Anthropic-compatible endpoint. Example — free-tier GLM via z.ai:

```dotenv
ANTHROPIC_AUTH_TOKEN=<your-z.ai-token>
ANTHROPIC_BASE_URL=https://api.z.ai/api/anthropic
AI_MODEL=glm-4.6
```

**CLI mode.** If you already run the `claude` CLI (e.g. you have a Claude Code subscription), skip API keys entirely:

```dotenv
USE_CLAUDE_CLI=true
```

In this mode the agent shells out to `claude -p PROMPT` and parses a JSON action from the response. No prompt caching, no vision feedback on screenshots.

## Environment variables

| Variable | Purpose |
|---|---|
| `ANTHROPIC_API_KEY` | Native Anthropic API key (primary path) |
| `ANTHROPIC_AUTH_TOKEN` | Bearer token for an alternate Anthropic-compatible endpoint |
| `ANTHROPIC_BASE_URL` | Override the API base URL (e.g. z.ai) |
| `USE_CLAUDE_CLI` | `true` to run in CLI mode via the `claude` binary |
| `AI_MODEL` | Model name; default `claude-sonnet-4-5` |
| `HEADLESS` | Set to `true` to hide the browser window |

## Limits

- The agent caps at 50 steps per task and stops after 5 consecutive errors.
- History is trimmed when it grows past ~40 messages; on very long tasks earlier context is lost.
- Uses Chromium only — no Firefox or WebKit driver.

## License

MIT
