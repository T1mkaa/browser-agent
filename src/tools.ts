import { Page } from "playwright";
import { BrowserManager } from "./browser";

export const PAGE_CHANGING_ACTIONS = new Set([
  "navigate",
  "click",
  "type_text",
  "go_back",
  "switch_tab",
  "close_tab",
  "dismiss_popups",
  "select_option",
  "press_key",
]);

async function resolveElement(page: Page, params: { index?: number; selector?: string; text?: string }) {
  // Priority: index > selector > text
  if (params.index !== undefined) {
    const selectors = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick], [contenteditable="true"]';
    const allElements = page.locator(selectors);
    // Filter to only visible elements (matching getPageContent logic)
    const count = await allElements.count();
    let visibleIndex = 0;
    for (let i = 0; i < count; i++) {
      const el = allElements.nth(i);
      if (await el.isVisible({ timeout: 200 }).catch(() => false)) {
        if (visibleIndex === params.index) return el;
        visibleIndex++;
      }
    }
    throw new Error(`Element with visible index ${params.index} not found (${visibleIndex} visible elements total)`);
  }
  if (params.selector) {
    const el = page.locator(params.selector).first();
    if (await el.count() === 0) throw new Error(`No element found for selector: ${params.selector}`);
    return el;
  }
  if (params.text) {
    // Try button/link with text first, then any visible element
    const btn = page.getByRole("button", { name: params.text });
    if (await btn.count() > 0 && await btn.first().isVisible({ timeout: 500 }).catch(() => false)) return btn.first();
    const link = page.getByRole("link", { name: params.text });
    if (await link.count() > 0 && await link.first().isVisible({ timeout: 500 }).catch(() => false)) return link.first();
    return page.getByText(params.text, { exact: false }).first();
  }
  throw new Error("No element identifier provided (index, selector, or text)");
}

async function retryAction<T>(fn: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastError: Error | null = null;
  for (let i = 0; i <= maxRetries; i++) {
    try {
      return await fn();
    } catch (error: any) {
      lastError = error;
      if (i < maxRetries) {
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  }
  throw lastError;
}

export async function executeTool(
  toolName: string,
  params: Record<string, any>,
  browser: BrowserManager
): Promise<{ result: string; screenshot?: Buffer }> {
  const page = browser.getPage();

  switch (toolName) {
    case "navigate": {
      let url = params.url as string;
      if (!url.startsWith("http")) url = "https://" + url;
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 20000 });
      await page.waitForTimeout(1500);
      // Auto-dismiss popups after navigation
      const dismissed = await browser.tryDismissPopups();
      let extra = "";
      if (dismissed.length > 0) extra = ` (auto-dismissed ${dismissed.length} popup(s))`;
      return { result: `Navigated to ${page.url()}${extra}` };
    }

    case "click": {
      return retryAction(async () => {
        const el = await resolveElement(page, params);
        await el.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
        await el.click({ timeout: 5000 });
        await page.waitForTimeout(500);
        return { result: "Clicked element successfully" };
      });
    }

    case "type_text": {
      return retryAction(async () => {
        const el = await resolveElement(page, {
          index: params.index,
          selector: params.selector,
        });
        await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
        await el.click({ timeout: 3000 });
        // Triple-click to select all, then type to replace
        await el.click({ clickCount: 3 });
        await page.keyboard.type(params.text, { delay: 20 });
        if (params.pressEnter) {
          await page.waitForTimeout(200);
          await page.keyboard.press("Enter");
          await page.waitForTimeout(1500);
        }
        return { result: `Typed "${params.text}"${params.pressEnter ? " and pressed Enter" : ""}` };
      });
    }

    case "scroll": {
      const amount = params.amount || 500;
      const delta = params.direction === "down" ? amount : -amount;
      await page.mouse.wheel(0, delta);
      await page.waitForTimeout(500);
      return { result: `Scrolled ${params.direction} by ${amount}px` };
    }

    case "go_back": {
      await page.goBack({ timeout: 10000 });
      await page.waitForTimeout(1000);
      return { result: `Went back to ${page.url()}` };
    }

    case "wait": {
      const seconds = Math.min(params.seconds || 2, 10);
      await page.waitForTimeout(seconds * 1000);
      return { result: `Waited ${seconds} seconds` };
    }

    case "screenshot": {
      const buf = await browser.screenshot();
      return { result: "Screenshot taken", screenshot: buf };
    }

    case "read_page": {
      const content = await browser.getPageContent();
      return { result: content };
    }

    case "query_dom": {
      const selector = params.selector as string;
      if (!selector) throw new Error("query_dom requires 'selector'");
      const matches = await page.evaluate((sel: string) => {
        const out: string[] = [];
        const els = document.querySelectorAll(sel);
        const limit = Math.min(els.length, 20);
        for (let i = 0; i < limit; i++) {
          const el = els[i] as HTMLElement;
          const tag = el.tagName.toLowerCase();
          const text = (el.innerText || el.textContent || "").trim().substring(0, 120);
          const id = el.getAttribute("id") || "";
          const cls = el.getAttribute("class") || "";
          const href = el.getAttribute("href") || "";
          const parts = [`<${tag}`];
          if (id) parts.push(`id="${id}"`);
          if (cls) parts.push(`class="${cls.substring(0, 80)}"`);
          if (href) parts.push(`href="${href.substring(0, 120)}"`);
          parts.push(">");
          if (text) parts.push(text);
          parts.push(`</${tag}>`);
          out.push(`[${i}] ${parts.join(" ")}`);
        }
        return { count: els.length, shown: limit, matches: out };
      }, selector);
      const header = `Selector: ${selector} — ${matches.count} match(es)` +
        (matches.count > matches.shown ? `, showing first ${matches.shown}` : "");
      return { result: `${header}\n${matches.matches.join("\n")}` };
    }

    case "select_option": {
      return retryAction(async () => {
        const el = await resolveElement(page, {
          index: params.index,
          selector: params.selector,
        });
        await el.selectOption(params.value);
        return { result: `Selected option "${params.value}"` };
      });
    }

    case "hover": {
      return retryAction(async () => {
        const el = await resolveElement(page, params);
        await el.hover({ timeout: 3000 });
        await page.waitForTimeout(300);
        return { result: "Hovered over element" };
      });
    }

    case "press_key": {
      await page.keyboard.press(params.key);
      await page.waitForTimeout(300);
      return { result: `Pressed key: ${params.key}` };
    }

    case "switch_tab": {
      const result = await browser.switchTab(params.index);
      return { result };
    }

    case "close_tab": {
      const result = await browser.closeTab(params.index);
      return { result };
    }

    case "dismiss_popups": {
      const dismissed = await browser.tryDismissPopups();
      return {
        result: dismissed.length > 0
          ? `Dismissed ${dismissed.length} popup(s)`
          : "No popups found to dismiss",
      };
    }

    case "ask_user": {
      return { result: `ASK_USER:${params.question}` };
    }

    case "task_complete": {
      return { result: `TASK_COMPLETE:${params.summary}` };
    }

    default:
      return { result: `Unknown tool: ${toolName}` };
  }
}
