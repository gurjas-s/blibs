// Headless test harness for the desktop app (no display needed).
// Stubs the `electron` module, boots the real backend + static server,
// and drives the real outbox/import HTTP loop with fake vendor views.
//
// Run: npm test  (builds first, so this always exercises fresh output)
import Module from 'node:module';
import { createRequire } from 'node:module';
import assert from 'node:assert';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { mock } from 'node:test';
import type * as MainApi from './index.ts';

process.env.BLIBS_NO_AUTOSTART = '1';
const dataDir = mkdtempSync(path.join(tmpdir(), 'blibs-harness-'));
process.env.BLIBS_DATA_DIR = dataDir;
async function freePort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return address.port;
}
process.env.PROXY_PORT = String(await freePort());
process.env.BLIBS_UI_PORT = String(await freePort());
const backend = `http://127.0.0.1:${process.env.PROXY_PORT}`;
const panel = `http://127.0.0.1:${process.env.BLIBS_UI_PORT}`;

interface SentMsg {
  channel: string;
  msg: { reqId: string; text?: string; [key: string]: unknown };
}

const sentToViews: SentMsg[] = [];
const menuTemplates: unknown[][] = [];
// Unique per run: the import store dedupes identical texts across runs.
const MARKER = `harness scraped line ${Date.now().toString(36)}`;
const MUSE_URL = 'https://muse.ai/';
const ipcMain = new EventEmitter();

class RefreshWindow {
  static onLoad: (url: string) => Promise<void> = async () => {};
  static destroyed = 0;
  private url = '';
  readonly webContents = {
    mainFrame: {},
    isDestroyed: () => false,
    loadURL: async (url: string) => {
      this.url = url;
      await RefreshWindow.onLoad(url);
    },
    stop() {},
    setWindowOpenHandler() {},
    send: (channel: string, msg: SentMsg['msg']) => {
      const collect = channel === 'blibs:collect-now';
      ipcMain.emit(
        collect ? 'blibs:collect-result' : 'blibs:muse:side-chat',
        { sender: this.webContents, senderFrame: this.webContents.mainFrame },
        collect ? { reqId: msg.reqId, url: this.url, items: [
          { provider: 'muse', role: 'user', text: 'Refreshed after a stalled load', url: this.url, sourceId: 'refresh-recovered' },
        ] } : { reqId: msg.reqId },
      );
    },
  };
  isDestroyed() { return false; }
  destroy() { RefreshWindow.destroyed++; }
}

// Stub `electron` before the compiled main process module loads. The build
// output is CommonJS, so patching CJS resolution intercepts its require().
const stub = {
  app: {
    whenReady: async () => {}, on() {}, quit() {}, commandLine: { appendSwitch() {} },
    name: 'Electron',
    setName(name: string) { this.name = name; },
    getName() { return this.name; },
    setAppUserModelId() {},
    setAboutPanelOptions() {},
    getVersion: () => '0.1.0',
    isPackaged: false,
    dock: { setIcon() {} },
  },
  BrowserWindow: RefreshWindow,
  BrowserView: class { setBounds() {} },
  Menu: {
    buildFromTemplate: (template: unknown[]) => {
      menuTemplates.push(template);
      return {};
    },
    setApplicationMenu() {},
  },
  ipcMain,
  nativeImage: { createFromPath: () => ({ isEmpty: () => false }) },
};
const mod = Module as unknown as { _load: (...args: unknown[]) => unknown };
const origLoad = mod._load.bind(Module);
mod._load = function (req: unknown, ...rest: unknown[]): unknown {
  if (req === 'electron') return stub;
  return origLoad(req, ...rest);
};

const require = createRequire(import.meta.url);
const api = require('../../build/main/index.js') as typeof MainApi;

function fakeView(): unknown {
  return {
    isDestroyed: () => false,
    webContents: {
      getURL: () => MUSE_URL,
      isDestroyed: () => false,
      loadURL() {},
      send(channel: string, msg: SentMsg['msg']) {
        sentToViews.push({ channel, msg });
        const done = (api._pending as Map<string, (r: unknown) => void>).get(msg.reqId);
        if (!done) return;
        if (channel === 'blibs:send') done({ reqId: msg.reqId, ok: true, method: 'test-button' });
        if (channel === 'blibs:collect-now') {
          done({
            reqId: msg.reqId, ok: true,
            items: [{ provider: 'grok', role: 'agent', text: MARKER, ts: Date.now() }],
            debug: { used: 'test' },
          });
        }
      },
    },
  };
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

try {
  // 1. branding: app name, menu, About item, and the committed icon files
  assert.equal(api.APP_NAME, 'blibs', 'app name');
  assert.equal(stub.app.getName(), 'blibs', 'the app name is set before ready');
  api.buildMenu();
  const menu = menuTemplates.at(-1) as Array<{ label?: string }>;
  assert.ok(JSON.stringify(menu).includes('About blibs'), 'the menu has an About blibs item');
  if (process.platform === 'darwin') {
    assert.equal(menu[0]?.label, 'blibs', 'the menu bar shows blibs');
  }
  assert.ok(existsSync(api.APP_ICON_PNG), 'the window icon PNG exists');
  assert.ok(existsSync(api.APP_ICON_DOCK), 'the Dock icon PNG exists');
  assert.ok(existsSync(api.APP_ICON_ICNS), 'the macOS icon exists');
  console.log('ok  - app name, menu, About, and icon assets');

  // 2. backend boots, health ok
  api.startProxy();
  await sleep(1500);
  let r = (await fetch(`${backend}/api/health`).then((x) => x.json())) as unknown;
  assert.deepStrictEqual(r, { ok: true }, 'backend health');
  console.log('ok  - backend boots + health');

  // 3. static server serves the panel and proxies /api
  api.startStatic();
  await sleep(500);
  const html = await fetch(`${panel}/`).then((x) => x.text());
  assert.ok(html.includes('blibs'), 'panel html served');
  r = await fetch(`${panel}/api/health`).then((x) => x.json());
  assert.deepStrictEqual(r, { ok: true }, 'static /api proxy');
  console.log('ok  - static panel + /api fan-out');

  // 4. outbox loop with a long message and a fake vendor view
  const longReply = '😀'.repeat(100_000);
  await fetch(`${backend}/api/outbox`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'muse', text: longReply }),
  });
  (api._views as Map<string, unknown>).set('muse', fakeView());
  const d = await api.drainOutbox('harness');
  assert.strictEqual(d.drained, 1, 'one item drained');
  const posted = sentToViews.find((s) => s.channel === 'blibs:send');
  assert.ok(posted && posted.msg.text === longReply, 'view received exact text');
  r = (await fetch(`${backend}/api/outbox`).then((x) => x.json())) as {
    items: Array<{ status: string }>;
  };
  assert.strictEqual(r.items[r.items.length - 1].status, 'sent', 'acked as sent');
  console.log('ok  - outbox enqueue -> view send -> ack');

  // Two drains can start together from a scrape and a timer. Only one may send.
  await fetch(`${backend}/api/outbox`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ provider: 'muse', text: 'serialized drain' }),
  });
  const [first, second] = await Promise.all([
    api.drainOutbox('parallel-a'),
    api.drainOutbox('parallel-b'),
  ]);
  const serialized = sentToViews.filter(
    (entry) => entry.channel === 'blibs:send' && entry.msg.text === 'serialized drain',
  );
  assert.strictEqual(serialized.length, 1, 'one parallel drain types the item once');
  assert.strictEqual(first.drained + second.drained, 1, 'one parallel drain owns the item');
  console.log('ok  - parallel outbox drains send once');

  const enqueue = async (text: string, threadId?: string): Promise<string> => {
    const response = await fetch(`${backend}/api/outbox`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: 'muse', text, threadId }),
    });
    assert.equal(response.status, 200);
    return (await response.json() as { id: string }).id;
  };
  const blockedId = await enqueue('reply for an unresponsive thread', MUSE_URL + 'thread/slow');
  await enqueue('reply for the ready thread');
  const deliveryView = fakeView() as { webContents: {
    loadURL: () => Promise<void>;
    stop: () => void;
  } };
  const { promise: deliveryStarted, resolve: startDelivery } = Promise.withResolvers<void>();
  deliveryView.webContents.loadURL = () => {
    startDelivery();
    return new Promise(() => {});
  };
  let stopped = false;
  deliveryView.webContents.stop = () => { stopped = true; };
  (api._views as Map<string, unknown>).set('muse', deliveryView);

  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const drain = api.drainOutbox('harness');
    await deliveryStarted;
    mock.timers.tick(20_000);
    assert.ok(stopped, 'timed-out delivery navigation was canceled');
    assert.equal((await drain).drained, 1, 'the ready reply was delivered');
  } finally {
    mock.timers.reset();
  }
  const { items } = await (await fetch(`${backend}/api/outbox`)).json() as {
    items: Array<{ id: string; status: string; error?: string }>;
  };
  const blocked = items.find(({ id }) => id === blockedId);
  assert.equal(blocked?.status, 'failed');
  assert.match(blocked?.error ?? '', /navigation timed out/i);
  assert.ok(!sentToViews.some((entry) => entry.msg.text === 'reply for an unresponsive thread'));
  await enqueue('reply on the next drain');
  assert.equal((await api.drainOutbox('harness')).drained, 1);
  assert.equal(sentToViews.filter((entry) => entry.msg.text === 'reply for the ready thread').length, 1);
  console.log('ok  - stalled delivery navigation releases the outbox');

  const { promise: refreshStarted, resolve: startRefresh } = Promise.withResolvers<void>();
  RefreshWindow.onLoad = () => {
    startRefresh();
    return new Promise(() => {});
  };
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const refresh = api.refreshRelayView();
    await refreshStarted;
    mock.timers.tick(20_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(RefreshWindow.destroyed, 1, 'timed-out refresh window was destroyed');
    await refresh;
  } finally {
    mock.timers.reset();
  }
  RefreshWindow.onLoad = async () => {};
  await api.refreshRelayView();
  assert.equal(RefreshWindow.destroyed, 2, 'the next refresh created and finished a new window');
  const refreshed = await (await fetch(`${backend}/api/imports`)).json() as {
    imports: Array<{ text: string }>;
  };
  assert.ok(refreshed.imports.some(({ text }) => text === 'Refreshed after a stalled load'));
  console.log('ok  - stalled refresh navigation releases the background refresh');

  // 5. sweep relays scraped items into the import store
  (api._views as Map<string, unknown>).set('grok', fakeView());
  const s = await api.sweep('harness');
  assert.ok(s.added >= 1, 'sweep relayed items');
  r = (await fetch(`${backend}/api/imports`).then((x) => x.json())) as {
    imports: Array<{ text: string }>;
  };
  assert.ok(r.imports.some((m) => m.text === MARKER), 'import store has scrape');
  console.log('ok  - sweep collect -> import store');

  await api.shutdown();
  rmSync(dataDir, { recursive: true, force: true });
  console.log('ALL DESKTOP HARNESS TESTS PASSED');
  process.exit(0);
} catch (e) {
  console.error('HARNESS FAILED:', e);
  try { await api.shutdown(); } catch { /* ignore */ }
  rmSync(dataDir, { recursive: true, force: true });
  process.exit(1);
}
