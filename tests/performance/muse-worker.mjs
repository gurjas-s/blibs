import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Outbox } from '../../build/server/outbox.js';
import { HARNESS_KINDS } from '../../build/server/harness/registry.js';
import { runService } from '../../build/src/service/worker.js';

const controller = new AbortController();
process.once('SIGTERM', () => controller.abort());

async function measure({ directory, thread, id, model }) {
  const kind = HARNESS_KINDS.find((harness) => harness.id === id);
  if (!kind) throw new Error('Unknown harness.');
  const project = path.join(directory, 'project');
  fs.mkdirSync(project);
  const command = (kind.commandEnv && process.env[kind.commandEnv]) || kind.defaultCommand;
  const harness = kind.create({ command, cwd: project });
  const marker = 'blibs-memory-test-' + randomUUID();
  process.send({ phase: 'harness' });
  const run = harness.start(`Reply with exactly ${marker}. Use no tools and change no files.`, {
    model, onSessionCreated: () => {},
  });
  const kill = () => run.kill();
  controller.signal.addEventListener('abort', kill, { once: true });
  const timeout = setTimeout(kill, 90_000);
  let result;
  try {
    result = await run.promise;
  } finally {
    clearTimeout(timeout);
    controller.signal.removeEventListener('abort', kill);
  }
  controller.signal.throwIfAborted();
  if (!result.ok) throw new Error(`Harness failed (exit code ${result.code ?? 'unavailable'}). Check its sign-in and model settings.`);
  if (result.reply.trim() !== marker) throw new Error('Harness did not return the expected reply.');

  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({
    projectsDir: project, harnesses: [], models: {},
  }));
  const data = path.join(directory, 'history');
  fs.mkdirSync(data, { mode: 0o700 });
  const outbox = new Outbox(data);
  const item = outbox.enqueue('muse', `Sent from user's harness (${kind.name}).\n\n${result.reply.trim()}`, thread);
  process.env.BLIBS_POLL_MS = '3600000';
  process.send({ phase: 'reply' });
  // The first sweep imports existing messages without dispatching them.
  const service = runService(directory, controller);
  const checkReceipt = async () => {
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline && !controller.signal.aborted) {
      const receipt = outbox.list().find(({ id }) => id === item.id);
      if (receipt?.status === 'sent' && receipt.receiptId && receipt.attempts === 1) return;
      if (receipt?.status === 'failed' || receipt?.status === 'unconfirmed') break;
      await delay(100, undefined, { signal: controller.signal });
    }
    throw new Error('Muse did not confirm the reply after one attempt. Check the test chat before running again.');
  };
  try {
    await Promise.race([checkReceipt(), service.then(() => {
      throw new Error('The Muse worker stopped before it confirmed the reply.');
    })]);
  } finally {
    controller.abort();
    await service;
  }

  process.send({ phase: 'idle' });
  await delay(1_000);
}

async function measureSync(directory) {
  fs.writeFileSync(path.join(directory, 'config.json'), JSON.stringify({
    projectsDir: directory, harnesses: [], models: {},
  }));
  process.env.BLIBS_POLL_MS = '3600000';
  const status = path.join(directory, 'status.json');
  process.send({ phase: 'sync' });
  // An empty history makes the first sweep import messages without dispatching.
  const service = runService(directory, controller);
  const waitForSync = async () => {
    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline && !controller.signal.aborted) {
      if (fs.existsSync(status)) {
        const current = JSON.parse(fs.readFileSync(status, 'utf8'));
        if (current.state === 'ready') return current.browserMode;
        throw new Error('Muse did not complete the main and side chat sync.');
      }
      await delay(100, undefined, { signal: controller.signal });
    }
    throw new Error('Muse sync timed out.');
  };
  try {
    const browserMode = await Promise.race([waitForSync(), service.then(() => {
      throw new Error('The Muse worker stopped before completing a sync.');
    })]);
    process.send({ phase: 'idle' });
    await delay(1_000, undefined, { signal: controller.signal });
    return browserMode;
  } finally {
    controller.abort();
    await service;
  }
}

process.once('message', async (options) => {
  try {
    if (options.sync) {
      process.send({ ok: true, browserMode: await measureSync(options.directory) });
    } else {
      await measure(options);
      process.send({ ok: true });
    }
  } catch (error) {
    process.send({ ok: false, error: error.message });
    process.exitCode = 1;
  } finally {
    process.disconnect();
  }
});
