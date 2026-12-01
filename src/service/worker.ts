import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { HistoryStore } from '../../server/history.js';
import { HARNESS_KINDS, harnessKind } from '../../server/harness/registry.js';
import { USER_ECHO_LABEL } from '../../server/harness/mention.js';
import { Outbox, writeJson } from '../../server/outbox.js';
import { buildRelayConfig, RelayService } from '../../server/relay.js';
import { readSettings, saveSettings } from './config.js';
import { acquireProfile, openLightpanda } from './lightpanda.js';
import type { MuseContext } from './lightpanda.js';
import { MUSE_ORIGIN, MuseBrowser } from './muse.js';
import { ReplyDelivery } from './delivery.js';

const DEFAULT_INTERVAL = 10_000;

interface LaunchOptions {
  channel: string;
  headless: boolean;
  chromiumSandbox: boolean;
  viewport: { width: number; height: number };
}

export async function browserContext(
  home: string,
  headless: boolean,
  launch?: (userDataDir: string, options: LaunchOptions) => Promise<MuseContext>,
): Promise<MuseContext> {
  const preferred = process.env.BLIBS_BROWSER_CHANNEL;
  if (preferred && preferred !== 'chrome' && preferred !== 'msedge') {
    throw new Error('Set BLIBS_BROWSER_CHANNEL to chrome or msedge.');
  }
  const open = launch ?? (async (userDataDir: string, options: LaunchOptions): Promise<MuseContext> => {
    const { chromium } = await import('playwright-core');
    return chromium.launchPersistentContext(userDataDir, options);
  });
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  for (const channel of preferred ? [preferred] : ['chrome', 'msedge']) {
    const profile = channel === 'msedge' ? 'muse-browser-edge' : 'muse-browser';
    try {
      return await open(path.join(home, profile), {
        channel,
        headless,
        chromiumSandbox: true,
        viewport: { width: 1280, height: 860 },
      });
    } catch (error) {
      if (error instanceof Error && error.message.includes(`distribution '${channel}' is not found`)) continue;
      const name = channel === 'chrome' ? 'Chrome' : 'Edge';
      throw new Error(`Could not open ${name}. Check that this blibs profile is only open once.`, { cause: error });
    }
  }
  throw new Error('Install Google Chrome or Microsoft Edge to use blibs. If BLIBS_BROWSER_CHANNEL is set, install that browser or unset the variable.');
}

async function saveSession(home: string, context: MuseContext): Promise<void> {
  const state = await context.storageState();
  writeJson(path.join(home, 'muse-session.json'), {
    cookies: state.cookies.filter(({ domain }) => domain.replace(/^\./, '') === new URL(MUSE_ORIGIN).hostname),
    origins: state.origins.filter(({ origin }) => origin === MUSE_ORIGIN),
  });
}

export async function login(home: string): Promise<void> {
  const release = acquireProfile(home);
  let context: MuseContext | undefined;
  try {
    context = await browserContext(home, false);
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(MUSE_ORIGIN + '/', { waitUntil: 'domcontentloaded' });
    console.log('Sign in to Muse in the browser window.');
    if (!await new MuseBrowser(page).ready(300_000)) throw new Error('Muse sign-in did not complete. Run blibs login to try again.');
    await saveSession(home, context);
    console.log('Signed in to Muse. The session is saved on this machine.');
  } finally {
    try { await context?.close(); } finally { release(); }
  }
}

async function backgroundBrowser(home: string, compact: boolean): Promise<MuseContext> {
  const session = path.join(home, 'muse-session.json');
  if (!fs.existsSync(session)) throw new Error('Run blibs login once to initialize the Lightpanda session.');
  return openLightpanda(home, session, compact);
}

export async function runService(
  home: string,
  controller: AbortController,
  openBrowser: (home: string, compact: boolean) => Promise<MuseContext> = backgroundBrowser,
  compact = process.platform === 'darwin',
): Promise<void> {
  const release = acquireProfile(home);
  try {
    if (!compact) {
      await syncMuse(home, controller, () => openBrowser(home, false));
      return;
    }
    const attempt = new AbortController();
    const abort = (): void => { attempt.abort(); };
    if (controller.signal.aborted) return;
    controller.signal.addEventListener('abort', abort, { once: true });
    let browserFailed = false;
    const onBrowserFailure = (): void => { browserFailed = true; };
    try {
      await syncMuse(home, attempt, async () => {
        try {
          return await openBrowser(home, true);
        } catch (error) {
          onBrowserFailure();
          abort();
          throw error;
        }
      }, onBrowserFailure);
    } finally {
      controller.signal.removeEventListener('abort', abort);
    }
    // Stop the old browser and close its stores before restarting with the same outbox.
    if (browserFailed && !controller.signal.aborted) {
      console.log('blibs: restarting without the compact browser settings');
      await syncMuse(home, controller, () => openBrowser(home, false));
    }
  } finally {
    release();
  }
}

async function syncMuse(
  home: string, controller: AbortController, openBrowser: () => Promise<MuseContext>,
  onBrowserFailure?: () => void,
): Promise<void> {
  const { signal } = controller;
  let context: MuseContext | undefined;
  let browser: MuseBrowser | undefined;
  const handleClose = (): void => {
    if (!signal.aborted) onBrowserFailure?.();
    controller.abort();
  };
  const park = async (persist: boolean): Promise<void> => {
    const active = context;
    if (!active) return;
    try {
      if (persist && !signal.aborted) await saveSession(home, active);
    } finally {
      context = undefined;
      browser = undefined;
      active.removeListener('close', handleClose);
      await active.close().catch(() => {});
    }
  };
  const abortBrowser = (): void => {
    void context?.close().catch(() => {});
  };
  signal.addEventListener('abort', abortBrowser, { once: true });
  const activeBrowser = async (): Promise<MuseBrowser> => {
    if (browser) return browser;
    signal.throwIfAborted();
    context = await openBrowser();
    try {
      signal.throwIfAborted();
      context.once('close', handleClose);
      browser = new MuseBrowser(context.pages()[0] ?? await context.newPage());
      return browser;
    } catch (error) {
      await park(false);
      throw error;
    }
  };
  const dataDir = path.join(home, 'history');
  const statusFile = path.join(home, 'status.json');
  let history: HistoryStore | undefined;
  let relay: RelayService | undefined;
  try {
    if (signal.aborted) return;
    try {
      await activeBrowser();
    } catch (error) {
      if (signal.aborted) return;
      throw error;
    }
    if (!fs.existsSync(path.join(home, 'config.json'))) saveSettings(home, readSettings(home));
    history = new HistoryStore(dataDir);
    const store = history;
    const outbox = new Outbox(dataDir);
    const userIds = store.db.prepare(`SELECT sourceId FROM messages
      WHERE provider='muse' AND threadId=? AND role='user'
      ORDER BY ts DESC LIMIT 500`);
    const delivery = new ReplyDelivery(outbox, activeBrowser, (thread) =>
      userIds.all(thread).map((row) => String(row.sourceId)));

    const startRelay = (): RelayService => {
      const config = buildRelayConfig(dataDir, { provider: 'muse' });
      return new RelayService({
        config,
        harness: harnessKind(config.harnessId).create({ command: config.command, cwd: config.cwd }),
        stateDir: dataDir,
        enqueue: (provider, text, threadId) => {
          outbox.enqueue(provider, text, threadId);
          if (provider === 'muse') delivery.notify();
        },
        knownThreads: store.threads('muse'),
        threadHasUser: (provider, threadId) => store.hasUserMessage(provider, threadId)
          || store.hasMessagePrefix(provider, threadId, USER_ECHO_LABEL),
      });
    };
    if (fs.existsSync(path.join(dataDir, 'relay-state.json'))) relay = startRelay();
    let phase = 'starting';
    let lastReady = false;
    let nextSweep = 0;
    const deliver = () => delivery.drain(signal);
    let settingsKey = '';
    let applied: ReturnType<RelayService['status']> | undefined;
    while (!signal.aborted) {
      const status = (state: string): void => {
        if (phase !== state) console.log(`blibs: ${state}`);
        phase = state;
        const replies = outbox.list().filter(({ provider }) => provider === 'muse');
        const queuedReplies = replies.filter(({ status }) => status === 'queued' || status === 'sending').length;
        const unconfirmedReplies = replies.filter(({ status }) => status === 'unconfirmed').length;
        const failedReplies = replies.filter(({ status }) => status === 'failed').length;
        writeJson(statusFile, {
          pid: process.pid, state, queuedReplies, unconfirmedReplies, failedReplies,
          browserMode: onBrowserFailure ? 'compact' : 'regular',
          checkedAt: new Date().toISOString(),
        });
      };
      try {
        if (Date.now() < nextSweep) {
          if (lastReady) await deliver();
          await park(lastReady);
          await delivery.wait(signal, Math.max(0, nextSweep - Date.now()));
          continue;
        }
        // Import existing conversations on first use without dispatching old requests.
        let result: Awaited<ReturnType<MuseBrowser['sweep']>> = 'signed-out';
        const seeding = !relay;
        const browser = await activeBrowser();
        if (seeding) {
          result = await browser.sweep((messages) => { store.import(messages); }, signal, deliver);
          if (signal.aborted) break;
          if (result !== 'signed-out') relay = startRelay();
        }
        const service = relay;
        if (!service) {
          status('sign-in required or Muse unavailable');
        } else {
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
            result = await browser.sweep((messages) => {
              store.import(messages, false, (added) => service.observeBatch(added));
            }, signal, deliver);
          }
          if (signal.aborted) break;
          lastReady = result !== 'signed-out';
          await park(lastReady);
          if (result === 'side-chats-unavailable') status('main chat ready; side chats still loading');
          else status(lastReady ? 'ready' : 'sign-in required or Muse unavailable');
        }
      } catch {
        if (!signal.aborted) status('sync failed; retrying');
      }
      await park(false);
      const interval = sweepInterval();
      nextSweep = Date.now() + interval;
      if (lastReady) await delivery.wait(signal, interval);
      else await waitForSweep(signal);
    }
  } finally {
    relay?.close();
    controller.abort();
    history?.db.close();
    fs.rmSync(statusFile, { force: true });
    signal.removeEventListener('abort', abortBrowser);
    await park(false);
  }
}

function sweepInterval(): number {
  const interval = Number(process.env.BLIBS_POLL_MS);
  return Number.isSafeInteger(interval) && interval >= 1000 && interval <= 3_600_000 ? interval : DEFAULT_INTERVAL;
}

async function waitForSweep(signal: AbortSignal): Promise<void> {
  await delay(sweepInterval(), undefined, { signal }).catch(() => {});
}
