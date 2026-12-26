import { expect, it } from 'vitest';
import { buildInteractions, commentLink, filterInteractions, replyCheckpoints } from '../src/interactions.ts';
import type { InboxItem, SendRecord } from '../src/platform.ts';
const target = { oid: '99', type: 1, root: '1234567890123456789', parent: '1234567890123456790' };
const incoming = {
  id: 'in',
  platform: 'bilibili',
  accountId: '42',
  author: '访客',
  authorId: '8',
  text: '这个安排很用心',
  target,
  occurredAt: 100,
  status: 'pending',
} as InboxItem;
const outgoing = {
  id: 'out',
  platform: 'bilibili',
  accountId: '42',
  text: '确实，那个小细节好可爱～',
  target,
  createdAt: new Date(101000).toISOString(),
  status: 'sent',
  receiptId: '1234567890123456791',
  inboxId: 'in',
  visibility: { status: 'public', checkedAt: new Date().toISOString(), detail: 'ok' },
} as SendRecord;
it('shows actual elapsed guest checks without filling a missing early observation', () => {
  const ack = Date.parse('2026-12-20T13:03:40Z');
  const at = (minutes: number) => new Date(ack + minutes * 60000).toISOString();
  const receipt: SendRecord = { ...outgoing, acknowledgedAt: at(0), visibilityImmediateResult: 'absent' };
  expect(replyCheckpoints(receipt, ack)).toBe('首查 · 访客未见　5 分钟后 · 待复查　30 分钟后 · 待复查');
  expect(replyCheckpoints({ ...receipt, visibilityLateCheckAt: at(104), visibilityLateResult: 'visible' }, ack + 105 * 60000))
    .toBe('首查 · 访客未见　5 分钟后 · 未核实　104 分钟后 · 访客可见');
  expect(replyCheckpoints({ ...receipt, visibilityFollowupAt: at(8), visibilityFollowupResult: 'inconclusive' }, ack + 9 * 60000))
    .toContain('8 分钟后 · 未核实');
  expect(replyCheckpoints(outgoing)).toBe('');
  expect(replyCheckpoints({ ...receipt, platform: 'douyin' })).toBe('');
  expect(replyCheckpoints({ ...receipt, target: { ...target, root: '0', parent: '0' } })).toBe('');
});

it('keeps a guest miss without a platform verdict distinct from a self-only reply', () => {
  const reply: SendRecord = { ...outgoing, visibilityLateResult: 'absent',
    visibility: { status: 'unconfirmed', checkedAt: new Date().toISOString(), guestCheck: 'absent', detail: '查完未见' } };
  const groups = buildInteractions([], [reply], []);
  expect(groups[0].threads[0].entries[0].status).toBe('访客未见 · 原因未明');
  expect(filterInteractions(groups, 'verify', '')).toHaveLength(1);
  expect(filterInteractions(groups, 'private', '')).toHaveLength(0);
});

it('groups incoming and outgoing by video and root while preserving exact comment links', () => {
  const a = buildInteractions([incoming], [outgoing], []);
  expect(a).toHaveLength(1);
  expect(a[0].threads).toHaveLength(1);
  expect(a[0].threads[0].entries).toHaveLength(2);
  expect(commentLink(target, outgoing.receiptId)).toContain(
    'comment_secondary_id=1234567890123456791',
  );
  expect(commentLink(target, outgoing.receiptId)).toContain('#reply1234567890123456791');
});
it('keeps an earlier skip as context once a reply has a receipt for exactly this comment', () => {
  const skipped = { ...incoming, status: 'handled' as const, handling: { kind: 'skip' as const, reason: '先跳过' } };
  const entries = buildInteractions([skipped], [outgoing])[0].threads[0].entries;
  expect(entries[0].status).toBe('后续已回复');
  expect(entries[0].inbox?.handling?.reason).toBe('先跳过');
  expect(buildInteractions([skipped], [{ ...outgoing, accountId: '43' }])[0].threads[0].entries[0].status).toBe('已跳过');
  expect(buildInteractions([skipped], [{ ...outgoing, status: 'rejected' }])[0].threads[0].entries[0].status).toBe('已跳过');
});
it('orders filtered works by the matching event and retains the original thread', () => {
  const groups = buildInteractions([{ ...incoming, occurredAt: 200 }], [outgoing, {
    ...outgoing, id: 'moreRecent', target: { ...target, oid: '100' }, createdAt: new Date(150000).toISOString(),
  }]);
  const visible = filterInteractions(groups, 'public', '');
  expect(visible.map(g => g.latestAt)).toEqual([150000, 101000]);
  expect(visible[1].threads[0].entries).toHaveLength(2);
  expect(groups[0].latestAt).toBe(200000);
  expect(filterInteractions(groups, 'public', '安排')[0].latestAt).toBe(101000);
});
it('shows proactive comments without notifications, with video title and truthful public status', () => {
  const a = buildInteractions(
    [],
    [
      {
        ...outgoing,
        inboxId: undefined,
        target: { ...target, root: '0', parent: '0' },
        visibility: { status: 'self-only', checkedAt: '', detail: 'state17' },
      },
    ],
    [
      {
        aid: '99',
        id: 'BV1',
        title: '开发日志',
        url: 'https://www.bilibili.com/video/av99/',
        updatedAt: '',
      },
    ],
  );
  expect(a[0].video.title).toBe('开发日志');
  const e = a[0].threads[0].entries[0];
  expect(e.kind).toBe('主动评论');
  expect(e.status).toBe('仅自己可见');
  expect(e.pending).toBe(false);
  expect(filterInteractions(a, 'pending', '')).toEqual([]);
  expect(filterInteractions(a, 'sent', '开发日志')).toHaveLength(1);
});
it('keeps unknown sends separate from incoming pending and refuses unsafe source URLs', () => {
  const a = buildInteractions([], [{ ...outgoing, status: 'unknown', receiptId: undefined }], []);
  expect(a[0].threads[0].entries[0].pending).toBe(false);
  expect(commentLink({ ...target, oid: 'not-an-id' })).toBeUndefined();
});

it('keeps dynamic replies linked to their original dynamic and exact child comment', () => {
  const t = { oid: '88', type: 11, root: '900', parent: '901' };
  const url = 'https://t.bilibili.com/1234567890123456789';
  const a = buildInteractions([], [{ ...outgoing, target: t, resourceUrl: url, receiptId: '902' }]);
  expect(a[0].video.title).toContain('动态');
  expect(a[0].video.url).toBe(url);
  expect(a[0].threads[0].entries[0].url).toContain('comment_root_id=900');
  expect(a[0].threads[0].entries[0].url).toContain('comment_secondary_id=902');
  expect(commentLink(t, '902', 'https://evil.test/123')).toBeUndefined();
});
