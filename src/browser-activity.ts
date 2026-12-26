import type { BrowserContext } from 'playwright-core';

export type BrowserTiming = {
  label: string; at: number; wait: number; startup: number; navigation: number;
  work: number; reused: boolean; ok: boolean; stage: string;
};

export type BrowserActivity = {
  running: boolean; tabs: number; pending: number; next?: string; mode?: string;
  active?: { label: string; since: number; stage: string; wait: number };
  concurrent?: BrowserActivity['active'];
  recent: BrowserTiming[]; heap?: { bytes: number; at: number };
};

// One context per platform. Only bounded metadata is kept, never a page URL or a message.
export class BrowserMeter {
  private recent: BrowserTiming[] = [];
  private current?: BrowserTiming;
  private stage: 'startup' | 'navigation' | 'work' = 'startup';
  private heap?: BrowserActivity['heap'];
  private sampled?: WeakRef<BrowserContext>;
  private sampling = false;
  private sampledAt = 0;
  start(label: string, wait: number, reused: boolean) {
    this.stage = 'startup';
    this.current = { label, at: Date.now(), wait, reused, stage: '启动浏览器',
      startup: 0, navigation: 0, work: 0, ok: false };
  }
  markReused() {
    if (this.current) this.current.reused = true;
  }
  ready(navigating = true) {
    this.stage = navigating ? 'navigation' : 'work';
    if (this.current) this.current.startup = Date.now() - this.current.at;
  }
  navigated() {
    this.stage = 'work';
    if (this.current) this.current.navigation = Date.now() - this.current.at - this.current.startup;
  }
  finish(ok: boolean, stage: string) {
    const row = this.current;
    if (!row) return;
    row.ok = ok;
    row.stage = stage;
    row[this.stage] = Math.max(0, Date.now() - row.at - row.startup - row.navigation);
    this.recent.unshift(row);
    this.recent.length = Math.min(this.recent.length, 8);
    this.current = undefined;
  }
  // Only requested by an open dashboard. CDP reports page JS heap, not process RSS.
  private async sample(ctx: BrowserContext) {
    if (this.sampling || (this.sampled?.deref() === ctx && Date.now() - this.sampledAt < 15000)) return;
    this.sampling = true;
    this.sampled = new WeakRef(ctx);
    this.sampledAt = Date.now();
    this.heap = undefined;
    try {
      const pages = ctx.pages();
      if (!pages.length) return;
      let bytes = 0;
      for (const page of pages) {
        const session = await ctx.newCDPSession(page);
        try { bytes += (await session.send('Runtime.getHeapUsage')).usedSize; }
        finally { await session.detach().catch(() => {}); }
      }
      this.heap = { bytes, at: Date.now() };
    } catch { /* Closing a tab or lack of CDP must not interrupt browsing. */ }
    finally { this.sampling = false; }
  }
  snapshot(ctx: BrowserContext | undefined, stage: string, labels: string[] = [], mode?: string, sample = false): BrowserActivity {
    if (ctx && this.sampled?.deref() !== ctx) this.heap = undefined;
    if (ctx && sample) void this.sample(ctx);
    const row = this.current;
    return { running: !!ctx, tabs: ctx?.pages().length ?? 0, mode,
      pending: labels.length, next: labels[0], recent: this.recent.slice(),
      heap: ctx && ctx === this.sampled?.deref() ? this.heap : undefined,
      active: row && { label: row.label, since: row.at, stage, wait: row.wait } };
  }
}

type Lane = 'exclusive' | 'read' | 'chat';
type Job = { lane: Lane; label: string; rank: number; at: number; run(): Promise<void>; cancel(): void };

// Priorities apply only at operation boundaries. Never interrupt a pending submission.
export class BrowserQueue {
  private waiting: Job[] = [];
  private active = new Set<Lane>();
  private drained: (() => void)[] = [];
  private ordered() {
    const now = Date.now();
    const score = (job: Job) => job.rank + Math.floor((now - job.at) / 30000);
    return this.waiting.sort((a, b) => score(b) - score(a) || a.at - b.at);
  }
  labels() { return this.ordered().map(job => job.label); }
  enqueue<T>(label: string, rank: number, action: (wait: number) => Promise<T>, signal?: AbortSignal, cancelled?: () => Error, lane: Lane = 'exclusive') {
    return new Promise<T>((resolve, reject) => {
      if (signal?.aborted) return reject(cancelled?.() ?? signal.reason);
      const job: Job = {
        lane, label, rank, at: Date.now(),
        run: async () => {
          signal?.removeEventListener('abort', job.cancel);
          try { resolve(await action(Date.now() - job.at)); } catch (err) { reject(err); }
        },
        cancel: () => {
          const i = this.waiting.indexOf(job);
          if (i >= 0) this.waiting.splice(i, 1);
          signal?.removeEventListener('abort', job.cancel);
          reject(cancelled?.() ?? signal?.reason ?? new Error('浏览器操作已取消'));
        },
      };
      this.waiting.push(job);
      signal?.addEventListener('abort', job.cancel, { once: true });
      void this.pump();
    });
  }
  private pump() {
    // A read and a conversation may share a browser, never a tab. Account
    // changes, window management and public submissions need both lanes.
    const next = this.ordered()[0];
    if (!next) {
      if (!this.active.size) for (const resolve of this.drained.splice(0)) resolve();
      return;
    }
    const job = !this.active.size ? next : this.waiting.find(j =>
      !this.active.has('exclusive') && j.lane !== 'exclusive' && !this.active.has(j.lane) &&
      (next.lane !== 'exclusive' || j.lane === 'chat' && this.active.has('read')));
    if (!job) return;
    this.waiting.splice(this.waiting.indexOf(job), 1);
    this.active.add(job.lane);
    void job.run().finally(() => {
      this.active.delete(job.lane);
      this.pump();
    });
    this.pump();
  }
  async drain() {
    for (const job of this.waiting.slice()) job.cancel();
    if (this.active.size) await new Promise<void>(resolve => this.drained.push(resolve));
  }
}
