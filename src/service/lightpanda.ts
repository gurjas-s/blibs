import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import type { BrowserContext } from 'playwright-core';
import { MUSE_ORIGIN } from './muse.js';

const VERSION = '1.0.6';
const binaries: Record<string, [string, string]> = {
  'darwin-arm64': ['aarch64-macos', '1a27a8692bc0e3821fbcbd5108608ef5233d2d64097ff0cf7837d1be9fe3f03b'],
  'darwin-x64': ['x86_64-macos', 'd2bb233b444a075057cd48a1da88d45c640e292a9de85ceff026793b091e126d'],
  'linux-arm64': ['aarch64-linux', '26e0042a52f493d8cc1b04faef42aea9b46bef9ccfcc86170098bd330c19a890'],
  'linux-x64': ['x86_64-linux', 'a9bff4c0b8498433cd16d8165a5e5b47181e5690d4c8e1f011d601f1f2e8a467'],
};

async function install(home: string): Promise<string> {
  const target = binaries[`${process.platform}-${process.arch}`];
  if (!target) throw new Error('Lightpanda requires macOS or Linux on x64 or arm64. On Windows use WSL.');
  const [name, expected] = target;
  const file = path.join(home, `lightpanda-${VERSION}-${name}`);
  if (fs.existsSync(file)) return file;
  const temp = `${file}.${randomUUID()}.tmp`;
  console.log(`Downloading Lightpanda ${VERSION}.`);
  try {
    const url = `https://github.com/lightpanda-io/browser/releases/download/${VERSION}/lightpanda-${name}`;
    const reply = await fetch(url, { signal: AbortSignal.timeout(180_000) });
    if (!reply.ok) throw new Error(`Download returned HTTP ${reply.status}.`);
    const bytes = Buffer.from(await reply.arrayBuffer());
    if (createHash('sha256').update(bytes).digest('hex') !== expected) throw new Error('Lightpanda checksum mismatch.');
    fs.writeFileSync(temp, bytes, { mode: 0o700, flag: 'wx' });
    fs.renameSync(temp, file);
  } catch (error) {
    throw new Error('Could not install Lightpanda. Check access to GitHub Releases and try again.', { cause: error });
  } finally {
    fs.rmSync(temp, { force: true });
  }
  return file;
}

export function acquireProfile(home: string): () => void {
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = new DatabaseSync(path.join(home, 'profile-lock.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
  } catch (error) {
    lock.close();
    throw new Error('This blibs profile is already in use. Stop its worker before opening it again.', { cause: error });
  }
  return () => lock.close();
}

async function installMuseStreams(context: BrowserContext): Promise<void> {
  const modulePath = createRequire(import.meta.url).resolve('web-streams-polyfill/polyfill');
  const polyfill = fs.readFileSync(modulePath, 'utf8');
  // Muse uses a TransformStream writer to decode side-chat data.
  await context.addInitScript({ content: `
    if (location.origin === ${JSON.stringify(MUSE_ORIGIN)}) {
      let hasStreamWriter = false;
      try {
        const writer = new TransformStream().writable.getWriter();
        hasStreamWriter = typeof writer.abort === 'function' && typeof writer.releaseLock === 'function';
        if (hasStreamWriter) writer.releaseLock();
      } catch {}
      if (!hasStreamWriter) {
        ${polyfill}
      }
    }
  ` });
}

export async function openLightpanda(home: string, storageState: string): Promise<BrowserContext> {
  const executable = await install(home);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-lp-'));
  const socket = path.join(directory, 'cdp.sock');
  // Collect garbage sooner as the worker moves between Muse chats and a blank page.
  const child = spawn(executable, ['serve', '--unix-socket', socket, '--v8-gc-auto-min-mb', '8'], {
    env: { ...process.env, LIGHTPANDA_DISABLE_TELEMETRY: 'true' },
    stdio: 'ignore',
  });
  let stopped = false;
  const stop = (): void => {
    if (stopped) return;
    stopped = true;
    child.kill();
    fs.rmSync(directory, { recursive: true, force: true });
  };
  child.once('error', stop);
  child.once('exit', stop);
  try {
    for (let attempt = 0; attempt < 100 && !stopped && !fs.existsSync(socket); attempt++) await delay(50);
    if (stopped || !fs.existsSync(socket)) throw new Error('Lightpanda did not open its local socket.');
    const browser = await chromium.connectOverCDP(`ws+unix://${socket}:/`, { timeout: 5_000 });
    browser.once('disconnected', stop);
    try {
      const context = await browser.newContext({ storageState, acceptDownloads: false, viewport: { width: 1280, height: 860 } });
      await installMuseStreams(context);
      context.once('close', () => { void browser.close().catch(stop); });
      return context;
    } catch (error) {
      await browser.close().catch(stop);
      throw error;
    }
  } catch (error) {
    stop();
    throw new Error('Could not start Lightpanda with the saved session. Run blibs login to refresh it.', { cause: error });
  }
}
