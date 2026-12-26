import fs, { mkdtempSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SocialStore } from '../src/store.ts';
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, renameSync: vi.fn(actual.renameSync) };
});
const dirs: string[] = [];
function dir() {
  const d = mkdtempSync(join(tmpdir(), 'socialmedia-test-'));
  dirs.push(d);
  return d;
}
afterEach(() => {
  vi.mocked(renameSync).mockReset().mockImplementation(fs.renameSync);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const item = {
  id: 'bilibili:42:123',
  platform: 'bilibili',
  accountId: '42',
  authorId: '7',
  author: '朋友',
  text: '你好',
  target: { oid: '99', type: 1, root: '123', parent: '123' },
  occurredAt: 123,
  status: 'pending' as const,
};
describe('durable social state', () => {
  it('commits a full focus list and its video details together, retaining observations on retry', () => {
    const d = dir();
    const store = new SocialStore(d);
    const works = Array.from({ length: 8 }, (_, i) => ({
      platform: 'bilibili', accountId: '42', ownerId: '7',
      video: { aid: String(i + 1), id: 'av' + (i + 1), title: '作品' + i,
        url: 'https://www.bilibili.com/video/av' + (i + 1), updatedAt: new Date().toISOString() },
    }));
    store.rememberVideo(works[0].video, '已看过');
    const before = store.recordsRevision;
    const rename = vi.mocked(renameSync).mockClear().mockImplementationOnce(() => { throw Error('disk full'); });
    expect(() => store.saveFocusWorks(works)).toThrow('disk full');
    expect(store.focusWorks()).toEqual([]);
    expect(store.videos()).toHaveLength(1);
    expect(store.recordsRevision).toBe(before);
    expect(new SocialStore(d).videos()).toHaveLength(1);
    rename.mockClear();
    store.saveFocusWorks(works);
    expect(rename).toHaveBeenCalledTimes(1);
    expect(store.recordsRevision).not.toBe(before);
    const reopened = new SocialStore(d);
    expect(reopened.focusWorks()).toEqual(works);
    expect(reopened.videos().map(v => v.id)).toEqual(works.map(w => w.video.id));
    expect(reopened.video('1')?.observation).toBe('已看过');
    const revision = reopened.recordsRevision;
    rename.mockImplementationOnce(() => { throw Error('disk full'); });
    expect(() => reopened.rememberVideo(works[0].video, '未保存')).toThrow('disk full');
    expect(reopened.video('1')?.observation).toBe('已看过');
    expect(reopened.recordsRevision).toBe(revision);
  });
  it('keeps paging progress durable without rewriting unchanged notification cursors', () => {
    const d = dir();
    const store = new SocialStore(d), key = 'bilibili:42:reply';
    const rename = vi.mocked(renameSync).mockClear().mockImplementationOnce(() => { throw Error('disk full'); });
    expect(() => store.feed(key, 100)).toThrow('disk full');
    expect(store.feed(key, 120)).toEqual({ sinceAt: 120 });
    rename.mockClear();
    store.checkpoint(key, undefined, 119);
    store.checkpoint(key, undefined, 120);
    expect(rename).not.toHaveBeenCalled();
    const cursor = {id: 'one', time: 125};
    store.checkpoint(key, cursor, 140);
    store.checkpoint(key, {...cursor}, 130);
    expect(rename).toHaveBeenCalledTimes(1);
    store.checkpoint(key, {...cursor, id:'two'}, 155);
    expect(rename).toHaveBeenCalledTimes(2);
    const page = new SocialStore(d).feed(key);
    expect(page).toEqual({ sinceAt:120, scanMaxAt:155, cursor:{id:'two',time:125} });
    rename.mockImplementationOnce(() => { throw Error('disk full'); });
    expect(() => store.checkpoint(key, undefined, 130)).toThrow('disk full');
    expect(store.feed(key)).toEqual(page);
    store.checkpoint(key, undefined, 130);
    expect(new SocialStore(d).feed(key)).toEqual({sinceAt:155});
  });
  it('saves all comment pages once with the same root, children and last update order', () => {
    const d = dir(), store = new SocialStore(d);
    const row = (id: string) => ({ id, author:'访客', text:'原话', target:{...item.target, parent:id} });
    const rename = vi.mocked(renameSync).mockClear();
    store.rememberComments(
      {root:row('123'), items:[{...row('456'), replies:[row('789')]}]},
      {items:[{...row('456'),text:'更正'}]},
    );
    expect(rename).toHaveBeenCalledTimes(1);
    expect(new SocialStore(d).publicComments().map(r => [r.id, r.text]))
      .toEqual([['123','原话'],['789','原话'],['456','更正']]);
    const revision = store.recordsRevision;
    rename.mockImplementationOnce(() => { throw Error('disk full'); });
    expect(() => store.rememberComments({ items: [row('321')] })).toThrow('disk full');
    expect(store.recordsRevision).toBe(revision);
    expect(store.publicComments().map(r => r.id)).toEqual(['123','789','456']);
  });

  it('reconciles a pending mention only with a receipt for the exact account and floor', () => {
    const d = dir();
    const store = new SocialStore(d);
    store.addInbox({ ...item, notificationType: 'mention' });
    const reply = { id: 'sent', platform: item.platform, accountId: item.accountId,
      inboxId: item.id, text: '接上了', target: item.target };
    for (const row of [{ ...reply, id: 'other', accountId: '99' },
      { ...reply, id: 'other-thread', target: { ...item.target, parent: '99' } }]) {
      store.reserve(row);
      store.updateSend(row.id, { status: 'sent', receiptId: row.id });
    }
    store.reserve(reply);
    store.updateSend(reply.id, { status: 'unknown' });
    expect(store.interactionCounts().pending).toBe(1);
    expect(store.unsettledSendCount()).toBe(1);
    const pending = store.pendingInbox();
    expect(pending).toEqual(store.inbox());
    pending[0].target.parent = 'changed';
    expect(store.getInbox(item.id)?.target).toEqual(item.target);
    store.updateSend(reply.id, { status: 'sent' });
    expect(store.interactionCounts().pending).toBe(1);
    store.updateSend(reply.id, { status: 'sent', receiptId: '55' });
    const restored = new SocialStore(d);
    expect(restored.getInbox(item.id)?.status).toBe('handled');
    expect(restored.interactionCounts().pending).toBe(0);
    expect(restored.pendingInbox()).toEqual([]);
    expect(restored.unsettledSendCount()).toBe(0);
    expect(restored.timelineRecords(true).inbox[0].status).toBe('handled');
    expect(JSON.parse(fs.readFileSync(join(d, 'state.json'), 'utf8')).inbox[0].status).toBe('pending');
  });
  it('summarizes only the current platform, account and work without copying messages', () => {
    const store = new SocialStore(dir());
    const send = { id: 'r1', platform: item.platform, accountId: item.accountId, target: item.target, text: '消息' };
    const result = () => store.workParticipation('bilibili','42','99');
    const outbox = vi.spyOn(store, 'outbox');
    for (const other of [{...send, id:'other', accountId:'73'}, {...send,id:'d',platform:'douyin'},
        {...send, id:'work',target:{...send.target,oid:'98'}}]) {
      store.reserve(other);
      store.updateSend(other.id, {status:'sent',receiptId:other.id});
    }
    expect(result()).toEqual({comments:0,participation:'unseen'});
    store.reserve(send);
    expect(store.unsettledSendCount()).toBe(1);
    expect(result()).toEqual({comments:0,participation:'unknown'});
    store.updateSend(send.id, {status:'rejected'});
    expect(result()).toEqual({comments:0,participation:'unseen'});
    const visibility = {status:'self-only' as const, checkedAt: new Date().toISOString(), detail:'仅本人'};
    store.reserve({...send, id:'r2'});
    store.updateSend('r2', {status:'sent', receiptId:'123', visibility});
    expect(result()).toEqual({comments:1,participation:'limited'});
    store.reserve({...send, id:'r3'});
    store.updateSend('r3', {status:'sent', receiptId:'124', visibility:{...visibility, status:'public'}});
    expect(result()).toEqual({comments:2,participation:'public'});
    expect(outbox).not.toHaveBeenCalled();
  });
  it.runIf(process.platform === 'win32')('retries the same flushed snapshot on a brief file lock', () => {
    const d = dir();
    const store = new SocialStore(d);
    store.addInbox(item);
    const rename = vi.mocked(renameSync).mockClear().mockImplementationOnce(() => {
      expect(new SocialStore(d).inbox()).toEqual([item]);
      throw Object.assign(new Error('locked'), { code: 'EPERM' });
    });
    const next = { at: 1, nextAt: 2, cursor: 3 };
    store.saveFocusCheck('owner', next);
    expect(rename).toHaveBeenCalledTimes(2);
    expect(rename.mock.calls[1]).toEqual(rename.mock.calls[0]);
    const restored = new SocialStore(d);
    expect(restored.focusCheck('owner')).toEqual(next);
    expect(restored.inbox()).toEqual([item]);
    expect(readdirSync(d)).toEqual(['state.json']);
  });
  it.each(['EPERM', 'EIO'])('preserves the last valid snapshot on persistent %s', (code) => {
    const d = dir();
    const store = new SocialStore(d);
    store.addInbox(item);
    const error = Object.assign(new Error('cannot replace state'), { code });
    const rename = vi.mocked(renameSync).mockClear().mockImplementation(() => {
      throw error;
    });
    expect(() => store.saveFocusCheck('owner', { at: 1, nextAt: 2 })).toThrow(error);
    expect(store.focusCheck('owner')).toBeUndefined();
    if (process.platform === 'win32' && code === 'EPERM')
      expect(rename.mock.calls.length).toBeGreaterThan(1);
    else expect(rename).toHaveBeenCalledTimes(1);
    expect(readdirSync(d)).toEqual(['state.json']);
    const restored = new SocialStore(d);
    expect(restored.inbox()).toEqual([item]);
    expect(restored.focusCheck('owner')).toBeUndefined();
  });
  it('keeps unread messages and deduplicates after restart', () => {
    const d = dir();
    const a = new SocialStore(d);
    a.addInbox(item);
    a.addInbox(item);
    const b = new SocialStore(d);
    expect(b.inbox()).toEqual([item]);
  });
  it('keeps attempted owner DM replies reserved across restart even before a receipt', () => {
    const d = dir();
    const key = 'direct-conversation:incoming-message';
    new SocialStore(d).reserveDouyinOwnerReply(key);
    const restored = new SocialStore(d);
    expect(() => restored.reserveDouyinOwnerReply(key)).toThrow(/不重复发送/);
    restored.douyinOwnerReplyReceipt(key, '1234');
    expect(() => new SocialStore(d).reserveDouyinOwnerReply(key)).toThrow(/不重复发送/);
  });
  it('never automatically retries an interrupted external send', () => {
    const d = dir();
    const a = new SocialStore(d);
    a.reserve({
      id: 'op1',
      platform: 'bilibili',
      accountId: '42',
      text: '你好',
      target: item.target,
    });
    const b = new SocialStore(d);
    expect(b.outbox()[0].status).toBe('unknown');
    expect(() =>
      b.reserve({
        id: 'op1',
        platform: 'bilibili',
        accountId: '42',
        text: '再发',
        target: item.target,
      }),
    ).toThrow(/已存在/);
  });
  it('fails closed on damaged state without replacing evidence', () => {
    const d = dir();
    writeFileSync(join(d, 'state.json'), '{oops');
    expect(() => new SocialStore(d)).toThrow(/记录无法读取/);
  });
});

it('adds public context to legacy state without changing notifications or send records', () => {
  const d = dir();
  const sent = {
    id: 'old',
    platform: 'bilibili',
    accountId: '42',
    text: '原有发言',
    target: item.target,
    status: 'sent',
    createdAt: '2026-10-01T00:00:00Z',
    receiptId: '1234567890123456789',
  };
  writeFileSync(
    join(d, 'state.json'),
    JSON.stringify({ version: 1, inbox: [item], outbox: [sent], feeds: {} }),
  );
  const store = new SocialStore(d);
  store.rememberVideo({
    aid: '99',
    id: 'av99',
    title: '原标题',
    url: 'https://www.bilibili.com/video/av99/',
  });
  store.rememberComments({
    items: [{ id: '123', author: '朋友', text: '原话', target: item.target }],
  });
  const loaded = new SocialStore(d);
  expect(loaded.inbox()).toEqual([item]);
  expect(loaded.outbox()).toEqual([sent]);
  expect(loaded.comment({ parent: '123', root: '123', type: 1, oid: '99' })?.text).toBe('原话');
  expect(loaded.video('99')?.title).toBe('原标题');
});
