import type { Page } from 'playwright-core';

export const MUSE_ORIGIN = 'https://muse.ai';
const CHAT_LOG = '[role="log"][data-hatch-chat-column]';
const ROWS = '[data-message-item][data-message-id][data-message-role]';
const SWITCHER = '[data-testid="hatch-chat-switcher-trigger"]';
const CHAT_TOGGLE = `${SWITCHER}:visible, [data-testid="hatch-nav-chat"][aria-expanded="false"]:visible`;
const CHAT_LOADING = '[data-testid="hatch-side-chats-panel-loading"], [data-testid="hatch-side-chats-list-skeleton"]';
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

  async read(waitForHistory = false): Promise<MuseMessage[]> {
    const url = museThread(this.page.url());
    if (!url) return [];
    const log = this.page.locator(`${CHAT_LOG}:visible`).last();
    const messages = log.locator(ROWS);
    if (waitForHistory) await messages.first().waitFor({ state: 'attached', timeout: 4_000 }).catch(() => {});
    const rows = await messages.evaluateAll((nodes) => nodes.slice(-100).flatMap((row) => {
      const id = row.getAttribute('data-message-id');
      const role = row.getAttribute('data-message-role');
      if (!id || (role !== 'user' && role !== 'assistant')) return [];
      // Wait for a complete assistant turn before importing its stable ID.
      if (role === 'assistant' && (row.getAttribute('aria-busy') === 'true' || row.querySelector('[aria-busy="true"]'))) return [];
      const body = role === 'assistant' ? row.querySelector('[data-hatch-assistant-message-body]') : row.querySelector('[aria-busy]');
      let text = ((body ?? row) as HTMLElement).innerText.trim().replace(/\r\n/g, '\n');
      if (role === 'user') {
        for (const excluded of body?.querySelectorAll<HTMLElement>('[data-copy-exclude]') ?? []) {
          const label = excluded.innerText.trim();
          if (label && text.startsWith(label) && /\s/.test(text.charAt(label.length))) {
            text = text.slice(label.length).trimStart();
          }
        }
      }
      return text ? [{ id, role, text }] : [];
    }));
    const ts = Date.now();
    return rows.map(({ id, role, text }) => {
      const messageRole = role === 'assistant' ? 'agent' : 'user';
      return { provider: 'muse', role: messageRole, text, sourceId: `${id}:${messageRole}`, ts, url, identity: 'source-id' };
    });
  }

  async sideChats(timeout = TIMEOUT): Promise<ReturnType<Page['locator']>> {
    const list = this.page.locator(CHAT_LIST);
    if (!await list.isVisible()) {
      const trigger = this.page.locator(CHAT_TOGGLE).first();
      if (!await trigger.isVisible()) return list;
      await trigger.click({ timeout });
    }
    await list.waitFor({ state: 'visible', timeout });
    await list.locator(CHAT_LOADING).first().waitFor({ state: 'hidden', timeout });
    return list;
  }

  /** Visit chats serially in one tab. Reload each thread for messages from other devices. */
  async sweep(
    observe: (messages: MuseMessage[]) => void,
    signal: AbortSignal,
    afterRead?: () => Promise<void>,
  ): Promise<'ready' | 'side-chats-unavailable' | 'signed-out'> {
    if (!await this.navigate(MUSE_ORIGIN + '/')) return 'signed-out';
    observe(await this.read(true));
    await afterRead?.();
    const visited = new Set<string>();
    let incomplete = false;
    for (let index = 0; !signal.aborted; index++) {
      const list = await this.sideChats(4_000).catch((error: unknown) => {
        if (error instanceof Error && error.name === 'TimeoutError') return undefined;
        throw error;
      });
      if (!list) return 'side-chats-unavailable';
      if (!await list.isVisible()) break;
      const row = list.locator(THREADS).nth(index);
      if (!await row.count()) break;
      try {
        const url = await this.selectThread(row);
        if (!url || visited.has(url)) continue;
        visited.add(url);
        if (!await this.navigate(url)) {
          incomplete = true;
          continue;
        }
        observe(await this.read(true));
      } catch {
        incomplete = true;
        if (signal.aborted || !await this.navigate(MUSE_ORIGIN + '/').catch(() => false)) break;
        continue;
      }
      await afterRead?.();
    }
    return incomplete ? 'side-chats-unavailable' : 'ready';
  }

  private async selectThread(row: ReturnType<Page['locator']>): Promise<string | undefined> {
    const link = await row.locator('a[href^="/thread/"]').first().getAttribute('href', { timeout: 250 }).catch(() => null);
    if (link) return museThread(new URL(link, MUSE_ORIGIN).href);
    const before = this.page.url();
    const current = await row.getAttribute('aria-current') === 'page';
    await row.click({ timeout: TIMEOUT });
    if (!current) {
      await this.page.waitForURL((url) => url.href !== before && url.pathname.startsWith('/thread/'), { timeout: TIMEOUT });
    }
    return museThread(this.page.url());
  }

  async prepareReply(thread: string, text: string, knownIds: string[] = []): Promise<{ priorIds: string[]; send: () => Promise<void> }> {
    if (!await this.navigate(thread) || museThread(this.page.url()) !== thread) throw new Error('Muse reply thread is unavailable.');
    const editor = this.page.locator(EDITOR).last();
    await editor.waitFor({ timeout: TIMEOUT });
    const visibleIds = (await this.read(true)).filter(({ role }) => role === 'user').map(({ sourceId }) => sourceId);
    const visible = new Set(visibleIds);
    const priorIds = [...knownIds.filter((id) => !visible.has(id)), ...visibleIds];
    await editor.fill(text, { timeout: TIMEOUT });
    const button = this.page.locator(SEND).last();
    return {
      priorIds,
      send: async () => {
        if (museThread(this.page.url()) !== thread) throw new Error('Muse reply thread changed.');
        if (await button.isVisible()) await button.click({ timeout: TIMEOUT });
        else await editor.press('Enter', { timeout: TIMEOUT });
      },
    };
  }

  async confirmReply(text: string, priorIds: string[], expectedId?: string): Promise<string | undefined> {
    const normalize = (value: string): string => value.trim().replace(/\s+/g, ' ');
    const expected = normalize(text);
    const previous = new Set(priorIds);
    const anchor = priorIds.at(-1);
    for (let attempt = 0; attempt < 10; attempt++) {
      const rows = await this.read();
      const after = anchor ? rows.findIndex(({ sourceId }) => sourceId === anchor) : -1;
      if (!anchor || after >= 0) {
        const result = rows.slice(after + 1).find((item) =>
          item.role === 'user' && !previous.has(item.sourceId)
          && (!expectedId || item.sourceId === expectedId) && normalize(item.text) === expected);
        if (result) return result.sourceId;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 500));
    }
  }
}
