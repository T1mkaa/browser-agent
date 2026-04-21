import "dotenv/config";
import * as readline from "readline";
import { BrowserManager } from "./browser";
import { Agent, detectMode } from "./agent";

function assertCredentials(mode: "sdk" | "cli") {
  if (mode === "cli") return; // claude CLI handles its own auth
  if (!process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error(
      "No credentials found. Set ANTHROPIC_API_KEY in .env, or ANTHROPIC_AUTH_TOKEN + ANTHROPIC_BASE_URL for an alternate backend, or set USE_CLAUDE_CLI=true to use the `claude` CLI. See .env.example.",
    );
    process.exit(1);
  }
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

function prompt(question: string): Promise<string> {
  return new Promise((resolve) => rl.question(question, (answer) => resolve(answer.trim())));
}

async function main() {
  const mode = detectMode();
  assertCredentials(mode);

  console.log("╔══════════════════════════════════════════╗");
  console.log("║   AI Browser Agent                       ║");
  console.log(`║   Mode: ${mode === "sdk" ? "SDK (native tool use + cache)  " : "CLI (claude binary, JSON actions)"} ║`);
  console.log("╚══════════════════════════════════════════╝\n");

  console.log("Launching browser...");
  const browser = new BrowserManager();
  await browser.launch();
  const agent = new Agent(browser, (msg) => console.log(msg));

  console.log("Browser ready.\n");
  console.log('Type a task for the agent (or "quit" to exit).\n');

  let waitingForAnswer = false;

  while (true) {
    const input = await prompt(waitingForAnswer ? "Your answer: " : "📝 Task: ");

    if (input.toLowerCase() === "quit" || input.toLowerCase() === "exit") {
      console.log("\nClosing browser...");
      await browser.close();
      rl.close();
      break;
    }
    if (!input) continue;

    try {
      const result = await agent.run(input);

      if (result.startsWith("ASK_USER:")) {
        waitingForAnswer = true;
      } else {
        waitingForAnswer = false;
        console.log("\n" + "─".repeat(50));
        console.log("Ready for next task.\n");
      }
    } catch (error: any) {
      console.error(`\n❌ Error: ${error.message}`);
      console.log("Ready for next task.\n");
      waitingForAnswer = false;
    }
  }
}

main().catch(console.error);
