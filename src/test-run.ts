import "dotenv/config";
import { BrowserManager } from "./browser";
import { Agent, detectMode } from "./agent";

const TASK =
  process.argv[2] ||
  "Open hh.ru and find junior frontend developer vacancies in Moscow. Report the titles of the first 3 results.";

async function main() {
  const mode = detectMode();
  if (mode === "sdk" && !process.env.ANTHROPIC_API_KEY && !process.env.ANTHROPIC_AUTH_TOKEN) {
    console.error("No credentials. See .env.example.");
    process.exit(1);
  }

  console.log("Launching browser...");
  const browser = new BrowserManager();
  await browser.launch();
  const agent = new Agent(browser, (msg) => console.log(msg));

  console.log("Browser ready.\n");

  try {
    const result = await agent.run(TASK);
    console.log("\n📋 Result:", result);
  } catch (error: any) {
    console.error("❌ Error:", error.message);
  } finally {
    await browser.close();
  }
}

main().catch(console.error);
