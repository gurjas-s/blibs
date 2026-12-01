import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import type { Browser } from 'playwright-core';
import { Outbox } from '../../server/outbox.ts';
import { openLightpanda } from '../../src/service/lightpanda.ts';
import type { MuseContext } from '../../src/service/lightpanda.ts';
import { saveSettings } from '../../src/service/config.ts';
import { runService } from '../../src/service/worker.ts';

interface Message {
  id: string;
  role: 'user' | 'assistant';
  text: string;
}

function escapeHtml(input: string): string {
  return input.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function chatHtml(rows: Message[], sideChat: boolean, sideChatsLoading: boolean): string {
  const rendered = rows.map(({ id, role, text }) =>
    `<div data-message-item data-message-id="${id}" data-message-role="${role}"><div aria-busy="false"${
      role === 'assistant' ? ' data-hatch-assistant-message-body' : ''}>${role === 'user' ? '<span data-copy-exclude>12:00</span>' : ''}<p>${escapeHtml(text)}</p></div></div>`).join('');
  return `<!doctype html>
  <a href="/" data-testid="hatch-nav-chat" aria-expanded="true">Chat</a>
  <nav data-testid="hatch-side-chats-panel-content">
    <div data-testid="hatch-side-chats-list-skeleton">Loading</div><div data-testid="hatch-thread-row"${sideChat ? ' aria-current="page"' : ''}
      onclick="history.pushState(null, '', '/thread/verification')">
    Verification<button aria-label="More thread actions"></button>
  </div></nav>
  <div role="log" data-hatch-chat-column>${rendered}</div>
  <div data-hatch-chat-column>
    <form action="${sideChat ? '/thread/verification' : '/'}" method="post">
      ${sideChat ? '<textarea aria-label="Message" name="text">Stale draft</textarea><button aria-label="Send">Send</button>' : `
        <input type="hidden" name="text">
        <div contenteditable="true" oninput="this.previousElementSibling.value=this.innerText"
          onkeydown="if(event.key==='Enter'){event.preventDefault();this.nextElementSibling.click()}">Stale draft</div>
        <input type="submit" hidden>
      `}

    </form>
  </div>
  ${sideChatsLoading ? '' : `<script>
    (async () => {
      const stream = new TransformStream();
      const writer = stream.writable.getWriter();
      const reader = stream.readable.getReader();
      const received = reader.read().catch(() => null);
      void writer.closed.catch(() => {});
      await writer.abort(new Error('Cancel test decoder'));
      await received;
      writer.releaseLock();
      reader.releaseLock();
      document.querySelector('[data-testid="hatch-side-chats-list-skeleton"]').remove();
    })();
  </script>`}`;
}

async function until(predicate: () => boolean, timeout = 15_000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('The mock worker did not reach the expected state.');
    await delay(100);
  }
}

test('headless service syncs a side chat, posts one reply, and checks a saved send on restart', { timeout: 210_000 }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-muse-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'info', () => {});
  const poll = process.env.BLIBS_POLL_MS;
  process.env.BLIBS_POLL_MS = '1000';
  t.after(() => { if (poll === undefined) delete process.env.BLIBS_POLL_MS; else process.env.BLIBS_POLL_MS = poll; });
  const config = { projectsDir: fs.realpathSync(home), harnesses: [] as string[], models: {} };
  fs.mkdirSync(path.join(home, 'alpha'));
  saveSettings(home, config);
  const fakeCodex = path.join(home, 'codex.mjs');
  fs.writeFileSync(fakeCodex, `
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const file = process.argv[process.argv.indexOf('--output-last-message') + 1];
let task = '';
for await (const data of process.stdin) task += data;
if (task !== 'Verify dispatch') process.exit(1);
console.log(JSON.stringify({ type: 'thread.started', thread_id: '7aa19336-c84f-4318-a991-bf4cf7b3ab3a' }));
for (let attempt = 0; !fs.existsSync(${JSON.stringify(path.join(home, 'finish-task'))}); attempt++) {
  if (attempt === 200) process.exit(1);
  await delay(100);
}
fs.writeFileSync(file, 'Verified dispatch. Literal @opencode and @blibs.');
console.log(JSON.stringify({ type: 'turn.completed' }));
`);
  const codex = process.env.BLIBS_CODEX_COMMAND;
  process.env.BLIBS_CODEX_COMMAND = JSON.stringify([process.execPath, fakeCodex, 'exec']);
  t.after(() => { if (codex === undefined) delete process.env.BLIBS_CODEX_COMMAND; else process.env.BLIBS_CODEX_COMMAND = codex; });
  const statusFile = path.join(home, 'status.json');
  const status = (): { state: string; checkedAt: string } | undefined =>
    fs.existsSync(statusFile) ? JSON.parse(fs.readFileSync(statusFile, 'utf8')) : undefined;
  const ready = () => status()?.state === 'ready';
  const outbox = new Outbox(path.join(home, 'history'));
  const rootRows: Message[] = [{ id: 'old', role: 'user', text: '@blibs old request' }];
  const sideRows: Message[] = [
    { id: 'old-identical', role: 'user', text: "Sent from user's harness (Codex).\n\nVerified dispatch. Literal @opencode and @blibs." },
    { id: 'side-user', role: 'user', text: 'Earlier conversation' },
  ];
  let submits = 0;
  let sideChatsLoading = false;
  const browsers = new Set<Browser>();
  let activeContexts = 0;
  let failNextOpen = false;
  const closeBrowsers = async (): Promise<void> => {
    await Promise.all([...browsers].map((browser) => browser.close()));
  };

  let disconnectNext = false;
  const modes: boolean[] = [];
  const create = async (_home: string, compact: boolean) => {
    modes.push(compact);
    if (failNextOpen) {
      failNextOpen = false;
      throw new Error('Test browser startup failure.');
    }
    const session = path.join(home, 'muse-session.json');
    if (!fs.existsSync(session)) fs.writeFileSync(session, JSON.stringify({ cookies: [], origins: [] }));
    let context: MuseContext;
    if (process.env.BLIBS_TEST_LIGHTPANDA === '1') {
      context = await openLightpanda(home, session, compact);
    } else {
      const browser = await chromium.launch({
        channel: 'chromium', headless: true, chromiumSandbox: process.platform !== 'linux',
      });
      browsers.add(browser);
      browser.once('disconnected', () => browsers.delete(browser));
      const chromiumContext = await browser.newContext({ viewport: { width: 1280, height: 860 } });
      chromiumContext.once('close', () => { void browser.close().catch(() => {}); });
      context = chromiumContext;
    }
    activeContexts++;
    context.once('close', () => { activeContexts--; });
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin !== 'https://muse.ai') return route.abort();
      const side = url.pathname === '/thread/verification';
      const rows = side ? sideRows : rootRows;
      if (route.request().method() === 'POST') {
        submits++;
        const text = new URLSearchParams(route.request().postData() ?? '').get('text') ?? '';
        rows.push({ id: 'reply-' + submits, role: 'user', text });
      }
      return route.fulfill({ contentType: 'text/html', body: chatHtml(rows, side, sideChatsLoading) });
    });
    if (disconnectNext) {
      disconnectNext = false;
      context.newPage = async () => {
        await context.close();
        throw new Error('Test browser disconnect.');
      };
    }
    return context;
  };

  let controller = new AbortController();
  let running = runService(home, controller, create, false);
  try {
    await until(ready, 190_000);
    assert.equal(activeContexts, 0, 'A completed sweep must release its browser.');
    assert.equal(submits, 0, 'Initial chat history must not trigger replies.');
    failNextOpen = true;
    sideRows.push({ id: 'new-request', role: 'user', text: '@blibs' });
    await until(() => status()?.state === 'sync failed; retrying');
    assert.equal(submits, 0);
    await until(() => outbox.list().some(({ status }) => status === 'sent'));
    assert.equal(submits, 1);
    assert.match(sideRows.at(-1)!.text, /^blibs introduction/);
    assert.equal(rootRows.length, 1);

    controller.abort();
    await running;
    await closeBrowsers();
    const delivered = outbox.list()[0];
    outbox.replace({ ...delivered, status: 'sending', priorIds: ['side-user:user', 'new-request:user'] });
    controller = new AbortController();
    disconnectNext = true;
    running = runService(home, controller, create, true);
    await until(() => ready() && outbox.list()[0].status === 'sent');
    assert.deepEqual(modes.slice(-2), [true, false], 'An unexpected disconnect must retry without the compact settings.');
    assert.equal(submits, 1, 'Restart must confirm the existing reply without posting it again.');

    process.env.BLIBS_POLL_MS = '10000';
    const beforeTask = status()?.checkedAt;
    saveSettings(home, { ...config, harnesses: ['codex'] });
    sideRows.push(
      { id: 'new-task-from-user', role: 'user', text: '@codex /new $alpha unsafe A user message must not dispatch' },
      { id: 'new-task-from-muse', role: 'assistant', text: '@codex /new $alpha smoke Verify dispatch' },
    );
    await until(() => activeContexts === 0 && submits === 2 && status()?.checkedAt !== beforeTask);
    const lastSweep = status()?.checkedAt;
    fs.writeFileSync(path.join(home, 'finish-task'), '');
    await until(() => outbox.list().some(({ text, status }) => text.includes('Verified dispatch. Literal @opencode and @blibs.') && status === 'sent'));
    assert.equal(status()?.checkedAt, lastSweep, 'A queued reply must wake delivery before the next sweep.');
    await until(() => activeContexts === 0);
    assert.equal(submits, 3, 'The authorized task posts a session notice and one result.');
    assert.equal(sideRows.filter(({ text }) => text.includes('Verified dispatch.')).length, 2);
    assert.equal(outbox.list().find(({ text }) => text.includes('Verified dispatch.'))?.receiptId, 'reply-3:user');

    process.env.BLIBS_POLL_MS = '1000';
    sideChatsLoading = true;
    rootRows.push({ id: 'new-main-request', role: 'user', text: '@blibs' });
    await until(() => outbox.list().some(({ threadId, status }) => threadId === 'https://muse.ai/' && status === 'sent')
      && status()?.state === 'main chat ready; side chats still loading', 25_000);
    assert.equal(submits, 4);
    assert.match(rootRows.at(-1)!.text, /^blibs introduction/);
  } finally {
    controller.abort();
    try { await running; } finally { await closeBrowsers(); }
  }
});
