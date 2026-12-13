import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { Outbox } from '../server/outbox.ts';
import { ReplyDelivery } from '../src/service/delivery.ts';

const A = 'https://muse.ai/thread/alpha';
const B = 'https://muse.ai/thread/beta';
const signal = new AbortController().signal;

function store(t: TestContext): Outbox {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'blibs-delivery-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  t.mock.method(console, 'info', () => {});
  return new Outbox(dir);
}

test('a stuck composer backs off while another conversation receives its reply', async (t) => {
  const outbox = store(t);
  const first = outbox.enqueue('muse', 'First', A);
  const second = outbox.enqueue('muse', 'Second', B);
  const submissions: string[] = [];
  const delivery = new ReplyDelivery(outbox, async () => ({
    navigate: async () => true,
    prepareReply: async (thread, text, known) => {
      if (thread === A) throw new Error('No composer');
      assert.deepEqual(known, ['old:user']);
      return { priorIds: known, send: async () => { submissions.push(text); } };
    },
    confirmReply: async () => 'confirmed:user',
  }), () => ['old:user']);
  await delivery.drain(signal);
  assert.deepEqual(submissions, ['Second']);
  assert.equal(outbox.list().find(({ id }) => id === first.id)?.attempts, 0);
  assert.ok(outbox.list().find(({ id }) => id === first.id)?.nextCheckAt);
  assert.equal(outbox.list().find(({ id }) => id === second.id)?.receiptId, 'confirmed:user');
});

test('an ambiguous click and an unavailable page can recover without a duplicate send', async (t) => {
  const outbox = store(t);
  outbox.enqueue('muse', 'Saved result', A);
  let actions = 0;
  let online = false;
  const browser = {
    navigate: async () => online,
    prepareReply: async () => ({
      priorIds: ['before:user'],
      send: async () => { actions++; throw new Error('Connection closed after click'); },
    }),
    confirmReply: async () => 'later:user',
  };
  await new ReplyDelivery(outbox, async () => browser, () => []).drain(signal);
  let [item] = outbox.list();
  assert.equal(item.status, 'sending');
  assert.equal(item.deliveryChecks, 0, 'Offline checks must not use the receipt check budget.');
  online = true;
  outbox.replace({ ...item, nextCheckAt: 0 });
  await new ReplyDelivery(outbox, async () => browser, () => []).drain(signal);
  [item] = outbox.list();
  assert.equal(item.status, 'sent');
  assert.equal(item.receiptId, 'later:user');
  assert.equal(actions, 1);
});

test('a missing receipt becomes visible and a checked retry can reuse a late receipt', async (t) => {
  const outbox = store(t);
  outbox.enqueue('muse', 'Saved result', A);
  let actions = 0;
  let receipt: string | undefined = undefined;
  const delivery = new ReplyDelivery(outbox, async () => ({
    navigate: async () => true,
    prepareReply: async () => ({ priorIds: ['before:user'], send: async () => { actions++; } }),
    confirmReply: async () => receipt,
  }), () => []);
  for (let pass = 0; pass < 3; pass++) {
    await delivery.drain(signal);
    outbox.replace({ ...outbox.list()[0], nextCheckAt: 0 });
  }
  const [item] = outbox.list();
  assert.equal(item.status, 'unconfirmed');
  assert.deepEqual(item.priorIds, ['before:user']);
  assert.equal(actions, 1);
  receipt = 'late:user';
  outbox.replace({ ...item, status: 'queued', retryAfterUnconfirmed: true });
  await delivery.drain(signal);
  assert.equal(outbox.list()[0].status, 'sent');
  assert.equal(outbox.list()[0].receiptId, 'late:user');
  assert.equal(actions, 1);
});
