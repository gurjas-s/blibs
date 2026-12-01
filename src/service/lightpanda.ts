import { compactAllocator } from './memory-settings.js';
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import WebSocket from 'ws';
import { writeJson } from '../../server/outbox.js';
import { MUSE_ORIGIN } from './muse.js';
import type { MusePage } from './muse.js';

const VERSION = '1.0.6';
const binaries: Record<string, [string, string]> = {
  'darwin-arm64': ['aarch64-macos', '1a27a8692bc0e3821fbcbd5108608ef5233d2d64097ff0cf7837d1be9fe3f03b'],
  'darwin-x64': ['x86_64-macos', 'd2bb233b444a075057cd48a1da88d45c640e292a9de85ceff026793b091e126d'],
  'linux-arm64': ['aarch64-linux', '26e0042a52f493d8cc1b04faef42aea9b46bef9ccfcc86170098bd330c19a890'],
  'linux-x64': ['x86_64-linux', 'a9bff4c0b8498433cd16d8165a5e5b47181e5690d4c8e1f011d601f1f2e8a467'],
};

export interface SessionCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

export interface SessionOrigin {
  origin: string;
  localStorage: { name: string; value: string }[];
}

export interface SessionState {
  cookies: SessionCookie[];
  origins: SessionOrigin[];
}

export interface MuseRoute {
  request(): {
    url(): string;
    method(): string;
    postData(): string | null;
  };
  abort(): Promise<void>;
  fulfill(response: { status?: number; contentType?: string; body?: string }): Promise<void>;
}

export interface MuseContext {
  pages(): MusePage[];
  newPage(): Promise<MusePage>;
  storageState(options?: { path?: string }): Promise<SessionState>;
  route(url: string, handler: (route: MuseRoute) => unknown): Promise<unknown>;
  close(): Promise<void>;
  once(event: 'close', listener: () => void): unknown;
  removeListener(event: 'close', listener: () => void): unknown;
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
  sessionId?: string;
}

let streamsPolyfill: string | undefined;
function readStreamsPolyfill(): string {
  if (streamsPolyfill === undefined) {
    const modulePath = createRequire(import.meta.url).resolve('web-streams-polyfill/polyfill');
    streamsPolyfill = fs.readFileSync(modulePath, 'utf8');
  }
  return streamsPolyfill;
}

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
    if (!reply.ok || !reply.body) throw new Error(`Download returned HTTP ${reply.status}.`);
    const hash = createHash('sha256');
    await pipeline(reply.body, async function* (source) {
      for await (const chunk of source) {
        hash.update(chunk);
        yield chunk;
      }
    }, fs.createWriteStream(temp, { mode: 0o700, flags: 'wx' }));
    if (hash.digest('hex') !== expected) throw new Error('Lightpanda checksum mismatch.');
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

const CDP_TIMEOUT = 12_000;

class CdpConnection extends EventEmitter {
  private nextId = 1;
  private readonly pending = new Map<number, (error: Error | null, result?: unknown) => void>();

  private readonly socket: WebSocket;

  private constructor(socket: WebSocket) {
    super();
    this.socket = socket;
    socket.on('message', (data: Buffer) => {
      let message: CdpMessage;
      try {
        message = JSON.parse(data.toString()) as CdpMessage;
        if (!message || typeof message !== 'object') throw new Error('Invalid CDP message.');
      } catch {
        this.close();
        return;
      }
      if (message.id !== undefined) {
        const complete = this.pending.get(message.id);
        const error = message.error ? new Error(message.error.message || 'CDP command failed.') : null;
        complete?.(error, message.result ?? {});
      } else if (message.method) this.emit('event', message);
    });
    socket.on('error', () => { this.close(); });
    socket.once('close', () => {
      for (const complete of this.pending.values()) complete(new Error('Lightpanda connection closed.'));
      this.emit('close');
    });
  }

  static async connect(socketPath: string): Promise<CdpConnection> {
    const socket = new WebSocket(`ws+unix://${socketPath}:/`, {
      handshakeTimeout: 5_000, perMessageDeflate: false, maxPayload: 16 * 1024 * 1024,
    });
    await once(socket, 'open');
    return new CdpConnection(socket);
  }

  get isClosed(): boolean {
    return this.socket.readyState !== WebSocket.OPEN;
  }

  send<T = Record<string, unknown>>(
    method: string, params: Record<string, unknown> = {}, sessionId?: string, timeout = CDP_TIMEOUT,
  ): Promise<T> {
    if (this.isClosed) return Promise.reject(new Error('Lightpanda connection is closed.'));
    const id = this.nextId++;
    const message = JSON.stringify({ id, method, params, sessionId });
    return new Promise<T>((resolve, reject) => {
      const complete = (error: Error | null, result?: unknown): void => {
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve(result as T);
      };
      const timer = setTimeout(() => {
        complete(new Error(`Lightpanda command timed out: ${method}.`));
      }, timeout);
      this.pending.set(id, complete);
      this.socket.send(message, (error) => { if (error) complete(error); });
    });
  }

  close(): void {
    this.socket.terminate();
  }
}

class LightpandaPage implements MusePage {
  private readonly cdp: CdpConnection;
  readonly sessionId: string;
  private readonly recordOrigin: (origin: string, items: { name: string; value: string }[]) => void;
  private currentUrl = 'about:blank';

  readonly keyboard = {
    insertText: async (text: string): Promise<void> => {
      await this.cdp.send('Input.insertText', { text }, this.sessionId);
    },
    press: async (key: string): Promise<void> => {
      const enter = key === 'Enter';
      const params = enter
        ? { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' }
        : { key, code: key };
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...params }, this.sessionId);
      await this.cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', key: params.key, code: params.code, ...(enter ? { windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 } : {}) }, this.sessionId);
    },
  };

  constructor(
    cdp: CdpConnection,
    sessionId: string,
    recordOrigin: (origin: string, items: { name: string; value: string }[]) => void,
  ) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.recordOrigin = recordOrigin;
    this.cdp.on('event', (event: CdpMessage) => {
      if (event.sessionId !== this.sessionId) return;
      if (event.method === 'Page.frameNavigated') {
        const frame = event.params?.frame as { url?: string; parentId?: string } | undefined;
        if (frame?.url && !frame.parentId) this.currentUrl = frame.url;
      } else if (event.method === 'Page.navigatedWithinDocument') {
        const url = event.params?.url;
        if (typeof url === 'string') this.currentUrl = url;
      }
    });
  }

  url(): string {
    return this.currentUrl;
  }

  isClosed(): boolean {
    return this.cdp.isClosed;
  }

  async syncOriginStorage(): Promise<void> {
    if (!this.currentUrl.startsWith('http://') && !this.currentUrl.startsWith('https://')) return;
    const snapshot = await this.evaluate(() => ({
      origin: location.origin,
      items: Object.entries(localStorage).map(([name, value]) => ({ name, value: String(value) })),
    })).catch(() => undefined);
    if (snapshot && (snapshot.origin.startsWith('http://') || snapshot.origin.startsWith('https://'))) {
      this.recordOrigin(snapshot.origin, snapshot.items);
    }
  }

  async goto(url: string, options?: { waitUntil?: 'domcontentloaded'; timeout?: number }): Promise<void> {
    const timeout = options?.timeout ?? CDP_TIMEOUT;
    const deadline = Date.now() + timeout;
    await this.syncOriginStorage();
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('Lightpanda navigation timed out.');
    let loaded = false;
    let notify: (() => void) | undefined;
    let rejectLoad: ((error: Error) => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onEvent = (event: CdpMessage): void => {
      if (event.sessionId !== this.sessionId) return;
      if (event.method === 'Page.domContentEventFired' || event.method === 'Page.loadEventFired' || event.method === 'Page.frameStoppedLoading') {
        loaded = true;
        notify?.();
      }
    };
    const onClose = (): void => { rejectLoad?.(new Error('Lightpanda connection closed.')); };
    this.cdp.on('event', onEvent);
    this.cdp.once('close', onClose);
    try {
      const nav = await this.cdp.send<{ errorText?: string }>('Page.navigate', { url }, this.sessionId, remaining);
      if (nav.errorText) throw new Error(nav.errorText);
      if (!loaded) {
        await new Promise<void>((resolve, reject) => {
          notify = resolve;
          rejectLoad = reject;
          if (this.cdp.isClosed) {
            onClose();
            return;
          }
          timer = setTimeout(() => reject(new Error('Lightpanda navigation timed out.')), Math.max(0, deadline - Date.now()));
        });
      }
      this.currentUrl = await this.evaluate(() => location.href);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.cdp.removeListener('event', onEvent);
      this.cdp.removeListener('close', onClose);
    }
  }

  async evaluate<R, A>(pageFunction: ((arg: A) => R | Promise<R>) | string, arg?: A): Promise<R>;
  async evaluate<R>(pageFunction: (() => R | Promise<R>) | string): Promise<R>;
  async evaluate<R, A>(pageFunction: ((arg: A) => R | Promise<R>) | string, arg?: A): Promise<R> {
    const expression = typeof pageFunction === 'function'
      ? `((__name) => (${pageFunction.toString()})(${arg === undefined ? '' : JSON.stringify(arg)}))((fn) => fn)`
      : pageFunction;
    const response = await this.cdp.send<{
      result?: { value?: R };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, this.sessionId);
    if (response.exceptionDetails) {
      throw new Error(response.exceptionDetails.exception?.description || response.exceptionDetails.text || 'Page evaluation failed.');
    }
    return response.result?.value as R;
  }
}

class LightpandaContext extends EventEmitter implements MuseContext {
  private readonly cdp: CdpConnection;
  private readonly browserContextId: string;
  private readonly origins = new Map<string, { name: string; value: string }[]>();
  private readonly openPages: LightpandaPage[] = [];
  private readonly stopProcess: () => Promise<void>;
  private routeHandler: ((route: MuseRoute) => unknown) | undefined;
  private closed = false;

  constructor(
    cdp: CdpConnection,
    browserContextId: string,
    initialOrigins: SessionOrigin[],
    stopProcess: () => Promise<void>,
  ) {
    super();
    this.cdp = cdp;
    this.browserContextId = browserContextId;
    this.stopProcess = stopProcess;
    for (const { origin, localStorage } of initialOrigins) {
      if (localStorage.length > 0) this.origins.set(origin, localStorage);
    }
    this.cdp.once('close', () => {
      if (this.closed) return;
      this.closed = true;
      void this.stopProcess();
      this.emit('close');
    });
    this.cdp.on('event', (event: CdpMessage) => {
      if (event.method !== 'Fetch.requestPaused' || !this.routeHandler || !event.sessionId) return;
      const sessionId = event.sessionId;
      const requestId = String(event.params?.requestId ?? '');
      const req = (event.params?.request ?? {}) as { url?: string; method?: string; postData?: string };
      const route: MuseRoute = {
        request: () => ({
          url: () => String(req.url ?? ''),
          method: () => String(req.method ?? 'GET'),
          postData: () => (typeof req.postData === 'string' ? req.postData : null),
        }),
        abort: async () => {
          await this.cdp.send('Fetch.failRequest', { requestId, errorReason: 'Aborted' }, sessionId).catch(() => {});
        },
        fulfill: async ({ status = 200, contentType = 'text/plain', body = '' }) => {
          await this.cdp.send('Fetch.fulfillRequest', {
            requestId,
            responseCode: status,
            responseHeaders: [{ name: 'content-type', value: contentType }],
            body: Buffer.from(body, 'utf8').toString('base64'),
          }, sessionId).catch(() => {});
        },
      };
      const handler = this.routeHandler;
      void Promise.resolve().then(() => handler(route)).catch(() => route.abort());
    });
  }

  pages(): MusePage[] {
    return [...this.openPages];
  }

  async newPage(): Promise<MusePage> {
    const { targetId } = await this.cdp.send<{ targetId: string }>('Target.createTarget', {
      url: 'about:blank',
      browserContextId: this.browserContextId,
    });
    const { sessionId } = await this.cdp.send<{ sessionId: string }>('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    await this.cdp.send('Page.enable', {}, sessionId);
    await this.cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 860,
      deviceScaleFactor: 1,
      mobile: false,
    }, sessionId);
    const polyfill = readStreamsPolyfill();
    const seed = JSON.stringify(Object.fromEntries(this.origins.entries()));
    // Restore origin storage and install TransformStream writer support for Muse side chats.
    await this.cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `
        try {
          const origins = ${seed};
          const items = origins[location.origin];
          if (items && !sessionStorage.getItem('__blibs_seeded__')) {
            sessionStorage.setItem('__blibs_seeded__', '1');
            for (const { name, value } of items) localStorage.setItem(name, value);
          }
        } catch {}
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
      `,
    }, sessionId);
    if (this.routeHandler) {
      await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
    }
    const page = new LightpandaPage(this.cdp, sessionId, (origin, items) => {
      if (items.length > 0) this.origins.set(origin, items);
      else this.origins.delete(origin);
    });
    this.openPages.push(page);
    return page;
  }

  async route(_url: string, handler: (route: MuseRoute) => unknown): Promise<void> {
    this.routeHandler = handler;
    for (const page of this.openPages) {
      await this.cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, page.sessionId);
    }
  }

  async storageState(options?: { path?: string }): Promise<SessionState> {
    for (const page of this.openPages) await page.syncOriginStorage();
    const { cookies } = await this.cdp.send<{ cookies: SessionCookie[] }>('Storage.getCookies', {
      browserContextId: this.browserContextId,
    });
    const state: SessionState = {
      cookies: cookies.map(({ name, value, domain, path: cookiePath, expires, httpOnly, secure, sameSite }) => ({
        name,
        value,
        domain,
        path: cookiePath,
        expires,
        httpOnly,
        secure,
        ...(sameSite ? { sameSite } : {}),
      })),
      origins: Array.from(this.origins.entries()).map(([origin, localStorage]) => ({ origin, localStorage })),
    };
    if (options?.path) writeJson(options.path, state);
    return state;
  }

  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true;
      this.cdp.close();
      this.emit('close');
    }
    await this.stopProcess();
  }
}

function readSessionState(file: string): SessionState {
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<SessionState>;
  if (!parsed || !Array.isArray(parsed.cookies) || !Array.isArray(parsed.origins)) {
    throw new Error('Invalid session state.');
  }
  return { cookies: parsed.cookies, origins: parsed.origins };
}

export async function openLightpanda(home: string, storageState: string, compact = false): Promise<MuseContext> {
  const executable = await install(home);
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-lp-'));
  const socket = path.join(directory, 'cdp.sock');
  // Collect garbage sooner and cap idle server resources to a single local CDP client.
  const child = spawn(executable, [
    'serve', '--unix-socket', socket, '--cdp-max-connections', '1', '--disable-metrics', '--v8-gc-auto-min-mb', '1',
    '--v8-flags-unsafe', [
      '--optimize-for-size --max-semi-space-size=1 --single-threaded',
      compact ? '--max-old-space-size=53 --minor-ms --min-semi-space-size=1 --stress-flush-code --no-script-streaming --jitless' : '',
    ].filter(Boolean).join(' '),
  ], {
    env: {
      ...process.env,
      // Reduce allocator caches in the browser child on macOS.
      ...(process.platform === 'darwin' ? compactAllocator : {}),
      LIGHTPANDA_DISABLE_TELEMETRY: 'true',
    },
    stdio: 'ignore',
  });
  let stopped = false;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const done = new Promise<void>((resolve) => {
    child.once('error', () => { stopped = true; });
    child.once('exit', () => { stopped = true; });
    child.once('close', () => {
      clearTimeout(killTimer);
      fs.rmSync(directory, { recursive: true, force: true });
      resolve();
    });
  });
  const stop = (): Promise<void> => {
    if (!stopped) {
      stopped = true;
      child.kill();
      killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000).unref();
    }
    return done;
  };
  try {
    const initial = readSessionState(storageState);
    for (let attempt = 0; attempt < 100 && !stopped && !fs.existsSync(socket); attempt++) await delay(50);
    if (stopped || !fs.existsSync(socket)) throw new Error('Lightpanda did not open its local socket.');
    const cdp = await CdpConnection.connect(socket);
    try {
      const { browserContextId } = await cdp.send<{ browserContextId: string }>('Target.createBrowserContext');
      if (initial.cookies.length > 0) {
        await cdp.send('Storage.setCookies', { browserContextId, cookies: initial.cookies });
      }
      return new LightpandaContext(cdp, browserContextId, initial.origins, stop);
    } catch (error) {
      cdp.close();
      throw error;
    }
  } catch (error) {
    await stop();
    throw new Error('Could not start Lightpanda with the saved session. Run blibs login to refresh it.', { cause: error });
  }
}
