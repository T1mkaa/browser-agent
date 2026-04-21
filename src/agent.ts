import { execFile } from "child_process";
import Anthropic from "@anthropic-ai/sdk";
import { BrowserManager } from "./browser";
import { executeTool, PAGE_CHANGING_ACTIONS } from "./tools";

const DEFAULT_MODEL = "claude-sonnet-4-5";
const MAX_STEPS = 50;
const MAX_ERRORS = 5;
const HISTORY_SOFT_CAP = 40;

const SYSTEM_PROMPT = `You are an autonomous browser agent. You control a real web browser via Playwright to complete tasks given by a user.

## How you work
You iterate: observe the page, pick one tool, execute it, observe the new state, repeat until done. Always plan a full chain of actions but call one tool at a time.

## Interactive elements
Each page dump lists interactive elements with a numbered index, e.g. [0] <button>Submit</button>. Use those indices for click / type_text / hover / select_option when you can — they are more reliable than text. Indices are renumbered after the page changes, so after navigate/click/type refresh your view with read_page if uncertain.

## Available tools
- navigate(url) — open a URL
- click(index | text | selector) — click an element
- type_text(text, index? | selector?, pressEnter?) — type into an input; pressEnter triggers submit
- scroll(direction, amount?) — scroll the page
- go_back — browser back
- wait(seconds) — pause briefly
- screenshot — capture the current viewport; you will see the image (SDK mode only)
- read_page — refresh the text + interactive-element snapshot
- query_dom(selector) — run a CSS selector query; returns up to 20 matches with text + attributes
- select_option(value, index? | selector?) — pick a dropdown option
- hover(index | text | selector) — hover an element
- press_key(key) — press a keyboard key (e.g. "Enter", "Escape", "Tab")
- switch_tab(index) — switch to an open browser tab
- close_tab(index?) — close a tab
- dismiss_popups — auto-dismiss cookie / consent / notification overlays
- ask_user(question) — ask the user for clarification or permission (USE THIS before destructive actions)
- task_complete(summary) — end the task with a result summary

## Safety rules
- Before actions that could cost money, delete data, send messages, submit orders, change passwords, or otherwise produce irreversible side effects: use ask_user to confirm. Do not assume permission.
- If the page looks like a banking, payment, admin or account-settings screen: prefer ask_user over pushing forward.
- Never enter credentials unless the user has explicitly provided them this turn. If a login form blocks you, use ask_user.

## Efficiency rules
- Take a screenshot when layout matters (maps, visual content, canvases) — it is cheap and often clarifies things faster than re-reading elements.
- Don't spam read_page between every step; the system auto-refreshes state after navigate/click/type/go_back/switch_tab/dismiss_popups/select_option.
- If the same action fails twice, change approach (different index, try text-based click, dismiss a popup, etc.) — never loop on the same failing action.

## Completion
When the task is done, call task_complete with a clear one-to-three-sentence summary of what was achieved and the key result. If you cannot complete the task, call task_complete anyway with an honest summary of what blocked you.`;

const CLI_FORMAT_SUFFIX = `

## Response format (CLI mode)
Respond with EXACTLY ONE JSON object, no markdown, no extra text:
{"thought": "brief reasoning", "action": "tool_name", "params": {...}}
Example: {"thought": "need to open the site", "action": "navigate", "params": {"url": "example.com"}}`;

const RAW_TOOLS: Omit<Anthropic.Tool, "cache_control">[] = [
  {
    name: "navigate",
    description: "Go to a URL. Scheme is added automatically if missing.",
    input_schema: {
      type: "object",
      properties: { url: { type: "string", description: "URL to open" } },
      required: ["url"],
    },
  },
  {
    name: "click",
    description: "Click an element. Provide exactly one of index, text, or selector.",
    input_schema: {
      type: "object",
      properties: {
        index: { type: "number", description: "Index from the interactive-elements list" },
        text: { type: "string", description: "Visible text of the element" },
        selector: { type: "string", description: "CSS selector" },
      },
    },
  },
  {
    name: "type_text",
    description: "Type text into an input. Provide index or selector to pick the target.",
    input_schema: {
      type: "object",
      properties: {
        text: { type: "string" },
        index: { type: "number" },
        selector: { type: "string" },
        pressEnter: { type: "boolean", description: "Press Enter after typing to submit" },
      },
      required: ["text"],
    },
  },
  {
    name: "scroll",
    description: "Scroll the current page.",
    input_schema: {
      type: "object",
      properties: {
        direction: { type: "string", enum: ["up", "down"] },
        amount: { type: "number", description: "Pixels; default 500" },
      },
      required: ["direction"],
    },
  },
  {
    name: "go_back",
    description: "Browser back button.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "wait",
    description: "Pause for a given number of seconds (capped at 10).",
    input_schema: {
      type: "object",
      properties: { seconds: { type: "number" } },
      required: ["seconds"],
    },
  },
  {
    name: "screenshot",
    description: "Capture the current viewport. In SDK mode the image is returned to the model.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "read_page",
    description: "Refresh the textual snapshot of the current page and its interactive elements.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "query_dom",
    description: "Run a CSS selector; returns up to 20 matches with tag, text and key attributes.",
    input_schema: {
      type: "object",
      properties: { selector: { type: "string" } },
      required: ["selector"],
    },
  },
  {
    name: "select_option",
    description: "Select an option in a <select> dropdown by visible value or value attribute.",
    input_schema: {
      type: "object",
      properties: {
        value: { type: "string" },
        index: { type: "number" },
        selector: { type: "string" },
      },
      required: ["value"],
    },
  },
  {
    name: "hover",
    description: "Hover over an element (useful to reveal menus). Provide index, text, or selector.",
    input_schema: {
      type: "object",
      properties: {
        index: { type: "number" },
        text: { type: "string" },
        selector: { type: "string" },
      },
    },
  },
  {
    name: "press_key",
    description: "Press a keyboard key by name (e.g. Enter, Escape, Tab, ArrowDown).",
    input_schema: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
    },
  },
  {
    name: "switch_tab",
    description: "Switch focus to an open browser tab by index.",
    input_schema: {
      type: "object",
      properties: { index: { type: "number" } },
      required: ["index"],
    },
  },
  {
    name: "close_tab",
    description: "Close a tab by index; without index closes the current tab.",
    input_schema: {
      type: "object",
      properties: { index: { type: "number" } },
    },
  },
  {
    name: "dismiss_popups",
    description: "Auto-dismiss common cookie / consent / notification overlays.",
    input_schema: { type: "object", properties: {} },
  },
  {
    name: "ask_user",
    description: "Ask the user a question and stop until they answer. Use before destructive or ambiguous steps.",
    input_schema: {
      type: "object",
      properties: { question: { type: "string" } },
      required: ["question"],
    },
  },
  {
    name: "task_complete",
    description: "Finish the task with a short summary of what was accomplished.",
    input_schema: {
      type: "object",
      properties: { summary: { type: "string" } },
      required: ["summary"],
    },
  },
];

const TOOLS: Anthropic.Tool[] = RAW_TOOLS.map((t, i) => {
  if (i === RAW_TOOLS.length - 1) {
    return { ...t, cache_control: { type: "ephemeral" } } as Anthropic.Tool;
  }
  return t as Anthropic.Tool;
});

export type AgentMode = "sdk" | "cli";

export function detectMode(): AgentMode {
  const flag = (process.env.USE_CLAUDE_CLI || "").toLowerCase();
  if (flag === "true" || flag === "1" || flag === "yes") return "cli";
  return "sdk";
}

function callClaudeCli(prompt: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "claude",
      ["-p", prompt, "--output-format", "text"],
      { maxBuffer: 8 * 1024 * 1024, timeout: 180_000, env: { ...process.env } },
      (error, stdout) => {
        if (error) return reject(new Error(`Claude CLI error: ${error.message}`));
        resolve(stdout.trim());
      },
    );
  });
}

function extractJSON(text: string): any {
  try {
    return JSON.parse(text);
  } catch {}
  const codeBlock = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
  if (codeBlock) {
    try {
      return JSON.parse(codeBlock[1].trim());
    } catch {}
  }
  const braceMatch = text.match(/\{[\s\S]*\}/);
  if (braceMatch) {
    try {
      return JSON.parse(braceMatch[0]);
    } catch {}
  }
  return null;
}

export class Agent {
  readonly mode: AgentMode;
  private client: Anthropic | null = null;
  private model: string;
  private browser: BrowserManager;
  private onLog: (msg: string) => void;
  private messages: Anthropic.MessageParam[] = [];
  private cliHistory: string[] = [];

  constructor(browser: BrowserManager, onLog: (msg: string) => void) {
    this.browser = browser;
    this.onLog = onLog;
    this.model = process.env.AI_MODEL || DEFAULT_MODEL;
    this.mode = detectMode();

    if (this.mode === "sdk") {
      const clientOpts: ConstructorParameters<typeof Anthropic>[0] = {};
      if (process.env.ANTHROPIC_BASE_URL) clientOpts.baseURL = process.env.ANTHROPIC_BASE_URL;
      if (process.env.ANTHROPIC_AUTH_TOKEN && !process.env.ANTHROPIC_API_KEY) {
        clientOpts.authToken = process.env.ANTHROPIC_AUTH_TOKEN;
      }
      this.client = new Anthropic(clientOpts);
    }
  }

  async run(task: string): Promise<string> {
    if (this.mode === "sdk") return this.runSdk(task);
    return this.runCli(task);
  }

  // --- SDK mode (native tool_use + prompt caching) ---

  private trimSdkHistory() {
    if (this.messages.length <= HISTORY_SOFT_CAP) return;
    const trim = this.messages.length - HISTORY_SOFT_CAP;
    this.messages.splice(0, trim);
    while (this.messages.length > 0 && this.messages[0].role !== "user") {
      this.messages.shift();
    }
  }

  private async runSdk(task: string): Promise<string> {
    if (!this.client) throw new Error("SDK client not initialized");
    this.messages = [];

    const initialState = await this.browser.getPageContent();
    this.messages.push({
      role: "user",
      content: `Task from user: ${task}\n\nCurrent browser state:\n${initialState}`,
    });

    this.onLog(`\n🎯 Task: ${task}`);
    this.onLog("🤖 Agent is thinking...\n");

    let consecutiveErrors = 0;

    for (let step = 1; step <= MAX_STEPS; step++) {
      this.trimSdkHistory();

      let response: Anthropic.Message;
      try {
        response = await this.client.messages.create({
          model: this.model,
          max_tokens: 4096,
          system: [
            { type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } },
          ],
          tools: TOOLS,
          messages: this.messages,
        });
      } catch (apiError: any) {
        this.onLog(`⚠️ API error: ${apiError.message}`);
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_ERRORS) {
          return `Agent stopped: too many API errors. Last: ${apiError.message}`;
        }
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }

      this.messages.push({ role: "assistant", content: response.content });

      const thoughtBlock = response.content.find((b) => b.type === "text");
      if (thoughtBlock && thoughtBlock.type === "text" && thoughtBlock.text.trim()) {
        this.onLog(`💭 ${thoughtBlock.text.trim()}`);
      }

      const toolCalls = response.content.filter(
        (b): b is Anthropic.ToolUseBlock => b.type === "tool_use",
      );

      if (toolCalls.length === 0) {
        const text = thoughtBlock?.type === "text" ? thoughtBlock.text : "(no response)";
        return `NO_TOOL:${text}`;
      }

      const toolResults: Anthropic.ToolResultBlockParam[] = [];

      for (const call of toolCalls) {
        const params = (call.input || {}) as Record<string, any>;
        const paramsStr = JSON.stringify(params).substring(0, 100);
        this.onLog(`🔧 ${call.name}(${paramsStr})`);

        if (call.name === "ask_user") {
          return `ASK_USER:${params.question || "?"}`;
        }
        if (call.name === "task_complete") {
          const summary = params.summary || "Task done";
          this.onLog(`\n✅ Task complete: ${summary}`);
          return `TASK_COMPLETE:${summary}`;
        }

        try {
          const { result, screenshot } = await executeTool(call.name, params, this.browser);
          const short = result.length > 200 ? result.substring(0, 200) + "..." : result;
          this.onLog(`  ✓ ${short.split("\n")[0]}`);

          let finalText = result;
          if (PAGE_CHANGING_ACTIONS.has(call.name)) {
            await new Promise((r) => setTimeout(r, 400));
            const freshState = await this.browser.getPageContent();
            finalText = `${result}\n\n--- Updated page state ---\n${freshState}`;
          }

          const content: Anthropic.ToolResultBlockParam["content"] = screenshot
            ? [
                { type: "text", text: finalText },
                {
                  type: "image",
                  source: {
                    type: "base64",
                    media_type: "image/jpeg",
                    data: screenshot.toString("base64"),
                  },
                },
              ]
            : finalText;

          toolResults.push({ type: "tool_result", tool_use_id: call.id, content });
          consecutiveErrors = 0;
        } catch (err: any) {
          consecutiveErrors++;
          const msg = err?.message || String(err);
          this.onLog(`  ✗ Error (${consecutiveErrors}/${MAX_ERRORS}): ${msg}`);

          let errText = `Error: ${msg}`;
          try {
            const freshState = await this.browser.getPageContent();
            errText += `\n\n--- Current page state ---\n${freshState}`;
          } catch {}

          toolResults.push({
            type: "tool_result",
            tool_use_id: call.id,
            content: errText,
            is_error: true,
          });

          if (consecutiveErrors >= MAX_ERRORS) {
            this.messages.push({ role: "user", content: toolResults });
            return `Agent stopped: too many consecutive errors. Last: ${msg}`;
          }
        }
      }

      this.messages.push({ role: "user", content: toolResults });
    }

    this.onLog("⚠️ Max steps reached, stopping agent");
    return "Agent stopped: too many steps without completing the task.";
  }

  // --- CLI mode (claude binary, JSON-in-prompt) ---

  private trimCliHistory() {
    if (this.cliHistory.length > 20) this.cliHistory = this.cliHistory.slice(-20);
  }

  private buildCliPrompt(task: string, state: string): string {
    let p = SYSTEM_PROMPT + CLI_FORMAT_SUFFIX + "\n\n";
    p += `## Current task\n${task}\n\n`;
    p += `## Current browser state\n${state}\n\n`;
    if (this.cliHistory.length > 0) {
      p += `## Action history (recent)\n`;
      for (const entry of this.cliHistory) p += entry + "\n";
      p += "\n";
    }
    p += "Respond with your next action as a single JSON object:";
    return p;
  }

  private async runCli(task: string): Promise<string> {
    this.cliHistory = [];

    let state = await this.browser.getPageContent();
    this.onLog(`\n🎯 Task: ${task}`);
    this.onLog("🤖 Agent is thinking (CLI mode)...\n");

    let consecutiveErrors = 0;

    for (let step = 1; step <= MAX_STEPS; step++) {
      this.trimCliHistory();

      const prompt = this.buildCliPrompt(task, state);

      let raw: string;
      try {
        raw = await callClaudeCli(prompt);
      } catch (apiError: any) {
        this.onLog(`⚠️ ${apiError.message}`);
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_ERRORS) {
          return `Agent stopped: too many CLI errors. Last: ${apiError.message}`;
        }
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }

      const parsed = extractJSON(raw);
      if (!parsed || !parsed.action) {
        this.onLog(`⚠️ Could not parse action: ${raw.substring(0, 200)}`);
        consecutiveErrors++;
        if (consecutiveErrors >= MAX_ERRORS) return "Agent stopped: too many parse errors.";
        this.cliHistory.push(`Step ${step}: [parse error]`);
        continue;
      }

      const { thought, action, params } = parsed as {
        thought?: string;
        action: string;
        params?: Record<string, any>;
      };

      if (thought) this.onLog(`💭 ${thought}`);
      this.onLog(`🔧 ${action}(${JSON.stringify(params || {}).substring(0, 100)})`);

      if (action === "ask_user") {
        return `ASK_USER:${params?.question || "?"}`;
      }
      if (action === "task_complete") {
        const summary = params?.summary || "Task done";
        this.onLog(`\n✅ Task complete: ${summary}`);
        return `TASK_COMPLETE:${summary}`;
      }

      try {
        const { result } = await executeTool(action, params || {}, this.browser);
        const short = result.length > 200 ? result.substring(0, 200) + "..." : result;
        this.onLog(`  ✓ ${short.split("\n")[0]}`);

        this.cliHistory.push(
          `Step ${step}: ${action}(${JSON.stringify(params || {}).substring(0, 80)}) → ${short}`,
        );

        if (PAGE_CHANGING_ACTIONS.has(action)) {
          await new Promise((r) => setTimeout(r, 400));
          state = await this.browser.getPageContent();
        } else if (action === "read_page") {
          state = result;
        }

        consecutiveErrors = 0;
      } catch (err: any) {
        consecutiveErrors++;
        const msg = err?.message || String(err);
        this.onLog(`  ✗ Error (${consecutiveErrors}/${MAX_ERRORS}): ${msg}`);
        this.cliHistory.push(`Step ${step}: ${action} → ERROR: ${msg}`);
        if (consecutiveErrors >= MAX_ERRORS) {
          return `Agent stopped: too many consecutive errors. Last: ${msg}`;
        }
        try {
          state = await this.browser.getPageContent();
        } catch {}
      }
    }

    this.onLog("⚠️ Max steps reached, stopping agent");
    return "Agent stopped: too many steps without completing the task.";
  }
}
