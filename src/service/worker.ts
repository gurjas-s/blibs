import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import type { BrowserContext } from 'playwright-core';
import { HistoryStore } from '../../server/history.js';
import { HARNESS_KINDS, harnessKind } from '../../server/harness/registry.js';
import { USER_ECHO_LABEL } from '../../server/harness/mention.js';
import { Outbox, writeJson } from '../../server/outbox.js';
import { buildRelayConfig, RelayService } from '../../server/relay.js';
import { readSettings, saveSettings } from './config.js';
import { MUSE_ORIGIN, MuseBrowser, museThread } from './muse.js';

const DEFAULT_INTERVAL = 60_000;
const INTERRUPTED = 'Delivery could not be confirmed. Check the Muse chat before sending it again.';

export async function browserContext(home: string, headless: boolean): Promise<BrowserContext> {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  try {
    return await chromium.launchPersistentContext(path.join(home, 'muse-browser'), {
      channel: process.env.BLIBS_BROWSER_CHANNEL || 'chromium',
      headless,
      chromiumSandbox: true,
      viewport: { width: 1280, height: 860 },
    });
  } catch {
    throw new Error('Could not open the Muse browser. Run blibs install-browser and check that this blibs profile is only open once.');
  }
}

export async function installBrowser(): Promise<void> {
  if (process.env.BLIBS_BROWSER_CHANNEL || fs.existsSync(chromium.executablePath())) return;
  const manifest = createRequire(import.meta.url).resolve('playwright-core/package.json');
  const cli = path.join(path.dirname(manifest), 'cli.js');
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'install', 'chromium'], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error('Could not install Chromium. Run blibs install-browser to try again.'));
    });
  });
}

export async function login(home: string): Promise<void> {
  await installBrowser();
  const context = await browserContext(home, false);
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(MUSE_ORIGIN + '/', { waitUntil: 'domcontentloaded' });
    console.log('Sign in to Muse in the browser window.');
    if (!await new MuseBrowser(page).ready(300_000)) throw new Error('Muse sign-in did not complete. Run blibs login to try again.');
    console.log('Signed in to Muse. The session is saved on this machine.');
  } finally {
    await context.close();
  }
}

export async function drainOutbox(outbox: Outbox, browser: MuseBrowser, signal: AbortSignal): Promise<void> {
  const items = outbox.list().filter((item) => item.provider === 'muse'
    && (item.status === 'queued' || item.status === 'sending')).slice(0, 10);
  for (const item of items) {
    if (signal.aborted) return;
    const thread = item.threadId && museThread(item.threadId);
    if (!thread) {
      outbox.replace({ ...item, status: 'failed', error: 'Muse reply has no valid conversation.' });
      continue;
    }
    if (item.status === 'sending') {
      // A restart can happen after the click and before the receipt is saved.
      if (!await browser.navigate(thread)) continue;
      const confirmed = await browser.confirmReply(item.text, item.priorIds ?? []);
      outbox.replace({ ...item, priorIds: undefined, status: confirmed ? 'sent' : 'unconfirmed',
        sentAt: confirmed ? Date.now() : undefined, error: confirmed ? undefined : INTERRUPTED });
      continue;
    }
    let reply: Awaited<ReturnType<MuseBrowser['prepareReply']>>;
    try {
      reply = await browser.prepareReply(thread, item.text);
    } catch {
      // The browser has not tried to send this item. A future sweep can retry.
      continue;
    }
    if (signal.aborted) return;
    const pending = { ...item, status: 'sending' as const, attempts: (item.attempts || 0) + 1, priorIds: reply.priorIds };
    outbox.replace(pending);
    try {
      await reply.send();
      if (await browser.confirmReply(item.text, reply.priorIds)) {
        outbox.replace({ ...pending, status: 'sent', sentAt: Date.now(), priorIds: undefined });
      }
    } catch {
      // The next sweep checks the receipt without sending the message again.
    }
  }
}

export async function runService(
  home: string,
  controller: AbortController,
  openBrowser = browserContext,
): Promise<void> {
  const { signal } = controller;
  const context = await openBrowser(home, true);
  const handleClose = (): void => { controller.abort(); };
  context.once('close', handleClose);
  const closeBrowser = (): void => { void context.close().catch(() => {}); };
  signal.addEventListener('abort', closeBrowser, { once: true });
  const dataDir = path.join(home, 'history');
  const statusFile = path.join(home, 'status.json');
  let history: HistoryStore | undefined;
  let relay: RelayService | undefined;
  try {
    if (signal.aborted) return;
    if (!fs.existsSync(path.join(home, 'config.json'))) saveSettings(home, readSettings(home));
    history = new HistoryStore(dataDir);
    const store = history;
    const outbox = new Outbox(dataDir);
    const startRelay = (): RelayService => {
      const config = buildRelayConfig(dataDir, { provider: 'muse' });
      return new RelayService({
        config,
        harness: harnessKind(config.harnessId).create({ command: config.command, cwd: config.cwd }),
        stateDir: dataDir,
        enqueue: (provider, text, threadId) => { outbox.enqueue(provider, text, threadId); },
        knownThreads: store.threads('muse'),
        threadHasUser: (provider, threadId) => store.hasUserMessage(provider, threadId)
          || store.hasMessagePrefix(provider, threadId, USER_ECHO_LABEL),
      });
    };
    if (fs.existsSync(path.join(dataDir, 'relay-state.json'))) relay = startRelay();
    const page = context.pages()[0] ?? await context.newPage();
    const browser = new MuseBrowser(page);
    let phase = 'starting';
    let settingsKey = '';
    let applied: ReturnType<RelayService['status']> | undefined;
    while (!signal.aborted) {
      const status = (state: string): void => {
        if (phase !== state) console.log(`blibs: ${state}`);
        phase = state;
        const uncertain = outbox.list().filter(({ provider, status }) => provider === 'muse' && status === 'unconfirmed').length;
        writeJson(statusFile, { pid: process.pid, state, unconfirmedReplies: uncertain, checkedAt: new Date().toISOString() });
      };
      try {
        // Import existing conversations on first use without dispatching old requests.
        let ready = false;
        const seeding = !relay;
        if (seeding) {
          ready = await browser.sweep((messages) => { store.import(messages); }, signal);
          if (signal.aborted) break;
          if (ready) relay = startRelay();
        }
        const service = relay;
        if (!service) {
          status('sign-in required or Muse unavailable');
          await browser.park();
          await waitForSweep(signal);
          continue;
        }
        const settings = readSettings(home);
        const nextKey = JSON.stringify(settings);
        if (nextKey !== settingsKey) {
          applied ??= service.status();
          const choices = HARNESS_KINDS.map(({ id, name }) => ({ id, name, enabled: settings.harnesses.includes(id) }));
          if (choices.some((choice) => applied?.harnesses.find(({ id }) => id === choice.id)?.enabled !== choice.enabled)) {
            applied = service.updateHarnesses(choices);
          }
          if (settings.projectsDir !== applied.discoveryRoot) applied = service.updateProjects(settings.projectsDir);
          for (const { id, model } of applied.modelDefaults) {
            const next = settings.models[id];
            if (next !== model) applied = service.updateProjects(undefined, next ?? null, id);
          }
          settingsKey = nextKey;
        }
        if (!seeding) {
          ready = await browser.sweep((messages) => {
            store.import(messages, false, (added) => service.observeBatch(added));
          }, signal);
        }
        if (signal.aborted) break;
        if (ready) await drainOutbox(outbox, browser, signal);
        status(ready ? 'ready' : 'sign-in required or Muse unavailable');
      } catch {
        if (!signal.aborted) status('sync failed; retrying');
      }
      if (!signal.aborted) await browser.park().catch(() => {});
      await waitForSweep(signal);
    }
  } finally {
    relay?.close();
    history?.db.close();
    fs.rmSync(statusFile, { force: true });
    signal.removeEventListener('abort', closeBrowser);
    context.removeListener('close', handleClose);
    await context.close().catch(() => {});
  }
}

async function waitForSweep(signal: AbortSignal): Promise<void> {
  const interval = Number(process.env.BLIBS_POLL_MS);
  const milliseconds = Number.isSafeInteger(interval) && interval >= 1000 && interval <= 3_600_000 ? interval : DEFAULT_INTERVAL;
  await delay(milliseconds, undefined, { signal }).catch(() => {});
}
