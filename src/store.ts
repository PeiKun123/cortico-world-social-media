import { retryBusy } from 'cortico/core/fs-busy.ts';
import { ROAMING_PLATFORMS } from './config.ts';
import type { DynamicPost } from './dynamic-publishing.ts';
import type { DynamicOffer } from './dynamic-autonomy.ts';
import { SendArchive } from './archive.ts';
import { isReplyReceipt } from './platform.ts';
import type { PublicDynamic } from './platforms/bilibili-dynamics.ts';
import type { DouyinVerificationCheckpoint } from './platforms/douyin.ts';
import { RESOURCE_DEFAULTS, type ResourceConfig } from './resources.ts';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { RoamSession } from './roaming.ts';
import type {
  BiliDraft,
  InboxItem,
  CommentTarget,
  SendRecord,
  PublicVideo,
  PublicComment,
  ConversationBrief,
  Video,
} from './platform.ts';

import type { FocusBinding, FocusWork, FocusCheck, Contact } from './focus.ts';
type VideoInput = Pick<Video, 'aid' | 'id' | 'title' | 'url'> & Partial<Video>;
type BiliNoticeKind = 'self_only' | 'unverified' | 'failed' | 'verification' | 'recovered';
type BiliNoticeResult = 'sent' | 'failed' | 'unknown';
// Only export a bounded reason. A platform error may contain arbitrary page text.
function biliFailureReason(r: SendRecord) {
  if (typeof r.rejectionCode === 'number') return 'refused';
  const detail = r.detail ?? '';
  if (/^浏览器启动与网页登录核验|^目标作品页面加载/.test(detail)) return 'page';
  if (/^评论区|^作品页未出现评论区/.test(detail)) return 'comments';
  if (/^网页尚未展示目标评论|^网页回复框与目标楼层/.test(detail)) return 'floor';
  if (/^未找到Chrome或Edge/.test(detail)) return 'browser';
  return 'failed';
}
// An account check can succeed just after -351 and the next poll report -101.
// Match login loss and defer a standalone refusal for the same interval.
const BILI_LOGIN_NOTICE_WINDOW_MS = 2 * 60000;
interface BiliNoticeCheckpoint {
  id: string;
  accountId: string;
  kind: BiliNoticeKind;
  source: string;
  at: number;
  attempt: number;
  status: BiliNoticeResult | 'claimed';
}
interface State {
  biliDrafts?: Array<BiliDraft & { accountId: string }>;
  biliNotices?: BiliNoticeCheckpoint[];
  douyinVerification?: DouyinVerificationCheckpoint;
  douyinOwnerReceipts?: Array<{ key: string; at: number; receipt?: string }>;
  dynamicOffers?: Record<string, DynamicOffer>;
  dynamicPosts?: DynamicPost[];
  dynamics?: PublicDynamic[];
  dynamicReads?: Record<string, number>;
  focusBindings: FocusBinding[];
  focusWorks: FocusWork[];
  focusChecks: Record<string, FocusCheck>;
  contacts: Contact[];
  version: 1 | 2;
  roaming: RoamSession[];
  roamCounts?: Record<string, number>;
  videos: PublicVideo[];
  comments: PublicComment[];
  briefs: ConversationBrief[];
  inbox: InboxItem[];
  outbox: SendRecord[];
  feeds: Record<
    string,
    { sinceAt: number; scanMaxAt?: number; cursor?: { id: string; time: number } }
  >;
}
/** One store per deployment. Writes replace a complete, bounded snapshot atomically. */
const activePlatforms: ReadonlySet<string> = new Set(ROAMING_PLATFORMS);

export class SocialStore {
  private state: State;
  private recordsVersion = randomUUID();
  private file: string;
  private archive: SendArchive;
  constructor(
    dir: string,
    private resourceSettings: () => Partial<ResourceConfig> = () => ({}),
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = join(dir, 'state.json');
    this.archive = new SendArchive(join(dir, 'history.sqlite'));

    this.state = {
      version: 1,
      focusBindings: [],
      focusWorks: [],
      focusChecks: {},
      contacts: [],
      inbox: [],
      outbox: [],
      feeds: {},
      roaming: [],
      videos: [],
      comments: [],
      briefs: [],
    };
    if (existsSync(this.file)) {
      try {
        const s = JSON.parse(readFileSync(this.file, 'utf8'));
        if (
          (s.version !== 1 && s.version !== 2) ||
          !Array.isArray(s.inbox) ||
          !Array.isArray(s.outbox) ||
          !s.feeds ||
          typeof s.feeds !== 'object'
        )
          throw new Error();
        if (
          s.focusChecks !== undefined &&
          (!s.focusChecks || typeof s.focusChecks !== 'object' || Array.isArray(s.focusChecks))
        )
          throw new Error();
        if (s.roaming !== undefined && !Array.isArray(s.roaming)) throw new Error();
        if (
          s.dynamicOffers !== undefined &&
          (!s.dynamicOffers ||
            typeof s.dynamicOffers !== 'object' ||
            Array.isArray(s.dynamicOffers))
        )
          throw new Error();
        if (s.dynamicPosts !== undefined && !Array.isArray(s.dynamicPosts)) throw new Error();
        if (s.dynamics !== undefined && !Array.isArray(s.dynamics)) throw new Error();
        if (
          s.dynamicReads !== undefined &&
          (!s.dynamicReads || typeof s.dynamicReads !== 'object' || Array.isArray(s.dynamicReads))
        )
          throw new Error();
        for (const key of [
          'biliDrafts',
          'biliNotices',
          'videos',
          'comments',
          'briefs',
          'focusBindings',
          'focusWorks',
          'contacts',
        ])
          if (s[key] !== undefined && !Array.isArray(s[key])) throw new Error();
        this.state = {
          ...s,
          focusBindings: s.focusBindings ?? [],
          focusWorks: s.focusWorks ?? [],
          focusChecks: s.focusChecks ?? {},
          contacts: s.contacts ?? [],
          roaming: s.roaming ?? [],
          videos: s.videos ?? [],
          comments: s.comments ?? [],
          briefs: s.briefs ?? [],
        };
      } catch {
        throw new Error('社交记录无法读取，已保留原文件，请先核实 state.json。');
      }
      for (const i of this.state.inbox) this.rememberContact(i);
      let changed = false;
      for (const r of this.state.outbox)
        if (r.status === 'sending') {
          r.status = 'unknown';
          r.detail = '发送期间进程中断，请核对评论区；未自动重发。';
          changed = true;
        }
      for (const r of this.state.dynamicPosts ?? [])
        if (r.status === 'sending') {
          r.status = 'unknown';
          r.detail = '发布期间进程中断，结果待核实，不自动重发。';
          changed = true;
        }
      if (changed) this.save();
    }
  }
  douyinVerification() {
    return structuredClone(this.state.douyinVerification);
  }
  saveDouyinVerification(value?: DouyinVerificationCheckpoint) {
    this.state.douyinVerification = structuredClone(value);
    this.save();
  }
  dynamicOffer(accountId: string) {
    return structuredClone(this.state.dynamicOffers?.[accountId]);
  }
  saveDynamicOffer(offer: DynamicOffer) {
    const rows = this.state.dynamicOffers ?? {};
    delete rows[offer.accountId];
    rows[offer.accountId] = structuredClone(offer);
    this.state.dynamicOffers = Object.fromEntries(Object.entries(rows).slice(-20));
    this.save();
  }
  dynamicPosts(accountId: string) {
    return structuredClone(
      (this.state.dynamicPosts ?? []).filter((r) => r.accountId === accountId),
    );
  }
  saveDynamicPost(record: DynamicPost) {
    const rows = this.state.dynamicPosts ?? [];
    const index = rows.findIndex((r) => r.id === record.id);
    if (index >= 0) rows[index] = structuredClone(record);
    else {
      // Expired never-submitted drafts have no recovery or duplicate-send value.
      const keep = rows.filter(
        (r) => r.status !== 'prepared' || Date.now() - Date.parse(r.createdAt) < 3600000,
      );
      if (keep.length >= 2000) throw Error('动态记录达到2000条保护上限，暂停新发布；原记录保留。');
      this.state.dynamicPosts = [...keep, structuredClone(record)];
    }
    this.save();
  }
  dynamics(accountId: string) {
    return structuredClone((this.state.dynamics ?? []).filter((x) => x.accountId === accountId));
  }
  rememberDynamics(accountId: string, items: PublicDynamic[]) {
    const merged = new Map((this.state.dynamics ?? []).map((x) => [x.accountId + ':' + x.id, x]));
    for (const item of items) {
      const key = accountId + ':' + item.id;
      merged.delete(key);
      merged.set(key, { ...structuredClone(item), accountId });
    }
    this.state.dynamics = [...merged.values()].slice(-100);
    this.save();
  }
  dynamicReadCount(accountId: string, day: string) {
    return this.state.dynamicReads?.[day + '|' + accountId] ?? 0;
  }
  reserveDynamicRead(accountId: string, day: string, max: number) {
    const count = this.dynamicReadCount(accountId, day);
    if (count >= max) throw Error('今天B站动态读取已达本地上限，已读记录仍可查看。');
    const counts = (this.state.dynamicReads ??= {});
    counts[day + '|' + accountId] = count + 1;
    const days = [...new Set(Object.keys(counts).map((k) => k.split('|')[0]))].sort().slice(-14);
    for (const key of Object.keys(counts))
      if (!days.includes(key.split('|')[0])) delete counts[key];
    this.save();
  }
  contacts() {
    return structuredClone(this.state.contacts);
  }
  focusBinding(accountId: string, input: string, platform = 'bilibili') {
    return structuredClone(
      this.state.focusBindings.find(
        (b) =>
          (b.platform ?? 'bilibili') === platform && b.accountId === accountId && b.input === input,
      ),
    );
  }
  saveFocusBinding(binding: FocusBinding) {
    this.state.focusBindings = [
      ...this.state.focusBindings.filter(
        (b) =>
          (b.platform ?? 'bilibili') !== (binding.platform ?? 'bilibili') ||
          b.accountId !== binding.accountId,
      ),
      structuredClone(binding),
    ].slice(-20);
    this.save();
    return binding;
  }
  focusWorks() {
    return structuredClone(this.state.focusWorks);
  }
  // Only two scalar fields leave the store. A refresh must not clone every draft,
  // quoted comment and receipt once per work.
  workParticipation(platform: string, accountId: string, oid: string) {
    let comments = 0, visible = false, limited = false, uncertain = false;
    for (const r of this.state.outbox) {
      if (r.platform !== platform || r.accountId !== accountId || r.target.oid !== oid) continue;
      if (r.status === 'sent') {
        comments++;
        visible ||= r.visibility?.status === 'public';
        limited ||= r.visibility?.status === 'self-only';
      } else if (r.status === 'unknown' || r.status === 'sending') uncertain = true;
    }
    const participation = visible ? 'public' : limited ? 'limited' : comments ? 'accepted'
      : uncertain ? 'unknown' : this.archive.has(platform, accountId, oid) ? 'accepted' : 'unseen';
    return { comments, participation };
  }
  saveFocusWorks(works: FocusWork[]) {
    if (!works.length) return;
    const { focusWorks, videos } = this.state;
    const keys = new Set(
      works.map(
        (w) => (w.platform ?? 'bilibili') + ':' + w.accountId + ':' + w.ownerId + ':' + w.video.aid,
      ),
    );
    this.state.focusWorks = [
      ...this.state.focusWorks.filter(
        (w) =>
          !keys.has(
            (w.platform ?? 'bilibili') + ':' + w.accountId + ':' + w.ownerId + ':' + w.video.aid,
          ),
      ),
      ...structuredClone(works),
    ].slice(-100);
    // One creator-list fetch is a single update, including its timeline cards.
    try {
      for (const work of works) this.cacheVideo(work.video);
      this.save(true);
    } catch (error) {
      this.state.focusWorks = focusWorks;
      this.state.videos = videos;
      throw error;
    }
  }
  focusCheck(key: string) {
    return structuredClone(this.state.focusChecks[key]);
  }
  saveFocusCheck(key: string, value: FocusCheck) {
    const previous = this.state.focusChecks;
    this.state.focusChecks = { ...previous, [key]: structuredClone(value) };
    try {
      this.save();
    } catch (error) {
      this.state.focusChecks = previous;
      throw error;
    }
  }
  private rememberContact(item: InboxItem) {
    if (
      item.platform !== 'bilibili' ||
      item.focusOwnerId ||
      !/^[1-9]\d*$/.test(item.authorId) ||
      !Number.isFinite(item.occurredAt)
    )
      return;
    let c = this.state.contacts.find(
      (c) => c.accountId === item.accountId && c.userId === item.authorId,
    );
    if (!c) {
      c = { accountId: item.accountId, userId: item.authorId, firstAt: item.occurredAt, names: [] };
      this.state.contacts.push(c);
    }
    c.firstAt = Math.min(c.firstAt, item.occurredAt);
    if (!c.names.includes(item.author)) c.names = [...c.names, item.author].slice(-5);
    this.state.contacts = this.state.contacts.slice(-3000);
  }
  videos() {
    return structuredClone(this.state.videos);
  }
  video(aid: string) {
    return structuredClone(this.state.videos.find((v) => v.aid === aid));
  }
  rememberVideo(video: VideoInput, observation?: string, unavailable = false) {
    const previous = this.state.videos;
    const value = this.cacheVideo(video, observation, unavailable);
    try { this.save(true); }
    catch (error) { this.state.videos = previous; throw error; }
    return structuredClone(value);
  }
  private cacheVideo(video: VideoInput, observation?: string, unavailable = false) {
    const old = this.state.videos.find((v) => v.aid === video.aid);
    const value: PublicVideo = {
      ...old,
      aid: video.aid,
      ownerId: video.ownerId ?? old?.ownerId,
      publishedAt: video.publishedAt ?? old?.publishedAt,
      id: video.id,
      title: video.title.slice(0, 200),
      url: video.url,
      author: video.author,
      description: video.description?.slice(0, 1200),
      observation: observation ?? old?.observation,
      updatedAt: new Date().toISOString(),
      unavailable,
    };
    this.state.videos = [...this.state.videos.filter((v) => v.aid !== video.aid), value].slice(
      -200,
    );
    return value;
  }
  publicComments() {
    return structuredClone(this.state.comments);
  }
  comment(target: PublicComment['target']) {
    return structuredClone(
      this.state.comments.find(
        (c) =>
          c.target.type === target.type &&
          c.target.oid === target.oid &&
          c.target.root === target.root &&
          c.target.parent === target.parent,
      ),
    );
  }
  rememberComment(comment: PublicComment) {
    const key = (c: PublicComment) => [c.target.type, c.target.oid, c.target.parent].join(':');
    this.state.comments = [
      ...this.state.comments.filter((c) => key(c) !== key(comment)),
      {
        id: comment.id,
        authorId: comment.authorId,
        author: String(comment.author || '').slice(0, 80),
        text: String(comment.text || '').slice(0, 1500),
        ...(comment.imageCount ? { imageCount: Math.min(12, comment.imageCount) } : {}),
        target: structuredClone(comment.target),
      },
    ].slice(-1000);
    this.save(true);
  }
  rememberComments(...pages: unknown[]) {
    const collected: PublicComment[] = [];
    const collect = (c: PublicComment) => {
      if (c && typeof c.text === 'string' && c.target?.parent)
        collected.push({
          id: String(c.id),
          authorId: c.authorId,
          author: String(c.author || '').slice(0, 80),
          text: c.text.slice(0, 1500),
          ...(c.imageCount ? { imageCount: Math.min(12, c.imageCount) } : {}),
          target: structuredClone(c.target),
        });
    };
    const visit = (c: PublicComment & { replies?: PublicComment[] }) => {
      collect(c);
      for (const child of c?.replies ?? []) collect(child);
    };
    for (const input of pages) {
      if (!input || typeof input !== 'object') continue;
      const p = input as { root?: PublicComment; items?: PublicComment[] };
      if (p.root) visit(p.root);
      for (const c of p.items ?? []) visit(c);
    }
    if (!collected.length) return;
    const key = (c: PublicComment) => [c.target.type, c.target.oid, c.target.parent].join(':');
    const merged = new Map(this.state.comments.map((c) => [key(c), c]));
    for (const c of collected) {
      merged.delete(key(c));
      merged.set(key(c), c);
    }
    const previous = this.state.comments;
    this.state.comments = [...merged.values()].slice(-1000);
    try { this.save(true); }
    catch (error) { this.state.comments = previous; throw error; }
  }
  briefs() {
    return structuredClone(this.state.briefs);
  }
  brief(id: string) {
    return structuredClone(this.state.briefs.find((b) => b.id === id));
  }
  saveBrief(brief: ConversationBrief) {
    this.state.briefs = [
      ...this.state.briefs.filter((b) => b.id !== brief.id),
      structuredClone(brief),
    ].slice(-50);
    this.save();
    return structuredClone(brief);
  }
  roams() {
    return structuredClone(this.state.roaming);
  }
  roamCount(day: string, platform: string) {
    return this.state.roamCounts?.[day + '|' + platform];
  }
  saveRoam(session: RoamSession, usage?: { day: string; platform: string; count: number }) {
    if (usage) {
      const counts = (this.state.roamCounts ??= {});
      counts[usage.day + '|' + usage.platform] = usage.count;
      const days = [...new Set(Object.keys(counts).map((k) => k.split('|')[0]))].sort().slice(-14);
      for (const key of Object.keys(counts))
        if (!days.includes(key.split('|')[0])) delete counts[key];
    }
    const index = this.state.roaming.findIndex((r) => r.id === session.id);
    if (index < 0) this.state.roaming.push(structuredClone(session));
    else this.state.roaming[index] = structuredClone(session);
    this.state.roaming = this.state.roaming.slice(-100);
    this.save();
  }
  // A direct reply may have used a work and floor instead of the focus inbox id.
  // Derive the status from a confirmed receipt without rewriting old inbox records.
  private inboxEntry(i: InboxItem): InboxItem {
    if (i.status !== 'pending' || i.platform !== 'bilibili') return i;
    // A persisted receipt can precede the inbox update (e.g. after a restart).
    if (this.state.outbox.some(r => r.inboxId === i.id && isReplyReceipt(i, r)))
      return { ...i, status: 'handled' };
    if (this.hasBiliDraft(i.accountId, i.target))
      return { ...i, status: 'handled', handling: { kind: 'skip', reason: '此楼已有本地草稿，未提交，不自动补发。' } };
    if (i.notificationType !== 'focus-comment' ||
        !i.authorId || !i.focusOwnerId || !i.target.parent || i.target.parent === '0') return i;
    const answered = this.state.outbox.some(r => r.status === 'sent' && r.receiptId &&
      r.platform === i.platform && r.accountId === i.accountId && r.focusOwnerId === i.focusOwnerId &&
      r.recipientId === i.authorId && r.target.type === i.target.type && r.target.oid === i.target.oid &&
      r.target.root === i.target.root && r.target.parent === i.target.parent);
    return answered ? { ...i, status: 'handled' } : i;
  }
  inbox() {
    return structuredClone(this.state.inbox.map(i => this.inboxEntry(i)));
  }
  pendingInbox() {
    const pending: InboxItem[] = [];
    for (const item of this.state.inbox) {
      if (item.status !== 'pending') continue;
      const entry = this.inboxEntry(item);
      if (entry.status === 'pending') pending.push(entry);
    }
    return structuredClone(pending);
  }
  mentionAttempts(accountId: string) {
    if (!accountId) return [];
    return [
      ...this.state.outbox.flatMap(r => r.platform === 'bilibili' && r.accountId === accountId && r.mention
        ? [{ at: r.createdAt, kind: 'comment' as const, status: r.status, name: r.mention.name, text: r.text, url: r.resourceUrl }]
        : []),
      ...(this.state.dynamicPosts ?? []).flatMap(r => r.accountId === accountId && r.mention && r.attemptedAt
        ? [{ at: r.attemptedAt, kind: 'dynamic' as const, status: r.status, name: r.mention.name, text: r.text, url: r.url }]
        : []),
    ];
  }
  recentSentTexts(platform: string, accountId: string) {
    // Records are appended in order. Avoid cloning the entire outbox for each notification.
    const texts: string[] = [];
    for (let i = this.state.outbox.length - 1; i >= 0 && texts.length < 10; i--) {
      const r = this.state.outbox[i];
      if (r.platform === platform && r.accountId === accountId && r.status === 'sent') texts.push(r.text);
    }
    return texts.reverse();
  }
  biliDrafts(accountId: string): BiliDraft[] {
    return structuredClone((this.state.biliDrafts ?? []).filter(d => d.accountId === accountId)
      .slice(-20).reverse().map(({accountId: _, ...draft}) => draft));
  }
  hasBiliDraft(accountId: string, t: CommentTarget) {
    return this.state.biliDrafts?.some(d => d.accountId === accountId &&
      d.target.type === t.type && d.target.oid === t.oid && d.target.root === t.root && d.target.parent === t.parent);
  }
  clearBiliLoginAlert() {
    const login = this.state.biliNotices?.find(n => n.accountId === 'login');
    if (!login) return;
    // Keep the combined alert attached to its send after login. Don't notify again as a failed send.
    const covered = this.state.outbox.find(r => r.platform === 'bilibili' &&
      r.status === 'rejected' && r.id === login.source);
    this.state.biliNotices = this.state.biliNotices!.filter(n => n !== login &&
      !(covered && n.accountId === covered.accountId && n.kind === (covered.needsVerification ? 'verification' : 'failed')));
    if (covered) this.state.biliNotices.push({ ...login, accountId: covered.accountId,
      kind: covered.needsVerification ? 'verification' : 'failed' });
    this.save();
  }
  // Called only by the trusted local QQ host. Never forward comments, website text, or credentials.
  claimBiliNotice(accountId: string, verification = false, now = Date.now()) {
    const rows = this.state.biliNotices ?? [];
    let kind: BiliNoticeKind, source: string;
    let reason: ReturnType<typeof biliFailureReason> | undefined;
    if (verification) {
      kind = 'verification';
      const recent = this.state.outbox.slice().reverse().find(r => r.platform === 'bilibili');
      const elapsed = now - Date.parse(recent?.rejectedAt ?? '');
      source = recent?.status === 'rejected' && (recent.rejectionCode === -351 || recent.needsVerification)
        && elapsed >= 0 && elapsed < BILI_LOGIN_NOTICE_WINDOW_MS ? recent.id :
          rows.find(n => n.accountId === accountId && n.kind === kind)?.source ?? 'login';
    } else {
      let r: SendRecord | undefined;
      for (let i = this.state.outbox.length - 1; i >= 0; --i) {
        const candidate = this.state.outbox[i];
        if (candidate.platform !== 'bilibili' || candidate.accountId !== accountId) continue;
        if (candidate.status === 'sending') continue;
        // A new receipt may still be awaiting its first guest read. Don't let it mask a confirmed issue.
        if (candidate.status === 'sent' && (!candidate.visibility || candidate.visibility.status === 'unconfirmed') &&
            now - Date.parse(candidate.createdAt) < 10 * 60000) continue;
        r = candidate;
        break;
      }
      if (!r) return;
      const age = now - Date.parse(r.createdAt);
      if (!(age >= 0 && age < 86400000)) return;
      if (r.status === 'rejected' && r.rejectionCode === -351 && !r.needsVerification &&
          now - Date.parse(r.rejectedAt ?? r.createdAt) < BILI_LOGIN_NOTICE_WINDOW_MS) return;
      source = r.id;
      // Receipt visibility belongs in the dashboard. Never reserve a QQ
      // message for a visibility change, including a late recovery.
      if (r.status === 'rejected') {
        kind = r.needsVerification ? 'verification' : 'failed';
        if (kind === 'failed') reason = biliFailureReason(r);
      }
      else if (r.status === 'unknown' && !r.receiptId) kind = 'unverified';
      else return;
    }
    // An unknown receipt must not reset the suppression window for page failures.
    const last = rows.find(n => n.accountId === accountId && n.kind === kind);
    let attempt = 1;
    if (last && ((!verification && last.source === source) || now - last.at < 86400000)) {
      // A timeout or a crash after the reservation could have delivered the private message.
      if (last.status !== 'failed' || last.at + 5 * 60000 > now || last.attempt >= 2) return;
      attempt++;
    }
    const id = randomUUID();
    this.state.biliNotices = [...rows.filter(n => n !== last).slice(-19),
      { id, accountId, at: now, kind, source, attempt, status: 'claimed' }];
    try { this.save(); } catch (error) { this.state.biliNotices = rows; throw error; }
    return { id, kind, ...(reason ? { reason } : {}), ...(kind === 'verification' && source !== 'login' ? { refused: true } : {}) };
  }
  finishBiliNotice(id: string, status: BiliNoticeResult) {
    const row = this.state.biliNotices?.find(n => n.id === id && n.status === 'claimed');
    if (!row) return;
    row.status = status;
    try { this.save(); } catch (error) { row.status = 'claimed'; throw error; }
  }
  // Restrict the cooldown to explicit acknowledgements on this account.
  visibilityHealth(accountId: string, now = Date.now()) {
    let streak = 0;
    for (let i = this.state.outbox.length - 1; i >= 0; --i) {
      const r = this.state.outbox[i];
      if (r.platform !== 'bilibili' || r.accountId !== accountId || r.status !== 'sent') continue;
      const at = Date.parse(r.createdAt);
      if (r.visibility?.status !== 'self-only' || !Number.isFinite(at) || at < now - 86400000) break;
      streak++;
    }
    // Visibility belongs to a receipt. Older panels still read pauseUntil.
    return { streak, pauseUntil: 0 };
  }
  outbox() {
    return structuredClone(this.state.outbox);
  }
  unsettledSendCount() {
    let count = 0;
    for (const r of this.state.outbox) if (r.status === 'unknown' || r.status === 'sending') count++;
    return count;
  }
  get recordsRevision() {
    return this.recordsVersion;
  }
  interactionCounts() {
    let pending = 0, sent = 0, unknown = 0, unconfirmed = 0;
    for (const entry of this.state.inbox) if (activePlatforms.has(entry.platform ?? 'bilibili') && this.inboxEntry(entry).status === 'pending') pending++;
    for (const r of this.state.outbox) {
      if (!activePlatforms.has(r.platform ?? 'bilibili')) continue;
      if (r.status === 'sent') sent++;
      if (r.status === 'unknown') unknown++;
      if (
        r.status === 'unknown' || r.status === 'sending' ||
        (r.status === 'sent' && (!r.visibility || r.visibility.status === 'unconfirmed'))
      ) unconfirmed++;
    }
    return { pending, sent, unknown, unconfirmed };
  }
  timelineEvidence(platforms: ReadonlyArray<{ id: string; account?: { id: string } }>) {
    const inbox: InboxItem[] = [], outbox = new Map<string, SendRecord>();
    for (const { id, account } of platforms) {
      if (!account) continue;
      const received = this.state.inbox.find(i => i.platform === id && i.accountId === account.id);
      if (received) inbox.push(this.inboxEntry(received));
      let comment: SendRecord | undefined, reply: SendRecord | undefined, visible: SendRecord | undefined;
      for (let i = this.state.outbox.length - 1; i >= 0; i--) {
        const r = this.state.outbox[i];
        if (r.platform !== id || r.accountId !== account.id || r.status !== 'sent' || !r.receiptId)
          continue;
        if (r.target.root === '0') comment ??= r;
        else reply ??= r;
        if (r.visibility?.status === 'public') visible ??= r;
        if (comment && reply && visible) break;
      }
      for (const r of [comment, reply, visible]) if (r) outbox.set(r.id, r);
    }
    return {
      inbox: structuredClone(inbox),
      outbox: structuredClone([...outbox.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt))),
    };
  }
  timelineRecords(compact: boolean, lazy = false) {
    const targetKey = ({ type, oid, parent }: CommentTarget) => JSON.stringify([type, oid, parent]);
    const referenced = new Set<string>();
    const works = new Set<string>();
    const inbox = this.state.inbox.filter(entry => activePlatforms.has(entry.platform ?? 'bilibili')).map((row) => {
      const entry = this.inboxEntry(row);
      works.add(entry.target.oid);
      if (!compact) return entry;
      const { delivered, deliveredAt, ...shown } = entry;
      return shown;
    }).sort((a, b) => b.occurredAt - a.occurredAt);
    const outbox = this.state.outbox.filter(record => activePlatforms.has(record.platform ?? 'bilibili')).reverse().map((record) => {
      works.add(record.target.oid);
      if (!compact || !record.preparation?.parent) referenced.add(targetKey(record.target));
      if (!compact) return record;
      const { preparation, operationId, recipientId, ...shown } = record;
      if (!preparation) return shown;
      const { video, parent, judgment, ...note } = preparation;
      return {
        ...shown,
        ...(lazy ? { deferredPreparation: true } : {}),
        preparation: {
          ...(lazy ? { purpose: '', advice: [] } : note),
          parent: parent && { id: parent.id, target: parent.target, author: parent.author, text: parent.text },
          judgment: !lazy && judgment ? { reason: judgment.reason } : undefined,
          video: video && {
            id: video.id, aid: video.aid, title: video.title, url: video.url, author: video.author,
            updatedAt: video.updatedAt, observation: lazy ? undefined : video.observation,
          },
        },
      };
    });
    const videos = this.state.videos.filter(v => !compact || works.has(v.aid))
      .map(({ aid, id, title, url, author, updatedAt }) => ({ aid, id, title, url, author, updatedAt }));
    const comments = this.state.comments.filter(c => referenced.has(targetKey(c.target)));
    return structuredClone({ inbox, outbox, videos, comments });
  }
  getInbox(id: string) {
    const entry = this.state.inbox.find((x) => x.id === id);
    return entry && structuredClone(this.inboxEntry(entry));
  }
  getSend(id: string) {
    return structuredClone(this.state.outbox.find((x) => x.id === id) ?? this.archive.get(id));
  }
  operationSends(id: string) {
    return [
      ...new Map(
        [
          ...this.archive.operation(id),
          ...this.state.outbox.filter((r) => (r.operationId ?? r.id) === id),
        ].map((r) => [r.id, r]),
      ).values(),
    ];
  }
  hasSend(platform: string, account: string, oid: string, parent?: string, owner?: string) {
    return (
      this.state.outbox.some(
        (r) =>
          r.platform === platform &&
          r.accountId === account &&
          r.target.oid === oid &&
          r.status !== 'rejected' &&
          (parent === undefined || r.target.parent === parent) &&
          (owner === undefined || r.focusOwnerId === owner),
      ) || this.archive.has(platform, account, oid, parent, owner)
    );
  }
  hasReceipt(platform: string, account: string, id: string) {
    return (
      this.state.outbox.some(
        (r) => r.platform === platform && r.accountId === account && r.receiptId === id,
      ) || this.archive.receipt(platform, account, id)
    );
  }
  historyPage(limit = 30, offset = 0) {
    return this.archive.page(limit, offset);
  }
  historyStatus() {
    return {
      ...this.archive.status(),
      recent: this.state.outbox.filter(record => activePlatforms.has(record.platform ?? 'bilibili')).length,
      maxArchiveBytes:
        (this.resourceSettings().maxArchiveMB ?? RESOURCE_DEFAULTS.maxArchiveMB) * 1048576,
    };
  }
  maintainHistory() {
    const cfg = { ...RESOURCE_DEFAULTS, ...this.resourceSettings() },
      now = Date.now(),
      count = this.state.outbox.length;
    const records = this.state.outbox
      .filter(
        (r, i) =>
          (!['unknown', 'sending'].includes(r.status) &&
            now - Date.parse(r.createdAt) > Math.max(2, cfg.historyDays) * 86400000) ||
          (!['unknown', 'sending'].includes(r.status) &&
            i < count - cfg.maxRecentSends &&
            now - Date.parse(r.createdAt) > 2 * 86400000),
      )
      .filter((r) => !r.inboxId || this.getInbox(r.inboxId)?.status !== 'pending');
    this.archive.put(records);
    if (records.length) {
      const ids = new Set(records.map((r) => r.id));
      // Preserve the derived status when the matching receipt leaves the recent list.
      this.state.inbox = this.state.inbox.map(i => this.inboxEntry(i));
      this.state.outbox = this.state.outbox.filter((r) => !ids.has(r.id));
      this.state.version = 2;
      this.save(true);
    }
    return { archived: records.length, ...this.historyStatus() };
  }

  skipReviewed(items: {id: string; reason: string}[]) {
    const previous = this.state.inbox;
    const reasons = new Map(items.map(item => [item.id, item.reason]));
    this.state.inbox = previous.map(row => {
      const reason = reasons.get(row.id);
      return reason ? { ...row, status: 'handled', handling: { kind: 'skip', reason } } : row;
    });
    try { this.save(true); } catch (e) { this.state.inbox = previous; throw e; }
  }
  addInbox(item: InboxItem) {
    if (this.state.inbox.some((x) => x.id === item.id)) return false;
    if (this.state.inbox.filter((x) => x.status === 'pending').length >= 2000)
      throw new Error('收件箱有 2000 条待处理消息，请处理后继续同步。');
    this.rememberContact(item);
    this.state.inbox.push(structuredClone(item));
    this.save(true);
    return true;
  }
  updateInbox(
    id: string,
    patch: Partial<
      Pick<
        InboxItem,
        'status' | 'delivered' | 'deliveredAt' | 'retryAt' | 'ownerRetryAt' | 'handling' | 'ownerAutoReply'
      >
    >,
  ) {
    const r = this.state.inbox.find((x) => x.id === id);
    if (!r) throw new Error('消息不存在');
    Object.assign(r, patch);
    this.save(true);
  }
  reserve(input: Omit<SendRecord, 'status' | 'createdAt'>) {
    if (this.getSend(input.id)) throw new Error('该发送操作已存在，请读取原回执。');
    this.state.outbox.push({
      ...structuredClone(input),
      createdAt: new Date().toISOString(),
      status: 'sending',
    });
    this.save(true);
  }
  updateSend(
    id: string,
    patch: Partial<
      Pick<SendRecord, 'status' | 'receiptId' | 'detail' | 'transport' | 'needsVerification' | 'rejectionCode' | 'rejectedAt' | 'platformNotice' | 'platformState' | 'visibility' |
        'acknowledgedAt' | 'visibilityImmediateResult' | 'visibilityFollowupResult' | 'visibilityLateResult' |
        'visibilityInitialCheckAt' | 'visibilityFollowupAt' | 'visibilityLateCheckAt' | 'visibilityInconclusiveAt'>
    >,
  ) {
    const r = this.state.outbox.find((x) => x.id === id);
    if (!r) {
      const archived = this.archive.get(id);
      if (!archived) throw new Error('发送记录不存在');
      Object.assign(archived, patch);
      this.archive.put([archived]);
      return structuredClone(archived);
    }
    Object.assign(r, patch);
    this.save(true);
    return structuredClone(r);
  }
  latestDouyinOwnerReply(conversation: string) {
    return (this.state.douyinOwnerReceipts ?? []).slice().reverse().find(row => row.receipt && row.key.startsWith(conversation + ':'));
  }

  hasDouyinOwnerReply(key: string, now = Date.now()) {
    return this.state.douyinOwnerReceipts?.some(row => row.key === key && row.at >= now - 86400000) ?? false;
  }

  reserveDouyinOwnerReply(key: string, now = Date.now()) {
    const keep = (this.state.douyinOwnerReceipts ?? []).filter(r => r.at >= now - 86400000);
    if (keep.some(r => r.key === key)) throw Error('这条主人私信已有发送尝试，不重复发送。');
    if (keep.length >= 200) throw Error('今日私信回执已达上限，未发送。');
    this.state.douyinOwnerReceipts = [...keep, { key, at: now }];
    try { this.save(); } catch (error) { this.state.douyinOwnerReceipts = keep; throw error; }
  }

  douyinOwnerReplyReceipt(key: string, receipt: string) {
    const row = this.state.douyinOwnerReceipts?.find(r => r.key === key);
    if (!row) throw Error('私信回执没有对应的提交凭据。');
    row.receipt = receipt;
    this.save();
  }

  feed(key: string, sinceAt = Math.floor(Date.now() / 1000)) {
    if (!this.state.feeds[key]) {
      this.state.feeds[key] = { sinceAt };
      try { this.save(); }
      catch (error) { delete this.state.feeds[key]; throw error; }
    }
    return structuredClone(this.state.feeds[key]);
  }
  checkpoint(key: string, cursor?: { id: string; time: number }, scannedAt?: number) {
    const f = this.state.feeds[key];
    if (!f) throw new Error('通知流未初始化');
    const max = Math.max(f.sinceAt, f.scanMaxAt ?? 0, scannedAt ?? 0);
    const sinceAt = cursor ? f.sinceAt : max;
    const scanMaxAt = cursor ? max : undefined;
    if (f.sinceAt === sinceAt && f.scanMaxAt === scanMaxAt &&
        f.cursor?.id === cursor?.id && f.cursor?.time === cursor?.time) return;
    this.state.feeds[key] = cursor ? { sinceAt, cursor: { ...cursor }, scanMaxAt } : { sinceAt };
    try { this.save(); }
    catch (error) { this.state.feeds[key] = f; throw error; }
  }
  private save(recordsChanged = false) {
    // Pending messages and all send keys survive compaction; old handled messages are presentation history.
    const handled = this.state.inbox.filter((x) => x.status === 'handled').slice(-1000);
    const inbox = [...handled, ...this.state.inbox.filter((x) => x.status === 'pending')];
    const revision = recordsChanged ? randomUUID() : this.recordsVersion;
    const temp = `${this.file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, JSON.stringify({ ...this.state, inbox }), { mode: 0o600, flush: true });
      // A Windows reader can briefly prevent replacement. Retry only the atomic rename.
      retryBusy(() => renameSync(temp, this.file));
      this.state.inbox = inbox;
      this.recordsVersion = revision;
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }
}
