import { execFile, fork } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { HARNESS_KINDS } from '../../build/server/harness/registry.js';
import { homeDir, readSettings } from '../../build/src/service/config.js';
import { compactAllocator, compactNodeArgument } from '../../build/src/service/memory-settings.js';
import { openLightpanda } from '../../build/src/service/lightpanda.js';
import { MUSE_ORIGIN, MuseBrowser, museThread } from '../../build/src/service/muse.js';

const exec = promisify(execFile);
const units = { B: 1 / 2 ** 20, KB: 1 / 1024, MB: 1, GB: 1024 };

export function parseFootprint(output) {
  const readings = new Map();
  let pid;
  for (const line of output.split('\n')) {
    const header = line.match(/^[^\s].*\[(\d+)\]: /);
    if (header) pid = Number(header[1]);
    const measurement = line.match(/^\s*phys_footprint:\s+([\d.]+)\s+(B|KB|MB|GB)\b/);
    if (pid && measurement) readings.set(pid, Number(measurement[1]) * units[measurement[2]]);
  }
  return readings;
}

export function processTree(output, pid) {
  const children = new Map();
  for (const [, id, parent, name] of output.matchAll(/^\s*(\d+)\s+(\d+)\s+([^\n]+)$/gm)) {
    const parentId = Number(parent);
    if (!children.has(parentId)) children.set(parentId, []);
    children.get(parentId).push([Number(id), name.trim()]);
  }
  const tree = new Map([[pid, 'node']]);
  for (const id of tree.keys()) {
    for (const [child, name] of children.get(id) ?? []) tree.set(child, name);
  }
  return tree;
}

async function sample(pid) {
  const { stdout } = await exec('/bin/ps', ['-axo', 'pid=,ppid=,comm='], { timeout: 2_000 });
  const tree = processTree(stdout, pid);
  // A short-lived child can exit between ps and footprint.
  const report = await exec('/usr/bin/footprint', ['--noCategories', ...[...tree.keys()].map(String)], {
    timeout: 2_000,
  }).catch((error) => {
    if (typeof error.code === 'number') return { stdout: error.stdout ?? '' };
    throw error;
  });
  const readings = parseFootprint(report.stdout);
  if (![...tree.keys()].every((id) => readings.has(id))) return;
  const memory = { node: readings.get(pid), lightpanda: 0, harness: 0 };
  for (const [id, name] of tree) {
    if (id === pid) continue;
    memory[path.basename(name).startsWith('lightpanda-') ? 'lightpanda' : 'harness'] += readings.get(id);
  }
  return { ...memory, total: memory.node + memory.lightpanda + memory.harness };
}

function summarize(samples) {
  const sorted = [...samples].sort((left, right) => left.total - right.total);
  const middle = Math.floor(sorted.length / 2);
  const median = (sorted[Math.floor((sorted.length - 1) / 2)].total + sorted[middle].total) / 2;
  return { samples: samples.length, median, peak: sorted.at(-1) };
}

async function runBenchmark(options, signal) {
  const phases = options.sync ? ['sync', 'idle'] : ['harness', 'reply', 'idle'];
  signal.throwIfAborted();
  const child = fork(new URL('./muse-worker.mjs', import.meta.url), [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: [...process.execArgv, compactNodeArgument],
    env: { ...process.env, ...compactAllocator },
  });
  const ended = once(child, 'exit');
  const samples = Object.fromEntries(phases.map((phase) => [phase, []]));
  let state;
  let result;
  child.on('message', (message) => {
    if (message.phase) state = message.phase;
    else result = message;
  });
  child.send(options);
  let complete = false;
  void ended.then(() => { complete = true; }, () => { complete = true; });
  const stop = () => child.kill();
  signal.addEventListener('abort', stop, { once: true });
  const timeout = setTimeout(stop, 180_000);
  try {
    while (!complete) {
      const phase = state;
      if (phase) {
        const reading = await sample(child.pid);
        if (reading && phase === state && (!['reply', 'sync'].includes(phase) || reading.lightpanda > 0)
          && (phase !== 'harness' || reading.harness > 0)) samples[phase].push(reading);
      }
      await delay(100);
    }
    await ended;
    const measurements = Object.fromEntries(phases.filter((phase) => samples[phase].length > 0)
      .map((phase) => [phase, summarize(samples[phase])]));
    const missing = phases.filter((phase) => samples[phase].length === 0);
    const error = !result?.ok ? result?.error ?? 'Benchmark process exited before completion.'
      : missing.length ? `No memory samples for: ${missing.join(', ')}.` : undefined;
    return { ok: !error, browserMode: result?.browserMode, phases: measurements, error };
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', stop);
    if (!complete) child.kill();
    await ended;
  }
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { help: { type: 'boolean' }, check: { type: 'boolean' }, sync: { type: 'boolean' }, send: { type: 'boolean' },
      'max-sync-mib': { type: 'string' }, stress: { type: 'string' } },
  });
  if (values.help) {
    console.log('npm run perf:muse -- --sync [--max-sync-mib 100] [--stress 8]');
    console.log('BLIBS_PERF_THREAD=URL npm run perf:muse -- --check');
    console.log('BLIBS_PERF_THREAD=URL npm run perf:muse -- --send [opencode codex claude-code]');
    return;
  }
  if ([values.check, values.send, values.sync].filter(Boolean).length !== 1 || (positionals.length && !values.send)) {
    throw new Error('Choose --check, --sync, or --send. Harness IDs require --send. See --help.');
  }
  const limit = values['max-sync-mib'];
  const maxSyncMiB = limit === undefined ? undefined : Number(limit);
  if (maxSyncMiB !== undefined && (!values.sync || !Number.isFinite(maxSyncMiB) || maxSyncMiB <= 0)) {
    throw new Error('--max-sync-mib requires --sync and a positive number.');
  }
  const repetitions = Number(values.stress ?? 1);
  if (values.stress !== undefined && (!values.sync || !Number.isInteger(repetitions) || repetitions < 2)) {
    throw new Error('--stress requires --sync and an integer of at least 2.');
  }
  if (process.platform !== 'darwin') throw new Error('This benchmark requires macOS footprint.');
  const configuredThread = process.env.BLIBS_PERF_THREAD;
  const thread = configuredThread && museThread(configuredThread);
  if (!values.sync && (!thread?.startsWith(MUSE_ORIGIN + '/thread/') || configuredThread !== thread)) {
    throw new Error('Set BLIBS_PERF_THREAD to the canonical URL of an existing Muse side chat.');
  }
  const ids = positionals.length ? [...new Set(positionals)] : HARNESS_KINDS.map(({ id }) => id);
  for (const id of ids) {
    if (!HARNESS_KINDS.some((kind) => kind.id === id)) throw new Error('Unknown harness. See --help.');
  }

  const profile = homeDir();
  const settings = readSettings(profile);
  const controller = new AbortController();
  const stop = () => controller.abort();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-perf-'));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const session = path.join(root, 'muse-session.json');
    fs.copyFileSync(path.join(profile, 'muse-session.json'), session, fs.constants.COPYFILE_EXCL);
    fs.chmodSync(session, 0o600);
    for (const name of fs.readdirSync(profile).filter((entry) => /^lightpanda-\d+\.\d+\.\d+-(aarch64|x86_64)-macos$/.test(entry))) {
      fs.copyFileSync(path.join(profile, name), path.join(root, name), fs.constants.COPYFILE_FICLONE);
    }
    if (values.sync) {
      const files = fs.readdirSync(root);
      for (let run = 1; run <= repetitions; run++) {
        const directory = path.join(root, String(run));
        fs.mkdirSync(directory, { mode: 0o700 });
        for (const file of files) fs.copyFileSync(path.join(root, file), path.join(directory, file), fs.constants.COPYFILE_FICLONE);
        const measurements = await runBenchmark({ directory, sync: true }, controller.signal);
        const peak = measurements.phases.sync?.peak.total;
        const belowLimit = maxSyncMiB === undefined ? undefined : peak !== undefined && peak < maxSyncMiB;
        const compactCompleted = values.stress === undefined ? undefined : measurements.browserMode === 'compact';
        console.log(JSON.stringify({ run, unit: 'MiB', ...measurements, maxSyncMiB, belowLimit, compactCompleted }));
        if (!measurements.ok || belowLimit === false || compactCompleted === false) process.exitCode = 1;
      }
      return;
    }
    const context = await openLightpanda(root, session);
    try {
      const browser = new MuseBrowser(await context.newPage());
      if (!await browser.navigate(thread) || !(await browser.read(true)).some(({ role }) => role === 'user')) {
        throw new Error('Open a saved Muse test side chat with at least one prior user message.');
      }
    } finally {
      await context.close();
    }
    if (values.check) {
      console.log('The signed-in Muse test chat is ready.');
      return;
    }

    const files = fs.readdirSync(root);
    let failed = false;
    for (const id of ids) {
      controller.signal.throwIfAborted();
      const directory = path.join(root, id);
      fs.mkdirSync(directory, { mode: 0o700 });
      for (const file of files) fs.copyFileSync(path.join(root, file), path.join(directory, file), fs.constants.COPYFILE_FICLONE);
      try {
        const measurements = await runBenchmark({ directory, thread, id, model: settings.models[id] }, controller.signal);
        console.log(JSON.stringify({ harness: id, model: settings.models[id] ?? 'default', unit: 'MiB', ...measurements }));
        failed ||= !measurements.ok;
      } catch (error) {
        failed = true;
        console.error(`${id}: ${error.message}`);
      }
    }
    if (failed) process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    fs.rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch((error) => {
    console.error(error.code === 'ENOENT' ? 'Build blibs and initialize the Muse profile with blibs login.' : error.message);
    process.exitCode = 1;
  });
}
