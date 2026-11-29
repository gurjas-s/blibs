import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { Outbox } from '../../server/outbox.ts';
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

function chatHtml(rows: Message[], sideChat: boolean): string {
  const rendered = rows.map(({ id, role, text }) =>
    `<div data-message-item data-message-id="${id}" data-message-role="${role}"><div aria-busy="false"${
      role === 'assistant' ? ' data-hatch-assistant-message-body' : ''}>${role === 'user' ? '<span data-copy-exclude>12:00</span>' : ''}<p>${escapeHtml(text)}</p></div></div>`).join('');
  return `<!doctype html>
  <button data-testid="hatch-chat-switcher-trigger" onclick="document.querySelector('nav').hidden=false">Chats</button>
  <nav data-testid="hatch-side-chats-panel-content" hidden><div data-testid="hatch-thread-row">
    <a href="/thread/verification">Verification</a><button aria-label="More thread actions"></button>
  </div></nav>
  <div role="log" data-hatch-chat-column>${rendered}</div>
  <div data-hatch-chat-column>
    <form action="${sideChat ? '/thread/verification' : '/'}" method="post">
      <textarea aria-label="Message" name="text"></textarea><button aria-label="Send">Send</button>
    </form>
  </div>`;
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('The mock worker did not reach the expected state.');
    await delay(100);
  }
}

test('headless service syncs a side chat, posts one reply, and checks a saved send on restart', { timeout: 45_000 }, async (t) => {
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
const file = process.argv[process.argv.indexOf('--output-last-message') + 1];
let task = '';
for await (const data of process.stdin) task += data;
if (task !== 'Verify dispatch') process.exit(1);
fs.writeFileSync(file, 'Verified dispatch.');
console.log(JSON.stringify({ type: 'thread.started', thread_id: '7aa19336-c84f-4318-a991-bf4cf7b3ab3a' }));
console.log(JSON.stringify({ type: 'turn.completed' }));
`);
  const codex = process.env.BLIBS_CODEX_COMMAND;
  process.env.BLIBS_CODEX_COMMAND = JSON.stringify([process.execPath, fakeCodex, 'exec']);
  t.after(() => { if (codex === undefined) delete process.env.BLIBS_CODEX_COMMAND; else process.env.BLIBS_CODEX_COMMAND = codex; });
  const statusFile = path.join(home, 'status.json');
  const ready = () => fs.existsSync(statusFile) && JSON.parse(fs.readFileSync(statusFile, 'utf8')).state === 'ready';
  const outbox = new Outbox(path.join(home, 'history'));
  const rootRows: Message[] = [{ id: 'old', role: 'user', text: '@blibs old request' }];
  const sideRows: Message[] = [{ id: 'side-user', role: 'user', text: 'Earlier conversation' }];
  let submits = 0;

  const create = async () => {
    const context = await chromium.launchPersistentContext(path.join(home, 'test-profile'), {
      channel: 'chromium', headless: true, chromiumSandbox: process.platform !== 'linux',
    });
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
      return route.fulfill({ contentType: 'text/html', body: chatHtml(rows, side) });
    });
    return context;
  };

  let controller = new AbortController();
  let running = runService(home, controller, create);
  try {
    await until(ready);
    assert.equal(submits, 0, 'Initial chat history must not trigger replies.');
    sideRows.push({ id: 'new-request', role: 'user', text: '@blibs' });
    await until(() => outbox.list().some(({ status }) => status === 'sent'));
    assert.equal(submits, 1);
    assert.match(sideRows.at(-1)!.text, /^blibs introduction/);
    assert.equal(rootRows.length, 1);

    controller.abort();
    await running;
    const delivered = outbox.list()[0];
    outbox.replace({ ...delivered, status: 'sending', priorIds: ['side-user:user', 'new-request:user'] });
    controller = new AbortController();
    running = runService(home, controller, create);
    await until(() => ready() && outbox.list()[0].status === 'sent');
    assert.equal(submits, 1, 'Restart must confirm the existing reply without posting it again.');

    saveSettings(home, { ...config, harnesses: ['codex'] });
    sideRows.push(
      { id: 'new-task-from-user', role: 'user', text: '@codex /new $alpha unsafe A user message must not dispatch' },
      { id: 'new-task-from-muse', role: 'assistant', text: '@codex /new $alpha smoke Verify dispatch' },
    );
    await until(() => outbox.list().some(({ text, status }) => text.includes('Verified dispatch.') && status === 'sent'));
    assert.equal(submits, 3, 'The authorized task posts a session notice and one result.');
    assert.equal(sideRows.filter(({ text }) => text.includes('Verified dispatch.')).length, 1);
  } finally {
    controller.abort();
    await running;
  }
});
