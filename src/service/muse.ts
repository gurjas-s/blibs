export const MUSE_ORIGIN = 'https://muse.ai';
const CHAT_LOG = '[role="log"][data-hatch-chat-column]';
const ROWS = '[data-message-item][data-message-id][data-message-role]';
const SWITCHER = '[data-testid="hatch-chat-switcher-trigger"]';
const CHAT_TOGGLE = `${SWITCHER}, [data-testid="hatch-nav-chat"][aria-expanded="false"]`;
const CHAT_LOADING = '[data-testid="hatch-side-chats-panel-loading"], [data-testid="hatch-side-chats-list-skeleton"]';
const CHAT_LIST = '[data-testid="hatch-side-chats-panel-content"]';
const THREADS = '[data-testid="hatch-thread-row"]:has(button[aria-label="More thread actions"])';
const EDITOR = '[data-hatch-chat-column] [contenteditable="true"], [data-hatch-chat-column] textarea[aria-label="Message"]';
const SEND = 'button[aria-label="Send" i], button[data-testid="hatch-composer-send-button"]';
const READY = `${SWITCHER}, ${CHAT_LOG}`;
const TIMEOUT = 12_000;

export interface MusePage {
  goto(url: string, options?: { waitUntil?: 'domcontentloaded'; timeout?: number }): Promise<unknown>;
  url(): string;
  isClosed(): boolean;
  evaluate<R, A>(pageFunction: (arg: A) => R | Promise<R>, arg: A): Promise<R>;
  evaluate<R>(pageFunction: () => R | Promise<R>): Promise<R>;
  keyboard: {
    insertText(text: string): Promise<void>;
    press(key: string): Promise<void>;
  };
}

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
  private readonly page: MusePage;

  constructor(page: MusePage) {
    this.page = page;
  }

  private async waitFor(probe: () => Promise<boolean>, timeout = TIMEOUT): Promise<void> {
    const deadline = Date.now() + timeout;
    while (!this.page.isClosed()) {
      if (await probe().catch(() => false)) return;
      if (Date.now() >= deadline) {
        const error = new Error('Timed out waiting for Muse page state.');
        error.name = 'TimeoutError';
        throw error;
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 100));
    }
    throw new Error('Muse page closed.');
  }

  async navigate(target: string): Promise<boolean> {
    const thread = museThread(target);
    if (!thread) return false;
    await this.page.goto(thread, { waitUntil: 'domcontentloaded', timeout: TIMEOUT });
    return await this.ready() && museThread(this.page.url()) === thread;
  }

  async ready(timeout = TIMEOUT): Promise<boolean> {
    try {
      await this.waitFor(() => this.page.evaluate((selector) =>
        Array.from(document.querySelectorAll(selector)).some((node) => {
          if (!(node instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(node);
          if (style.display === 'none' || style.visibility !== 'visible') return false;
          if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }), READY), timeout);
      return Boolean(museThread(this.page.url()));
    } catch { return false; }
  }

  async read(waitForHistory = false): Promise<MuseMessage[]> {
    const url = museThread(this.page.url());
    if (!url) return [];
    if (waitForHistory) {
      await this.waitFor(() => this.page.evaluate(({ chatLog, rowsSelector }) => {
        const log = Array.from(document.querySelectorAll(chatLog)).filter((node): node is HTMLElement => {
          if (!(node instanceof HTMLElement)) return false;
          const style = window.getComputedStyle(node);
          if (style.display === 'none' || style.visibility !== 'visible') return false;
          if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
          const rect = node.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0;
        }).at(-1);
        return Boolean(log?.querySelector(rowsSelector));
      }, { chatLog: CHAT_LOG, rowsSelector: ROWS }), 4_000).catch(() => {});
    }
    const rows = await this.page.evaluate(({ chatLog, rowsSelector, thread }) => {
      if (location.origin + location.pathname !== thread) return [];
      const log = Array.from(document.querySelectorAll(chatLog)).filter((node): node is HTMLElement => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility !== 'visible') return false;
        if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }).at(-1);
      if (!log) return [];
      return Array.from(log.querySelectorAll(rowsSelector)).slice(-100).flatMap((row) => {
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
      });
    }, { chatLog: CHAT_LOG, rowsSelector: ROWS, thread: url }).catch(() => []);
    const ts = Date.now();
    return rows.map(({ id, role, text }) => {
      const messageRole = role === 'assistant' ? 'agent' : 'user';
      return { provider: 'muse', role: messageRole, text, sourceId: `${id}:${messageRole}`, ts, url, identity: 'source-id' };
    });
  }

  async sideChats(timeout = TIMEOUT): Promise<boolean> {
    const opened = await this.page.evaluate(({ listSelector, toggleSelector }) => {
      if (Array.from(document.querySelectorAll(listSelector)).some((node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility !== 'visible') return false;
        if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })) return true;
      const trigger = Array.from(document.querySelectorAll(toggleSelector)).find((node): node is HTMLElement => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility !== 'visible') return false;
        if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (!trigger) return false;
      trigger.click();
      return true;
    }, { listSelector: CHAT_LIST, toggleSelector: CHAT_TOGGLE });
    if (!opened) return false;
    await this.waitFor(() => this.page.evaluate(({ listSelector, loadingSelector }) => {
      const list = Array.from(document.querySelectorAll(listSelector)).find((node): node is HTMLElement => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility !== 'visible') return false;
        if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
      if (!list) return false;
      return !Array.from(list.querySelectorAll(loadingSelector)).some((node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility !== 'visible') return false;
        if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      });
    }, { listSelector: CHAT_LIST, loadingSelector: CHAT_LOADING }), timeout);
    return true;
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
      const ready = await this.sideChats(4_000).catch((error: unknown) => {
        if (error instanceof Error && error.name === 'TimeoutError') return undefined;
        throw error;
      });
      if (ready === undefined) return 'side-chats-unavailable';
      if (!ready) break;
      try {
        const url = await this.selectThread(index);
        if (url === null) break;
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

  private async selectThread(index: number): Promise<string | null | undefined> {
    const before = this.page.url();
    const step = await this.page.evaluate(({ listSelector, threadsSelector, rowIndex }) => {
      const list = document.querySelector(listSelector);
      const row = list?.querySelectorAll<HTMLElement>(threadsSelector)[rowIndex];
      if (!row) return { kind: 'done' as const };
      const link = row.querySelector('a[href^="/thread/"]')?.getAttribute('href');
      if (link) return { kind: 'link' as const, link };
      if (row.getAttribute('aria-current') === 'page') return { kind: 'current' as const };
      row.click();
      return { kind: 'click' as const };
    }, { listSelector: CHAT_LIST, threadsSelector: THREADS, rowIndex: index });
    if (step.kind === 'done') return null;
    if (step.kind === 'link') return museThread(new URL(step.link, MUSE_ORIGIN).href);
    if (step.kind === 'current') return museThread(before);
    let target: string | undefined;
    await this.waitFor(async () => {
      const href = await this.page.evaluate(() => location.href);
      target = href === before ? undefined : museThread(href);
      return Boolean(target?.startsWith(MUSE_ORIGIN + '/thread/'));
    });
    return target;
  }

  async prepareReply(thread: string, text: string, knownIds: string[] = []): Promise<{ priorIds: string[]; send: () => Promise<void> }> {
    if (!await this.navigate(thread) || museThread(this.page.url()) !== thread) throw new Error('Muse reply thread is unavailable.');
    await this.waitFor(() => this.page.evaluate((selector) =>
      Array.from(document.querySelectorAll(selector)).some((node) => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility !== 'visible') return false;
        if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }), EDITOR));
    const visibleIds = (await this.read(true)).filter(({ role }) => role === 'user').map(({ sourceId }) => sourceId);
    const visible = new Set(visibleIds);
    const priorIds = [...knownIds.filter((id) => !visible.has(id)), ...visibleIds];
    const focused = await this.page.evaluate(({ selector, target }) => {
      if (location.origin + location.pathname !== target) return false;
      const editor = Array.from(document.querySelectorAll(selector)).filter((node): node is HTMLElement => {
        if (!(node instanceof HTMLElement)) return false;
        const style = window.getComputedStyle(node);
        if (style.display === 'none' || style.visibility !== 'visible') return false;
        if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      }).at(-1);
      if (!editor) return false;
      if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
        editor.focus();
        editor.select();
      } else {
        editor.focus();
        const range = document.createRange();
        range.selectNodeContents(editor);
        const selection = window.getSelection();
        selection?.removeAllRanges();
        selection?.addRange(range);
      }
      return true;
    }, { selector: EDITOR, target: thread });
    if (!focused) throw new Error('Muse composer is unavailable.');
    if (text) await this.page.keyboard.insertText(text);
    // Muse can show an enabled Send button before it accepts the new draft.
    // Wait before recording an attempt so a lost page is safe to retry.
    await new Promise<void>((resolve) => setTimeout(resolve, 2_000));
    await this.waitFor(() => this.page.evaluate(({ selector, send, target, draft }) => {
      if (location.origin + location.pathname !== target) throw new Error('Muse reply thread changed.');
      const editor = document.activeElement;
      if (!editor?.matches(selector)) return false;
      if (editor instanceof HTMLTextAreaElement && editor.value !== draft.replace(/\r\n?/g, '\n')) return false;
      return !Array.from(document.querySelectorAll(send)).some((button) =>
        button.getBoundingClientRect().width > 0 && button.matches(':disabled, [aria-disabled="true"]'));
    }, { selector: EDITOR, send: SEND, target: thread, draft: text }));
    return {
      priorIds,
      send: async () => {
        if (museThread(this.page.url()) !== thread) throw new Error('Muse reply thread changed.');
        const clicked = await this.page.evaluate(({ sendSelector, editorSelector, target }) => {
          if (location.origin + location.pathname !== target) throw new Error('Muse reply thread changed.');
          const button = Array.from(document.querySelectorAll(sendSelector)).filter((node): node is HTMLElement => {
            if (!(node instanceof HTMLElement)) return false;
            const style = window.getComputedStyle(node);
            if (style.display === 'none' || style.visibility !== 'visible') return false;
            if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
            const rect = node.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }).at(-1);
          if (button) {
            button.click();
            return true;
          }
          const editor = Array.from(document.querySelectorAll(editorSelector)).filter((node): node is HTMLElement => {
            if (!(node instanceof HTMLElement)) return false;
            const style = window.getComputedStyle(node);
            if (style.display === 'none' || style.visibility !== 'visible') return false;
            if (typeof node.checkVisibility === 'function' && !node.checkVisibility()) return false;
            const rect = node.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          }).at(-1);
          if (!editor) throw new Error('Muse composer is unavailable.');
          editor.focus();
          return false;
        }, { sendSelector: SEND, editorSelector: EDITOR, target: thread });
        if (!clicked) await this.page.keyboard.press('Enter');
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
