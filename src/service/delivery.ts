import { setTimeout as delay } from 'node:timers/promises';
import type { Outbox, OutboxItem } from '../../server/outbox.js';
import { museThread } from './muse.js';
import type { MuseBrowser } from './muse.js';

const RECEIPT_CHECKS = 3;
type DeliveryBrowser = Pick<MuseBrowser, 'navigate' | 'prepareReply' | 'confirmReply'>;

function log(item: OutboxItem, event: string): void {
  console.info(JSON.stringify({
    time: new Date().toISOString(), component: 'blibs-delivery', event, replyId: item.id, attempts: item.attempts,
  }));
}

/** Owns the durable transition before submit, and confirms it on a fresh page. */
export class ReplyDelivery {
  private readonly outbox: Outbox;
  private readonly openBrowser: () => Promise<DeliveryBrowser>;
  private readonly knownIds: (thread: string) => string[];
  private wake: (() => void) | undefined;

  constructor(outbox: Outbox, openBrowser: ReplyDelivery['openBrowser'], knownIds: ReplyDelivery['knownIds']) {
    this.outbox = outbox;
    this.openBrowser = openBrowser;
    this.knownIds = knownIds;
  }

  notify(): void { this.wake?.(); }

  private pending(): OutboxItem[] {
    return this.outbox.list().filter(({ provider, status }) =>
      provider === 'muse' && (status === 'queued' || status === 'sending'));
  }

  async wait(signal: AbortSignal, untilSweep: number): Promise<void> {
    let milliseconds = untilSweep;
    for (const item of this.pending()) {
      milliseconds = Math.min(milliseconds, Math.max(250, (item.nextCheckAt ?? 0) - Date.now()));
    }
    const pause = new AbortController();
    this.wake = () => pause.abort();
    await delay(milliseconds, undefined, { signal: AbortSignal.any([signal, pause.signal]) }).catch(() => {});
    this.wake = undefined;
  }

  async drain(signal: AbortSignal): Promise<void> {
    const now = Date.now();
    const items = this.pending().filter((item) => (item.nextCheckAt ?? 0) <= now).slice(0, 10);
    for (const item of items) {
      if (signal.aborted) break;
      const thread = item.threadId && museThread(item.threadId);
      if (!thread) {
        this.outbox.replace({ ...item, status: 'failed', error: 'Muse reply has no valid conversation.' });
        log(item, 'invalid-conversation');
        continue;
      }
      if (item.status === 'sending') await this.reconcile(item, thread, signal);
      else await this.submit(item, thread, signal);
    }
  }

  private async submit(item: OutboxItem, thread: string, signal: AbortSignal): Promise<void> {
    let browser: DeliveryBrowser;
    let draft: Awaited<ReturnType<MuseBrowser['prepareReply']>>;
    try {
      browser = await this.openBrowser();
      if (item.retryAfterUnconfirmed && item.priorIds) {
        if (!await browser.navigate(thread)) throw new Error('Muse conversation unavailable.');
        const existing = await browser.confirmReply(item.text, item.priorIds ?? [], item.receiptId);
        if (existing) {
          if (!signal.aborted) this.sent(item, existing);
          return;
        }
      }
      draft = await browser.prepareReply(thread, item.text, this.knownIds(thread));
    } catch {
      if (signal.aborted) return;
      const checks = (item.deliveryChecks ?? 0) + 1;
      this.defer(item, checks, 'Could not prepare the Muse composer.', 'composer-unavailable');
      return;
    }
    if (signal.aborted) return;
    const pending: OutboxItem = {
      ...item, status: 'sending', attempts: (item.attempts || 0) + 1,
      priorIds: draft.priorIds, receiptId: undefined, retryAfterUnconfirmed: undefined,
      deliveryChecks: 0, nextCheckAt: undefined, error: undefined,
    };
    this.outbox.replace(pending);
    log(pending, 'submitting');
    try {
      await draft.send();
      // Give the submit time to reach Muse before leaving the composer.
      await browser.confirmReply(pending.text, draft.priorIds);
    } catch {
      // The click may have reached Muse. Reconcile even when the browser reports an error.
    }
    if (!signal.aborted) await this.reconcile(pending, thread, signal);
  }

  private async reconcile(item: OutboxItem, thread: string, signal: AbortSignal): Promise<void> {
    let receipt: string | undefined;
    let inspected = false;
    try {
      if (item.priorIds) {
        const browser = await this.openBrowser();
        if (await browser.navigate(thread)) {
          receipt = await browser.confirmReply(item.text, item.priorIds, item.receiptId);
          inspected = true;
        }
      }
    } catch {
      // A temporary navigation failure gives no information about the send.
    }
    if (signal.aborted) return;
    if (item.priorIds && !inspected) {
      this.outbox.replace({ ...item, nextCheckAt: Date.now() + 10_000, error: 'Cannot load Muse to check delivery.' });
      log(item, 'receipt-page-unavailable');
      return;
    }
    if (receipt) {
      this.sent(item, receipt);
      return;
    }
    const checks = item.priorIds ? (item.deliveryChecks ?? 0) + 1 : RECEIPT_CHECKS;
    if (checks >= RECEIPT_CHECKS) {
      this.outbox.replace({ ...item, status: 'unconfirmed', deliveryChecks: checks, nextCheckAt: undefined,
        error: 'Muse did not confirm delivery. Check the chat before retrying.' });
      log(item, 'delivery-unconfirmed');
      return;
    }
    this.defer(item, checks, 'Waiting for Muse to confirm delivery.', 'receipt-pending');
  }

  private defer(item: OutboxItem, checks: number, error: string, event: string): void {
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(5, checks - 1));
    this.outbox.replace({ ...item, deliveryChecks: checks, nextCheckAt: Date.now() + delay, error });
    log(item, event);
  }

  private sent(item: OutboxItem, receiptId: string): void {
    this.outbox.replace({
      ...item, status: 'sent', sentAt: Date.now(), receiptId,
      priorIds: undefined, deliveryChecks: undefined, nextCheckAt: undefined, error: undefined, retryAfterUnconfirmed: undefined,
    });
    log(item, 'delivered');
  }
}
