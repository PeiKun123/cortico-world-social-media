import { tiebaFloorUrl } from './public-post-policy.ts';
import { ROAMING_PLATFORMS } from './config.ts';
import { isReplyReceipt } from './platform.ts';
import type {
  CommentTarget,
  InboxItem,
  SendRecord,
  PublicVideo,
  PublicComment,
} from './platform.ts';
export type InteractionFilter =
  'all' | 'pending' | 'sent' | 'roam' | 'public' | 'verify' | 'failed' | 'unknown' | 'private';

export function deliveryGroup(r: SendRecord): InteractionFilter | undefined {
  if (r.status === 'unknown') return 'unknown';
  if (r.status === 'rejected') return 'failed';
  if (r.status !== 'sent') return undefined;
  return r.visibility?.status === 'public'
    ? 'public'
    : r.visibility?.status === 'self-only'
      ? 'private'
      : 'verify';
}
// Show the elapsed time of an actual check. A late poll cannot supply a missing
// earlier result, and a later manual check must not rewrite the original samples.
export function replyCheckpoints(r: SendRecord, now = Date.now()) {
  if (r.platform !== 'bilibili' || r.target.type !== 1 || r.target.root === '0' ||
      !r.acknowledgedAt || !r.receiptId || r.status !== 'sent') return '';
  const ack = Date.parse(r.acknowledgedAt);
  if (!Number.isFinite(ack)) return '';
  const label = { visible: '访客可见', absent: '访客未见', inconclusive: '未核实' };
  const sample = (minutes: number, at?: string, result?: SendRecord['visibilityLateResult']) => {
    const elapsed = at ? Math.floor((Date.parse(at) - ack) / 60000) : NaN;
    const actual = elapsed >= 0 ? elapsed : minutes;
    const missed = minutes === 5 && (now - ack >= 30 * 60000 || !!r.visibilityLateCheckAt);
    const pending = !at && !missed && now - ack < 86400000;
    return actual + ' 分钟后 · ' + (result ? label[result] : pending ? '待复查' : '未核实');
  };
  return [
    ...(r.visibilityImmediateResult ? ['首查 · ' + label[r.visibilityImmediateResult]] : []),
    sample(5, r.visibilityFollowupAt, r.visibilityFollowupResult),
    sample(30, r.visibilityLateCheckAt, r.visibilityLateResult),
  ].join('　');
}
export function matchesEntry(e: InteractionEntry, filter: InteractionFilter) {
  if (filter === 'all') return true;
  if (filter === 'pending') return e.pending;
  if (filter === 'roam') return Boolean(e.record?.roamId);
  if (filter === 'sent') return e.record?.status === 'sent';
  return !!e.record && deliveryGroup(e.record) === filter;
}
export interface InteractionEntry {
  id: string;
  at: number;
  direction: 'incoming' | 'outgoing';
  kind: string;
  status: string;
  pending: boolean;
  text: string;
  author: string;
  target: CommentTarget;
  url?: string;
  quote?: PublicComment;
  inbox?: InboxItem;
  record?: SendRecord;
}
export interface InteractionGroup {
  platform: string;
  key: string;
  video: { aid: string; title: string; url?: string; author?: string };
  latestAt: number;
  threads: Array<{ key: string; root: string; entries: InteractionEntry[] }>;
}
export function safeBiliLink(raw: string | undefined) {
  try {
    const u = new URL(raw || '');
    return u.protocol === 'https:' &&
      (['www.bilibili.com', 'bilibili.com', 'm.bilibili.com', 't.bilibili.com'].includes(
        u.hostname,
      ) ||
        (['https://www.douyin.com', 'https://tieba.baidu.com', 'https://www.xiaohongshu.com'].includes(u.origin) &&
          !u.username &&
          !u.password))
      ? u.href
      : undefined;
  } catch {
    return undefined;
  }
}
function videoLink(t: CommentTarget) {
  if (t.type === 4 && /^[1-9][0-9]{0,21}$/.test(t.oid)) return 'https://tieba.baidu.com/p/' + t.oid;
  if (t.type === 5 && /^[a-f0-9]{24}$/i.test(t.oid)) return 'https://www.xiaohongshu.com/explore/' + t.oid;
  if (t.type === 2 && /^\d+$/.test(t.oid)) return 'https://www.douyin.com/video/' + t.oid;
  return t.type === 1 && /^\d+$/.test(t.oid)
    ? 'https://www.bilibili.com/video/av' + t.oid + '/'
    : undefined;
}
function dynamicPage(raw?: string) {
  try {
    const u = new URL(raw ?? '');
    if (u.username || u.password) return;
    const ok =
      (u.origin === 'https://t.bilibili.com' && /^\/\d+\/?$/.test(u.pathname)) ||
      (u.origin === 'https://www.bilibili.com' && /^\/opus\/\d+\/?$/.test(u.pathname));
    if (!ok) return;
    u.search = '';
    u.hash = '';
    return u.href;
  } catch {
    return;
  }
}
export function commentLink(t: CommentTarget, receiptId?: string, resourceUrl?: string) {
  const base = videoLink(t) || ([11, 17].includes(t.type) ? dynamicPage(resourceUrl) : undefined);
  if (!base) return;
  if (t.type === 4) return tiebaFloorUrl(t.oid, t.root)?.href ?? base;
  if ([2, 5].includes(t.type)) return base; // No unverified deep-link parameters for Douyin comments.
  const id = receiptId ?? t.parent;
  if (!/^\d+$/.test(id) || id === '0') return;
  const root = t.root && t.root !== '0' ? t.root : id;
  if (!/^\d+$/.test(root)) return;
  const u = new URL(base);
  u.searchParams.set('comment_root_id', root);
  u.searchParams.set('comment_secondary_id', id);
  u.hash = 'reply' + id;
  return u.href;
}
export function buildInteractions(
  inbox: InboxItem[],
  outbox: SendRecord[],
  videos: PublicVideo[] = [],
  comments: PublicComment[] = [],
): InteractionGroup[] {
  const groups = new Map<string, InteractionGroup>();
  const byVideo = new Map(videos.map((v) => [v.aid, v]));
  const keyOf = (t: InteractionEntry['target']) => JSON.stringify([t.type, t.oid, t.parent]);
  const byComment = new Map([...comments].reverse().map((c) => [keyOf(c.target), c]));
  const threads = new Map<string, Map<string, InteractionGroup['threads'][number]>>();
  const supported: ReadonlySet<string> = new Set(ROAMING_PLATFORMS);
  const add = (platform: string, e: InteractionEntry, sourceUrl?: string) => {
    platform ??= 'bilibili';
    if (!supported.has(platform)) return;
    const key = [platform, e.target.type, e.target.oid].join(':'),
      v = [11, 17].includes(e.target.type)
        ? undefined
        : byVideo.get(e.target.oid) || e.record?.preparation?.video;
    let group = groups.get(key);
    if (!group) {
      group = {
        platform,
        key,
        video: {
          aid: e.target.oid,
          title:
            v?.title ||
            (e.target.type === 1
              ? '视频 av' + e.target.oid
              : [11, 17].includes(e.target.type)
                ? 'B站动态 ' + e.target.oid
                : '平台评论 ' + e.target.oid),
          url:
            safeBiliLink(v?.url) ||
            videoLink(e.target) ||
            dynamicPage(e.record?.resourceUrl ?? sourceUrl) ||
            safeBiliLink(sourceUrl),
          author: v?.author,
        },
        latestAt: e.at,
        threads: [],
      };
      groups.set(key, group);
    }
    group.latestAt = Math.max(group.latestAt, e.at);
    const root =
      e.target.root && e.target.root !== '0' ? e.target.root : e.record?.receiptId || e.id;
    let index = threads.get(key);
    if (!index) threads.set(key, index = new Map());
    let thread = index.get(root);
    if (!thread) {
      thread = { key: key + ':' + root, root, entries: [] };
      group.threads.push(thread);
      index.set(root, thread);
    }
    thread.entries.push(e);
  };
  const replies = new Map(outbox.filter(r => r.inboxId && r.status === 'sent' && r.receiptId)
    .map(r => [r.inboxId, r]));
  for (const i of inbox) {
    const reply = replies.get(i.id);
    const answeredAfterSkip = i.handling && reply && isReplyReceipt(i, reply);
    add(
      i.platform,
      {
        id: 'in:' + i.id,
        at: i.occurredAt * 1000,
        direction: 'incoming',
        kind: i.ownerAutoReply
          ? '主人评论区自动回应'
          : i.notificationType === 'focus-video'
            ? '关注作品'
            : i.notificationType === 'focus-comment'
              ? '关注评论区'
              : i.notificationType === 'mention'
                ? '被@'
                : i.notificationType === 'reply'
                  ? '收到回复'
                  : '收到评论',
        status: answeredAfterSkip ? '后续已回复' : i.handling ? '已跳过' : i.status === 'pending' ? '待回应' : '已处理',
        pending: i.status === 'pending',
        text: i.text,
        author: i.author,
        target: i.target,
        url: commentLink(i.target, undefined, i.url) || safeBiliLink(i.url),
        inbox: i,
      },
      i.url,
    );
  }
  for (const r of outbox) {
    const visibility = { public: '访客可见', 'self-only': '仅自己可见', unconfirmed: '公开待核验' };
    const status =
      r.status === 'sent'
        ? r.visibility
          ? (r.visibility.status === 'unconfirmed' && r.receiptId
            ? r.platform === 'bilibili' && r.visibility.guestCheck === 'absent' && r.visibilityLateResult === 'absent'
              ? '访客未见 · 原因未明' : '已有回执 · 公开待核验'
            : visibility[r.visibility.status])
          : (r.receiptId ? '已有回执 · 公开待核验' : '公开待核验')
        : { sending: '发送中', unknown: '发送待核对', rejected: '未发出' }[r.status];
    const quote =
      r.preparation?.parent ??
      byComment.get(keyOf(r.target));
    add(r.platform, {
      id: 'out:' + r.id,
      at: Date.parse(r.createdAt) || 0,
      direction: 'outgoing',
      kind: r.target.parent === '0' ? '主动评论' : r.inboxId ? '通知回复' : '主动接楼',
      status,
      pending: false,
      text: r.mention ? '@' + r.mention.name + ' ' + r.text : r.text,
      author: '我',
      target: r.target,
      url: commentLink(r.target, r.receiptId, r.resourceUrl),
      quote,
      record: r,
    });
  }
  for (const group of groups.values()) {
    for (const t of group.threads) t.entries.sort((a, b) => a.at - b.at);
    group.threads.sort((a, b) => (b.entries.at(-1)?.at ?? 0) - (a.entries.at(-1)?.at ?? 0));
  }
  return [...groups.values()].sort((a, b) => b.latestAt - a.latestAt);
}
export function filterInteractions(
  groups: InteractionGroup[],
  filter: InteractionFilter,
  query: string,
) {
  const q = query.trim().toLocaleLowerCase();
  if (!q && filter === 'all') return [...groups];
  const results: InteractionGroup[] = [];
  for (const group of groups) {
    const byWork = !q || [group.video.title, group.video.aid, group.video.author]
      .some(value => value?.toLocaleLowerCase().includes(q));
    // Keep the conversation for context, but don't use unrelated events for its date.
    const hits = [];
    for (const thread of group.threads) {
      let latest = -1, found = byWork;
      for (const entry of thread.entries) {
        if (matchesEntry(entry, filter)) latest = Math.max(latest, entry.at);
        if (!found) found = [entry.text, entry.author, entry.quote?.text, entry.quote?.author]
          .some(value => value?.toLocaleLowerCase().includes(q));
      }
      if (found && latest >= 0) hits.push({ thread, latest });
    }
    if (!hits.length) continue;
    hits.sort((a, b) => b.latest - a.latest);
    results.push({ ...group, latestAt: hits[0].latest, threads: hits.map(hit => hit.thread) });
  }
  return results.sort((a, b) => b.latestAt - a.latestAt);
}
