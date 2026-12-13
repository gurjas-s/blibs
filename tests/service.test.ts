import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HARNESS_KINDS } from '../server/harness/registry.ts';
import { Outbox } from '../server/outbox.ts';
import { localCommand } from '../src/service/device.ts';
import { museThread } from '../src/service/muse.ts';

test('CLI saves project and harness settings and imports existing relay preferences', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const history = path.join(home, 'history');
  const projects = fs.realpathSync(fs.mkdtempSync(path.join(home, 'projects-')));
  fs.mkdirSync(history);
  fs.writeFileSync(path.join(history, 'relay-state.json'), JSON.stringify({
    version: 2,
    discoveryRoot: projects,
    harnesses: [
      { id: 'opencode', name: 'OpenCode', enabled: false },
      { id: 'codex', name: 'Codex', enabled: true },
      { id: 'claude-code', name: 'Claude Code', enabled: false },
    ],
    modelDefaults: { codex: 'existing-model' },
  }));
  const cli = fileURLToPath(new URL('../build/src/service/cli.js', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { ...process.env, BLIBS_HOME: home },
  });
  const permissions = { codex: 'full', 'claude-code': 'full', opencode: 'full' };
  assert.deepEqual(JSON.parse(run('config', 'show').stdout), {
    permissions,
    projectsDir: projects, harnesses: ['codex'], models: { codex: 'existing-model' },
  });
  assert.equal(run('setup', '--projects-dir', projects, '--harnesses', 'opencode,opencode', '--no-start', '--no-login').status, 0);
  assert.equal(run('config', 'set', 'device', 'Desk-1').status, 0);
  assert.notEqual(run('config', 'set', 'device', 'bad name').status, 0);
  assert.equal(JSON.parse(run('config', 'show').stdout).device, 'desk-1');
  assert.equal(run('config', 'unset', 'device').status, 0);
  assert.equal(run('harness', 'enable', 'codex').status, 0);
  assert.equal(run('harness', 'disable', 'opencode').status, 0);
  assert.equal(run('harness', 'model', 'codex', 'default').status, 0);
  assert.notEqual(run('config', 'set', 'projects-dir', path.join(home, 'missing')).status, 0);
  assert.notEqual(run('harness', 'enable', 'fake-id').status, 0);
  assert.deepEqual(JSON.parse(run('config', 'show').stdout), { projectsDir: projects, harnesses: ['codex'], models: {}, permissions });
  assert.equal(run('harness', 'permissions', 'codex', 'restricted').status, 0);
  assert.notEqual(run('harness', 'permissions', 'codex', 'invalid').status, 0);
  assert.deepEqual(JSON.parse(run('config', 'show').stdout).permissions, { ...permissions, codex: 'restricted' });
  assert.equal(run('harness', 'permissions', 'codex', 'full').status, 0);
  assert.deepEqual(JSON.parse(run('config', 'show').stdout).permissions, permissions);
  assert.equal(JSON.parse(fs.readFileSync(path.join(history, 'relay-state.json'), 'utf8')).modelDefaults.codex, 'existing-model');
});

test('harness commands use full permissions by default and honor restricted settings', async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-permissions-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const script = path.join(cwd, 'capture.cjs');
  fs.writeFileSync(script, "require('node:fs').writeFileSync('args.json', JSON.stringify(process.argv.slice(2)))");
  const flags = [
    ['codex', '--dangerously-bypass-approvals-and-sandbox', ['--sandbox', 'workspace-write', 'approval_policy=never']],
    ['claude-code', '--dangerously-skip-permissions', ['--restricted', '--strict-mcp-config', 'acceptEdits']],
    ['opencode', '--auto', []],
  ] as const;
  for (const [id, full, restricted] of flags) {
    const kind = HARNESS_KINDS.find((entry) => entry.id === id)!;
    const command = JSON.stringify([process.execPath, script, ...kind.defaultCommand.split(' ').slice(1)]);
    const harness = kind.create({ cwd, command });
    for (const permissions of [undefined, 'restricted', 'full'] as const) {
      const sessionId = permissions === undefined ? undefined : '7aa19336-c84f-4318-a991-bf4cf7b3ab3a';
      await harness.start('test', { permissions, sessionId }).promise;
      const args: string[] = JSON.parse(fs.readFileSync(path.join(cwd, 'args.json'), 'utf8'));
      assert.equal(args.includes(full), permissions !== 'restricted', id);
      for (const flag of restricted) assert.equal(args.includes(flag), permissions === 'restricted', flag);
      if (sessionId) assert.ok(args.includes(sessionId));
    }
  }
});

test('Muse thread validation limits outbox navigation to the chat origin', () => {
  assert.equal(museThread('https://muse.ai/'), 'https://muse.ai/');
  assert.equal(museThread('https://muse.ai/thread/a?x=y#z'), 'https://muse.ai/thread/a');
  for (const url of ['https://muse.ai.other/', 'http://muse.ai/', 'https://user@muse.ai/', 'https://muse.ai:9999/', 'https://muse.ai/settings']) {
    assert.equal(museThread(url), undefined);
  }
});

test('outbox can recover an uncertain attempt without transitioning it to queued', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-outbox-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const store = new Outbox(home);
  const item = store.enqueue('muse', 'Test reply', 'https://muse.ai/thread/a');
  const sending = { ...item, status: 'sending' as const, attempts: 1, priorIds: ['previous:user'] };
  store.replace(sending);
  assert.deepEqual(new Outbox(home).list(), [sending]);
  store.replace({ ...sending, status: 'unconfirmed' });
  assert.equal(new Outbox(home).list()[0].status, 'unconfirmed');
});

test('the service selects an installed browser and reports missing browsers without installing one', async (t) => {
  const { browserContext } = await import('../src/service/worker.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-browser-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const previous = process.env.BLIBS_BROWSER_CHANNEL;
  delete process.env.BLIBS_BROWSER_CHANNEL;
  t.after(() => {
    if (previous === undefined) delete process.env.BLIBS_BROWSER_CHANNEL;
    else process.env.BLIBS_BROWSER_CHANNEL = previous;
  });
  const channels: string[] = [];
  const missing = async (_profile: string, options?: { channel?: string }) => {
    const channel = options?.channel ?? '';
    channels.push(channel);
    throw new Error(`Chromium distribution '${channel}' is not found`);
  };
  await assert.rejects(browserContext(home, true, missing), /Install Google Chrome or Microsoft Edge/);
  assert.deepEqual(channels, ['chrome', 'msedge']);

  channels.length = 0;
  await assert.rejects(browserContext(home, true, async (_profile, options) => {
    channels.push(options?.channel ?? '');
    throw new Error('Profile is already open.');
  }), /Could not open Chrome/);
  assert.deepEqual(channels, ['chrome']);

  process.env.BLIBS_BROWSER_CHANNEL = 'msedge';
  channels.length = 0;
  await assert.rejects(browserContext(home, false, missing), /Install Google Chrome or Microsoft Edge/);
  assert.deepEqual(channels, ['msedge']);
});

test('only one worker can use a blibs profile at a time', async (t) => {
  const { acquireProfile } = await import('../src/service/lightpanda.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-profile-lock-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const release = acquireProfile(home);
  try {
    assert.throws(() => acquireProfile(home), /already in use/);
  } finally { release(); }
  acquireProfile(home)();
});

test('the worker and Lightpanda modules do not load playwright-core at startup', () => {
  const worker = new URL('../build/src/service/worker.js', import.meta.url).href;
  const check = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import(${JSON.stringify(worker)}).then(() => {
      const loaded = Object.keys(process.getBuiltinModule('module')._cache).some((id) => id.includes('playwright-core'));
      if (loaded) process.exit(1);
    });`,
  ], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
});

test('CLI lists reply status and retries a saved unconfirmed result without exposing its text', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-reply-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'history');
  fs.mkdirSync(dir);
  const outbox = new Outbox(dir);
  const item = outbox.enqueue('muse', 'Private output', 'https://muse.ai/thread/private');
  const cli = fileURLToPath(new URL('../build/src/service/cli.js', import.meta.url));
  const run = (...args: string[]) => spawnSync(process.execPath, [cli, ...args], {
    encoding: 'utf8', env: { ...process.env, BLIBS_HOME: home },
  });
  assert.equal(run('retry-reply', item.id).status, 1);
  outbox.replace({ ...item, attempts: 1, status: 'unconfirmed', priorIds: ['old:user'] });
  const listing = run('replies');
  assert.equal(listing.status, 0);
  assert.equal(JSON.parse(listing.stdout)[0].id, item.id);
  assert.doesNotMatch(listing.stdout, /Private output|muse.ai/);
  assert.equal(run('retry-reply', item.id).status, 0);
  assert.deepEqual(outbox.list()[0], { ...item, attempts: 1, status: 'queued',
    priorIds: ['old:user'], retryAfterUnconfirmed: true });
});

test('macOS CLI applies compact Node settings in the same process before starting the worker', {
  skip: process.platform !== 'darwin' || !process.execve,
}, (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-memory-cli-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const trace = path.join(home, 'trace.jsonl');
  const preload = path.join(home, 'trace.mjs');
  fs.writeFileSync(preload, `
    import fs from 'node:fs';
    const { compactAllocator, compactNodeArgument } = await import(
      ${JSON.stringify(new URL('../build/src/service/memory-settings.js', import.meta.url).href)}
    );
    fs.appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
      pid: process.pid,
      compact: process.execArgv.includes(compactNodeArgument)
        && Object.entries(compactAllocator).every(([key, value]) => process.env[key] === value),
    }) + '\\n');
  `);
  const cli = fileURLToPath(new URL('../build/src/service/cli.js', import.meta.url));
  const result = spawnSync(process.execPath, ['--import', preload, cli, 'run'], {
    env: { ...process.env, BLIBS_HOME: home }, encoding: 'utf8', timeout: 5_000,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /initialize the Lightpanda session/);
  const [original, compact, ...extra] = fs.readFileSync(trace, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(original.compact, false);
  assert.deepEqual(compact, { pid: original.pid, compact: true });
  assert.deepEqual(extra, []);
});

test('only the addressed device receives the command with its original role label', () => {
  const text = 'You: /device Desk @codex /resume $alpha first Continue';
  assert.equal(localCommand(text, 'desk'), 'You: @codex /resume $alpha first Continue');
  assert.equal(localCommand(text, 'desktop'), '');
  assert.equal(localCommand('/device desk @blibs'), '');
  assert.equal(localCommand('@blibs'), '@blibs');
  for (const device of ['desk', 'laptop']) {
    assert.equal(localCommand('@blibs', device), '@blibs');
    assert.equal(localCommand('You: @blibs /devices', device), 'You: @blibs /devices');
    assert.equal(localCommand('@blibs /devices @codex', device), '');
    assert.equal(localCommand('@codex /new $alpha first Test', device), '');
  }
  assert.equal(localCommand('/device @blibs', 'desk'), '');
  assert.equal(localCommand('/clear', 'desk'), '/clear');
});
