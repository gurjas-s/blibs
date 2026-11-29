import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export interface OutboxItem {
  id: string;
  provider: string;
  text: string;
  threadId?: string;
  ts: number;
  status: 'queued' | 'sending' | 'sent' | 'failed' | 'unconfirmed';
  attempts: number;
  sentAt?: number;
  error?: string;
  priorIds?: string[];
  receiptId?: string;
  deliveryChecks?: number;
  nextCheckAt?: number;
  retryAfterUnconfirmed?: boolean;
}

export function writeJson(file: string, value: unknown): void {
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flush: true });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export class Outbox {
  private readonly file: string;

  constructor(dataDir: string) {
    this.file = path.join(dataDir, 'outbox.json');
  }

  list(): OutboxItem[] {
    if (!fs.existsSync(this.file)) return [];
    return JSON.parse(fs.readFileSync(this.file, 'utf8')) as OutboxItem[];
  }

  private save(items: OutboxItem[]): void {
    const completed = items.filter(({ status }) => status === 'sent' || status === 'failed');
    const retained = new Set(completed.slice(-500).map(({ id }) => id));
    writeJson(this.file, items.filter((item) => item.status !== 'sent' && item.status !== 'failed' || retained.has(item.id)));
  }

  enqueue(provider: string, text: string, threadId?: string): OutboxItem {
    const item: OutboxItem = { id: randomUUID(), provider, text, threadId, ts: Date.now(), status: 'queued', attempts: 0 };
    this.save([...this.list(), item]);
    return item;
  }

  replace(item: OutboxItem): void {
    this.save(this.list().map((entry) => entry.id === item.id ? item : entry));
  }
}
