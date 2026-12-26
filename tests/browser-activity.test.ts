import { expect, it } from 'vitest';
import { BrowserQueue, BrowserMeter } from '../src/browser-activity.ts';

it('prioritizes queued owner messages without interrupting a submission, cancels only waiting jobs', async () => {
  const q = new BrowserQueue(), log: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = q.enqueue('send', 1, async () => { log.push('send'); await gate; log.push('receipt'); });
  const run = (name: string, priority: number, signal?: AbortSignal) =>
    q.enqueue(name,priority,async () => { log.push(name); },signal);
  const feed = run('feed',0);
  const controller = new AbortController();
  const cancelled = run('cancelled',1,controller.signal);
  const owner = run('owner',4), second = run('owner2',4);
  controller.abort();
  await expect(cancelled).rejects.toThrow();
  expect(q.labels()).toEqual(['owner','owner2','feed']);
  expect(log).toEqual(['send']);
  release();
  await Promise.all([first,feed,owner,second]);
  expect(log).toEqual(['send','receipt','owner','owner2','feed']);
  await q.drain();
});

it('keeps a bounded activity history and clears the busy state', () => {
  const meter = new BrowserMeter();
  for (let i = 0; i < 15; i++) {
    meter.start('test'+i,12,true);
    meter.ready();
    meter.navigated();
    meter.finish(true,'done');
  }
  const snapshot = meter.snapshot(undefined,'');
  expect(snapshot.active).toBeUndefined();
  expect(snapshot.recent).toHaveLength(8);
  expect(snapshot.recent[0]).toMatchObject({label:'test14',wait:12,reused:true});
});

it('permits only a read and a conversation together, keeping login and public writes exclusive', async () => {
  const q = new BrowserQueue(), log: string[] = [];
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const a = q.enqueue('comment', 2, async () => { await gate; log.push('read done'); }, undefined, undefined, 'read');
  const b = q.enqueue('send', 3, async () => { log.push('send'); });
  const c = q.enqueue('chat', 4, async () => { log.push('chat'); }, undefined, undefined, 'chat');
  await c;
  expect(log).toEqual(['chat']);
  finish();
  await Promise.all([a,b]);
  expect(log).toEqual(['chat', 'read done', 'send']);
});
