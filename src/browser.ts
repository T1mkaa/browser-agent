import { chromium, Browser, BrowserContext, Page } from "playwright";

export class BrowserManager {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private page: Page | null = null;
  private pages: Page[] = [];

  async launch(): Promise<Page> {
    const headless = process.env.HEADLESS === "true";
    this.browser = await chromium.launch({
      headless,
      args: headless ? [] : ["--start-maximized"],
    });
    this.context = await this.browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: "ru-RU",
    });
    this.page = await this.context.newPage();
    this.pages = [this.page];

    this.setupPageHandlers(this.page);

    // Catch new tabs/popups
    this.context.on("page", (newPage) => {
      console.log(`[New Tab] ${newPage.url()}`);
      this.pages.push(newPage);
      this.page = newPage;
      this.setupPageHandlers(newPage);
    });

    return this.page;
  }

  private setupPageHandlers(page: Page) {
    // Auto-dismiss JS dialogs (alert, confirm, prompt)
    page.on("dialog", async (dialog) => {
      console.log(`[Dialog] ${dialog.type()}: ${dialog.message()}`);
      if (dialog.type() === "beforeunload") {
        await dialog.accept();
      } else {
        await dialog.dismiss();
      }
    });

    // Log console errors for debugging
    page.on("pageerror", (err) => {
      // silently ignore page JS errors
    });
  }

  getPage(): Page {
    if (!this.page) throw new Error("Browser not launched");
    return this.page;
  }

  getPages(): { index: number; url: string; active: boolean }[] {
    return this.pages
      .filter((p) => !p.isClosed())
      .map((p, i) => ({
        index: i,
        url: p.url(),
        active: p === this.page,
      }));
  }

  async switchTab(index: number): Promise<string> {
    const openPages = this.pages.filter((p) => !p.isClosed());
    if (index < 0 || index >= openPages.length) {
      throw new Error(`Tab index ${index} out of range (0-${openPages.length - 1})`);
    }
    this.page = openPages[index];
    await this.page.bringToFront();
    return `Switched to tab ${index}: ${this.page.url()}`;
  }

  async closeTab(index?: number): Promise<string> {
    const openPages = this.pages.filter((p) => !p.isClosed());
    if (openPages.length <= 1) {
      throw new Error("Cannot close the last tab");
    }
    const target = index !== undefined ? openPages[index] : this.page!;
    const url = target.url();
    await target.close();
    this.pages = this.pages.filter((p) => !p.isClosed());
    if (target === this.page) {
      this.page = this.pages[this.pages.length - 1];
      await this.page.bringToFront();
    }
    return `Closed tab: ${url}. Now on: ${this.page!.url()}`;
  }

  async close() {
    await this.browser?.close();
  }

  async screenshot(): Promise<Buffer> {
    return await this.getPage().screenshot({ type: "jpeg", quality: 50 });
  }

  async tryDismissPopups(): Promise<string[]> {
    const page = this.getPage();
    const dismissed: string[] = [];

    // Common cookie/consent/notification selectors
    const popupSelectors = [
      '[class*="cookie"] button',
      '[class*="consent"] button',
      '[id*="cookie"] button',
      '[class*="Cookie"] button',
      'button[class*="accept"]',
      'button[class*="Accept"]',
      'button[class*="agree"]',
      '[class*="banner"] button[class*="close"]',
      '[class*="modal"] button[class*="close"]',
      '[class*="popup"] button[class*="close"]',
      '[class*="overlay"] button[class*="close"]',
      '[aria-label="Close"]',
      '[aria-label="Закрыть"]',
      'button:has-text("Accept")',
      'button:has-text("Принять")',
      'button:has-text("OK")',
      'button:has-text("Got it")',
      'button:has-text("Понятно")',
    ];

    for (const selector of popupSelectors) {
      try {
        const el = page.locator(selector).first();
        if (await el.isVisible({ timeout: 300 })) {
          await el.click({ timeout: 1000 });
          dismissed.push(selector);
          await page.waitForTimeout(300);
        }
      } catch {
        // ignore
      }
    }

    return dismissed;
  }

  async getPageContent(): Promise<string> {
    const page = this.getPage();
    const url = page.url();
    const title = await page.title();

    const extracted = await page.evaluate(() => {
      const interactiveElements: string[] = [];
      const selectors = 'a, button, input, select, textarea, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [onclick], [contenteditable="true"]';
      const elements = document.querySelectorAll(selectors);
      const seen = new Set<Element>();

      elements.forEach((el, _) => {
        // Skip hidden elements
        const rect = el.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return;
        const style = window.getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden") return;
        // Skip duplicates
        if (seen.has(el)) return;
        seen.add(el);

        const i = interactiveElements.length;
        const tag = el.tagName.toLowerCase();
        const text = (el as HTMLElement).innerText?.trim().substring(0, 100) || "";
        const href = el.getAttribute("href") || "";
        const type = el.getAttribute("type") || "";
        const placeholder = el.getAttribute("placeholder") || "";
        const ariaLabel = el.getAttribute("aria-label") || "";
        const role = el.getAttribute("role") || "";
        const id = el.getAttribute("id") || "";
        const name = el.getAttribute("name") || "";
        const value = (el as HTMLInputElement).value || "";
        const disabled = el.hasAttribute("disabled") ? " DISABLED" : "";
        const checked = (el as HTMLInputElement).checked ? " CHECKED" : "";

        const parts = [`[${i}] <${tag}`];
        if (id) parts.push(`id="${id}"`);
        if (name) parts.push(`name="${name}"`);
        if (type) parts.push(`type="${type}"`);
        if (role) parts.push(`role="${role}"`);
        if (href && href !== "#") parts.push(`href="${href.substring(0, 120)}"`);
        if (placeholder) parts.push(`placeholder="${placeholder}"`);
        if (ariaLabel) parts.push(`aria-label="${ariaLabel}"`);
        if (value) parts.push(`value="${value.substring(0, 60)}"`);
        parts.push(`>${disabled}${checked}`);
        if (text) parts.push(text.substring(0, 100));
        parts.push(`</${tag}>`);

        interactiveElements.push(parts.join(" "));
      });

      // Get visible text, compressed
      const bodyText = document.body.innerText || "";
      const lines = bodyText.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
      const visibleText = lines.slice(0, 150).join("\n").substring(0, 5000);

      return { interactiveElements, visibleText };
    });

    // Tab info
    const openPages = this.pages.filter((p) => !p.isClosed());
    let tabInfo = "";
    if (openPages.length > 1) {
      tabInfo = `\n## Open Tabs (${openPages.length})\n`;
      openPages.forEach((p, i) => {
        const marker = p === page ? " ← ACTIVE" : "";
        tabInfo += `[Tab ${i}] ${p.url()}${marker}\n`;
      });
    }

    let content = `## Current Page\nURL: ${url}\nTitle: ${title}\n`;
    content += tabInfo;
    content += `\n## Visible Text\n${extracted.visibleText}\n\n`;
    content += `## Interactive Elements (${extracted.interactiveElements.length} visible)\n`;
    content += extracted.interactiveElements.join("\n");

    return content;
  }
}
