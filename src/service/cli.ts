#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline/promises';
import { HARNESS_KINDS } from '../../server/harness/registry.js';
import { Outbox } from '../../server/outbox.js';
import { parseModel } from '../../server/relay-state.js';
import { validDevice } from './device.js';
import { homeDir, installedHarnesses, readSettings, saveSettings, setProjectsDir } from './config.js';
import { LaunchAgent } from './launch-agent.js';
import { applyWorkerMemorySettings } from './memory-settings.js';

const help = `blibs connects Muse to local coding harnesses.

blibs setup [--projects-dir PATH] [--harnesses ID,ID] [--no-login] [--no-start]
blibs login
blibs run
blibs start | stop                     Manage startup at login on macOS
blibs status | logs | replies
blibs retry-reply ID                   Queue a checked, unconfirmed reply
blibs config show
blibs config set projects-dir PATH
blibs config set device NAME
blibs config unset device
blibs harness enable | disable ID
blibs harness permissions ID full|restricted  Default is full
blibs harness model ID MODEL           Use "default" to clear the override

Harness IDs: ${HARNESS_KINDS.map(({ id }) => id).join(', ')}`;

const entry = fileURLToPath(import.meta.url);
const home = homeDir();
const agent = new LaunchAgent(home);

function knownHarness(id: string | undefined): string {
  if (!id || !HARNESS_KINDS.some((kind) => kind.id === id)) throw new Error('Choose opencode, codex, or claude-code.');
  return id;
}

async function signIn(): Promise<void> {
  const restart = agent.running();
  if (restart) await agent.stop();
  try {
    const { login } = await import('./worker.js');
    await login(home);
  } finally {
    if (restart) agent.start(home, entry);
  }
}

async function setup(args: string[]): Promise<void> {
  let projectsDir: string | undefined;
  let selected: string | undefined;
  let signInAfterSetup = true;
  let startAfterSetup = process.platform === 'darwin';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--projects-dir' && args[i + 1] && !args[i + 1].startsWith('--')) projectsDir = args[++i];
    else if (arg === '--harnesses' && args[i + 1] !== undefined && !args[i + 1].startsWith('--')) selected = args[++i];
    else if (arg === '--no-login') signInAfterSetup = false;
    else if (arg === '--no-start') startAfterSetup = false;
    else throw new Error('See blibs --help for setup options.');
  }

  const settings = readSettings(home);
  if ((projectsDir === undefined || selected === undefined) && process.stdin.isTTY) {
    const prompts = createInterface({ input: process.stdin, output: process.stdout });
    try {
      projectsDir ??= (await prompts.question(`Projects directory [${settings.projectsDir}]: `)).trim() || settings.projectsDir;
      if (selected === undefined) {
        const detected = installedHarnesses();
        if (detected.length) console.log(`Detected harnesses: ${detected.join(', ')}`);
        selected = await prompts.question(`Harness IDs to enable [${settings.harnesses.join(', ') || 'none'}]: `);
        if (!selected.trim()) selected = settings.harnesses.join(',');
      }
    } finally {
      prompts.close();
    }
  }

  settings.projectsDir = setProjectsDir(projectsDir ?? settings.projectsDir);
  if (selected !== undefined) settings.harnesses = [...new Set(selected.split(',').map((id) => id.trim()).filter(Boolean).map(knownHarness))];
  saveSettings(home, settings);
  console.log('Saved blibs settings.');
  if (signInAfterSetup) await signIn();
  if (startAfterSetup) {
    agent.start(home, entry);
    console.log('blibs is set to run at login.');
  }
}

async function main([command, action, value, ...args]: string[]): Promise<void> {
  switch (command) {
    case undefined:
    case '--help':
    case '-h':
      console.log(help);
      return;
    case 'setup':
      await setup(process.argv.slice(3));
      return;
    case 'login':
      await signIn();
      return;
    case 'run': {
      applyWorkerMemorySettings();
      const controller = new AbortController();
      const stop = (): void => { controller.abort(); };
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      const { runService } = await import('./worker.js');
      await runService(home, controller);
      return;
    }
    case 'start':
      agent.start(home, entry);
      console.log('blibs is set to run at login.');
      return;
    case 'stop':
      if (process.platform !== 'darwin') throw new Error('Stop the foreground service with Ctrl+C or use your OS service manager.');
      await agent.stop();
      console.log('Stopped the blibs login service.');
      return;
    case 'status': {
      try {
        const status = fs.readFileSync(path.join(home, 'status.json'), 'utf8');
        const { pid } = JSON.parse(status) as { pid: number };
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('Invalid status.');
        process.kill(pid, 0);
        console.log(status.trim());
      } catch {
        console.log(agent.running() ? 'The blibs login service is starting.' : 'blibs is stopped.');
      }
      return;
    }
    case 'logs': {
      const file = path.join(home, 'service.log');
      console.log(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trimEnd() : 'No service log. Foreground runs log to the terminal.');
      return;
    }
    case 'replies': {
      const outbox = new Outbox(path.join(home, 'history'));
      const items = outbox.list().filter(({ provider }) => provider === 'muse');
      const recent = new Set(items.slice(-20).map(({ id }) => id));
      const visible = items.filter(({ id, status }) => recent.has(id) || status === 'queued'
        || status === 'sending' || status === 'unconfirmed');
      console.log(JSON.stringify(visible.map(({ id, status, attempts, ts, error }) => ({
        id, status, attempts, queuedAt: new Date(ts).toISOString(), error,
      })), null, 2));
      return;
    }
    case 'retry-reply': {
      if (!action || value) throw new Error('Use blibs retry-reply ID.');
      const { acquireProfile } = await import('./lightpanda.js');
      const release = acquireProfile(home);
      try {
        const outbox = new Outbox(path.join(home, 'history'));
        const item = outbox.list().find(({ id, provider }) => id === action && provider === 'muse');
        if (!item || item.status !== 'unconfirmed') throw new Error('Choose an unconfirmed reply from blibs replies.');
        outbox.replace({ ...item, status: 'queued', retryAfterUnconfirmed: true,
          deliveryChecks: undefined, nextCheckAt: undefined, error: undefined });
        console.log('Queued the saved reply. Start blibs to check and deliver it.');
      } finally { release(); }
      return;
    }
    case 'config': {
      if (action === 'show' && !value) {
        console.log(JSON.stringify(readSettings(home), null, 2));
        return;
      }
      const settings = readSettings(home);
      if (action === 'unset' && value === 'device' && !args.length) {
        delete settings.device;
      } else if (action === 'set' && value === 'device' && args.length === 1) {
        if (!validDevice(args[0])) throw new Error('Use 1 to 32 letters, digits, underscores or hyphens. Start with a letter or digit.');
        settings.device = args[0].toLowerCase();
      } else if (action === 'set' && value === 'projects-dir' && args.length === 1) {
        settings.projectsDir = setProjectsDir(args[0]);
      } else {
        throw new Error('Use blibs config set projects-dir PATH, config set device NAME or config unset device.');
      }
      saveSettings(home, settings);
      return;
    }
    case 'harness': {
      const id = knownHarness(value);
      const settings = readSettings(home);
      if (action === 'enable' && !args.length) settings.harnesses = [...new Set([...settings.harnesses, id])];
      else if (action === 'disable' && !args.length) settings.harnesses = settings.harnesses.filter((entry) => entry !== id);
      else if (action === 'permissions' && args.length === 1) {
        const mode = args[0];
        if (mode !== 'full' && mode !== 'restricted') throw new Error('Use full or restricted.');
        settings.permissions[id] = mode;
      } else if (action === 'model' && args.length === 1) {
        const model = parseModel(args[0]);
        if (!model) throw new Error('Enter a model ID or use "default".');
        if (model === 'default') delete settings.models[id];
        else settings.models[id] = model;
      } else throw new Error('See blibs --help for harness settings.');
      saveSettings(home, settings);
      return;
    }
    default:
      throw new Error('Unknown command. See blibs --help.');
  }
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  console.error(`blibs: ${error instanceof Error ? error.message : 'Command failed.'}`);
  process.exitCode = 1;
}
