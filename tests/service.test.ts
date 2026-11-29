import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Outbox } from '../server/outbox.ts';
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
  assert.deepEqual(JSON.parse(run('config', 'show').stdout), {
    projectsDir: projects, harnesses: ['codex'], models: { codex: 'existing-model' },
  });
  assert.equal(run('setup', '--projects-dir', projects, '--harnesses', 'opencode,opencode', '--no-start', '--no-login').status, 0);
  assert.equal(run('harness', 'enable', 'codex').status, 0);
  assert.equal(run('harness', 'disable', 'opencode').status, 0);
  assert.equal(run('harness', 'model', 'codex', 'default').status, 0);
  assert.notEqual(run('config', 'set', 'projects-dir', path.join(home, 'missing')).status, 0);
  assert.notEqual(run('harness', 'enable', 'fake-id').status, 0);
  assert.deepEqual(JSON.parse(run('config', 'show').stdout), { projectsDir: projects, harnesses: ['codex'], models: {} });
  assert.equal(JSON.parse(fs.readFileSync(path.join(history, 'relay-state.json'), 'utf8')).modelDefaults.codex, 'existing-model');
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
