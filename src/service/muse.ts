import type { Page } from 'playwright-core';

export const MUSE_ORIGIN = 'https://muse.ai';
const CHAT_LOG = '[role="log"][data-hatch-chat-column]';
const ROWS = '[data-message-item][data-message-id][data-message-role]';
const SWITCHER = '[data-testid="hatch-chat-switcher-trigger"]';
const CHAT_LIST = '[data-testid="hatch-side-chats-panel-content"]';
const THREADS = '[data-testid="hatch-thread-row"]:has(button[aria-label="More thread actions"])';
const EDITOR = '[data-hatch-chat-column] [contenteditable="true"]:visible, [data-hatch-chat-column] textarea[aria-label="Message"]:visible';
const SEND = 'button[aria-label="Send" i]:visible, button[data-testid="hatch-composer-send-button"]:visible';
const READY = `${SWITCHER}:visible, ${CHAT_LOG}:visible`;
const TIMEOUT = 12_000;

export interface MuseMessage {
  provider: 'muse';
  role: 'agent' | 'user';
  text: string;
  sourceId: string;
  identity: 'source-id';
  ts: number;
  url: string;
}

export function museThread(input: string): string | undefined {
  try {
    const url = new URL(input);
    if (url.origin !== MUSE_ORIGIN || url.username || url.password) return;
    if (url.pathname !== '/' && !/^\/thread\/[^/]+\/?$/.test(url.pathname)) return;
    return url.origin + url.pathname;
  } catch { return; }
}

export class MuseBrowser {
  private readonly page: Page;

  constructor(page: Page) {
    this.page = page;
  }

  async navigate(target: string): Promise<boolean> {
    const thread = museThread(target);
    if (!thread) return false;
    await this.page.goto(thread, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
    return await this.ready() && museThread(this.page.url()) === thread;
  }

  async park(): Promise<void> {
    await this.page.goto('about:blank', { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
  }

  async ready(timeout = TIMEOUT): Promise<boolean> {
    try {
      await this.page.locator(READY).first().waitFor({ state: 'visible', timeout });
      return Boolean(museThread(this.page.url()));
    } catch { return false; }
  }

  async read(): Promise<MuseMessage[]> {
    const url = museThread(this.page.url());
    if (!url) return [];
    const log = this.page.locator(`${CHAT_LOG}:visible`).last();
    const rows = await log.locator(ROWS).evaluateAll((nodes) => nodes.slice(-100).flatMap((row) => {
      const id = row.getAttribute('data-message-id');
      const role = row.getAttribute('data-message-role');
      if (!id || (role !== 'user' && role !== 'assistant')) return [];
      // Wait for a complete assistant turn before importing its stable ID.
      if (role === 'assistant' && (row.getAttribute('aria-busy') === 'true' || row.querySelector('[aria-busy="true"]'))) return [];
      const body = role === 'assistant' ? row.querySelector('[data-hatch-assistant-message-body]') : row.querySelector('[aria-busy] p');
      const text = ((body ?? row) as HTMLElement).innerText.trim().replace(/\r\n/g, '\n');
      return text ? [{ id, role, text }] : [];
    }));
    const ts = Date.now();
    return rows.map(({ id, role, text }) => {
      const messageRole = role === 'assistant' ? 'agent' : 'user';
      return { provider: 'muse', role: messageRole, text, sourceId: `${id}:${messageRole}`, ts, url, identity: 'source-id' };
    });
  }

  /** Visit chats serially in one tab. Reload each thread for messages from other devices. */
  async sweep(observe: (messages: MuseMessage[]) => void, signal: AbortSignal): Promise<boolean> {
    if (!await this.navigate(MUSE_ORIGIN + '/')) return false;
    observe(await this.read());
    const visited = new Set<string>();
    for (let index = 0; !signal.aborted; index++) {
      const trigger = this.page.locator(SWITCHER).first();
      if (!await trigger.isVisible()) break;
      const list = this.page.locator(CHAT_LIST);
      if (!await list.isVisible()) await trigger.click({ timeout: TIMEOUT });
      await list.waitFor({ state: 'visible', timeout: TIMEOUT });
      await list.locator('[data-testid="hatch-side-chats-panel-loading"]').waitFor({ state: 'hidden', timeout: TIMEOUT });
      const thread = list.locator(THREADS).nth(index);
      if (!await thread.count()) break;
      const link = await thread.locator('a[href^="/thread/"]').first().getAttribute('href', { timeout: 250 }).catch(() => null);
      if (link) {
        const url = museThread(new URL(link, MUSE_ORIGIN).href);
        if (!url || visited.has(url)) continue;
        visited.add(url);
        if (await this.navigate(url)) observe(await this.read());
        continue;
      }
      const before = this.page.url();
      const current = await thread.getAttribute('aria-current') === 'page';
      await thread.click({ timeout: TIMEOUT });
      if (!current) await this.page.waitForURL((url) => url.href !== before && url.pathname.startsWith('/thread/'), { timeout: TIMEOUT });
      const url = museThread(this.page.url());
      if (!url || visited.has(url)) continue;
      visited.add(url);
      if (await this.navigate(url)) observe(await this.read());
    }
    return true;
  }

  async prepareReply(thread: string, text: string): Promise<{ priorIds: string[]; send: () => Promise<void> }> {
    if (!await this.navigate(thread) || museThread(this.page.url()) !== thread) throw new Error('Muse reply thread is unavailable.');
    const editor = this.page.locator(EDITOR).last();
    await editor.waitFor({ timeout: TIMEOUT });
    await editor.fill(text, { timeout: TIMEOUT });
    const button = this.page.locator(SEND).last();
    const priorIds = (await this.read()).filter(({ role }) => role === 'user').map(({ sourceId }) => sourceId);
    return {
      priorIds,
      send: async () => {
        if (museThread(this.page.url()) !== thread) throw new Error('Muse reply thread changed.');
        if (await button.isVisible()) await button.click({ timeout: TIMEOUT });
        else await editor.press('Enter', { timeout: TIMEOUT });
      },
    };
  }

  async confirmReply(text: string, priorIds: string[]): Promise<boolean> {
    const normalize = (value: string): string => value.trim().replace(/\s+/g, ' ');
    const expected = normalize(text);
    for (let attempt = 0; attempt < 10; attempt++) {
      if ((await this.read()).some((item) =>
        item.role === 'user' && !priorIds.includes(item.sourceId) && normalize(item.text) === expected)) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
    return false;
  }
}
