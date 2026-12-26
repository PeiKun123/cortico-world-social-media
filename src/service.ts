import { sameTarget } from './conversation.ts';
import { judgeParticipation } from './judgment.ts';
import { assessPublicInput, PublicReplySkipped } from './safety.ts';
import { MAX_REPLIES_PER_PERSON, douyinOperationBudgetMs } from './config.ts';
import { OwnerFocus } from './focus.ts';
import { Roaming } from './roaming.ts';
import {
  PlatformError,
  hasIndependentOwnerComments,
  isOwnerCommentRecord,
  type Account,
  type CommentTarget,
  type InboxItem,
  type SendRecord,
  type SocialPlatform,
} from './platform.ts';
import type { SocialMediaConfigSection } from './config.ts';
import { SocialStore } from './store.ts';

// Only exact, pre-submit browser failures qualify. A generic timeout may follow a click.
const EARLY_RECHECK = new Set([
  '评论区加载未完成（页面未就绪或等待超时），尚未提交；这不是平台审核回执。',
  '目标作品页面加载未完成（页面未就绪或等待超时），尚未提交；这不是平台审核回执。',
  '网页尚未展示目标评论；未改用其他楼层，也未提交。',
]);

interface PlatformState {
  needsLogin?: boolean;
  id: string;
  account?: Account;
  error?: string;
  lastPollAt?: string;
  retryAtMs?: number;
}
export interface PublishInput {
  platform: string;
  requestId?: string;
  inboxId?: string;
  target?: CommentTarget;
  text: string;
  retryRejected?: boolean;
  retryOf?: string;
  roamId?: string;
  mentionFocus?: boolean;
  preparation?: import('./platform.ts').PreparationNote;
}
export class SocialService {
  readonly roaming: Roaming;
  readonly focus: OwnerFocus;
  readonly douyinFocus: OwnerFocus;
  private extraFocus = new Map<string, OwnerFocus>();
  private states = new Map<string, PlatformState>();
  private polling = false;
  private delivering = false;
  private readonly deliveryStartedAt = Date.now();
  constructor(
    readonly cfg: SocialMediaConfigSection,
    readonly store: SocialStore,
    private adapters: Map<string, SocialPlatform>,
    private timezone = 'UTC',
  ) {
    // Older Douyin adapters missed the publish URL without a trailing slash.
    // These outcomes are uncertain, never safe-to-retry failures.
    for (const r of store.outbox())
      if (
        r.platform === 'douyin' &&
        r.status === 'rejected' &&
        r.detail === '网页未发出评论请求，尚未提交。'
      ) {
        store.updateSend(r.id, {
          status: 'unknown',
          detail: '旧版未完整监听发送回执，先核对原楼层；禁止自动重发。',
        });
      }
    this.roaming = new Roaming(cfg, store, timezone);
    this.focus = new OwnerFocus(cfg, store);
    this.douyinFocus = new OwnerFocus(cfg, store, 'douyin');
    for (const id of adapters.keys()) this.states.set(id, { id });
    for (const item of store.inbox()) {
      if (item.platform !== 'bilibili' || item.notificationType !== 'mention' || !item.retryAt ||
          item.ownerRetryAt || item.delivered || Date.parse(item.retryAt) <= Date.now()) continue;
      const failed = this.ownerPageFailure(item);
      if (!failed || Date.now() - Date.parse(failed.createdAt) > 86400000) continue;
      const due = new Date(Date.parse(failed.createdAt) + 120000).toISOString();
      if (due < item.retryAt) store.updateInbox(item.id, { ownerRetryAt: due, retryAt: due });
    }
  }
  focusFor(id: string) {
    if (id === 'bilibili') return this.focus;
    if (id === 'douyin') return this.douyinFocus;
    if (!this.adapters.has(id)) throw Error('该平台尚未接入');
    let focus = this.extraFocus.get(id);
    if (!focus) {
      focus = new OwnerFocus(this.cfg, this.store, id);
      this.extraFocus.set(id, focus);
    }
    return focus;
  }
  platform(id: string) {
    const p = this.adapters.get(id);
    if (!p) throw new Error(`${id} 尚未接入`);
    if (!this.cfg.platforms[id]?.enabled) throw new Error(`${id} 已关闭`);
    return p;
  }
  get biliNeedsLogin() {
    return !!this.states.get('bilibili')?.needsLogin;
  }
  async connect(id: string, signal?: AbortSignal, confirm?: (signal?: AbortSignal) => Promise<Account>) {
    const p = this.platform(id);
    const state = this.states.get(id)!;
    try {
      state.account = await (confirm ? confirm(signal) : p.account(signal));
      state.needsLogin = undefined;
      if (id === 'bilibili') this.store.clearBiliLoginAlert();
      state.error = undefined;
      state.retryAtMs = undefined;
      for (const lane of ['reply', 'at']) this.store.feed(`${id}:${state.account.id}:${lane}`);
      return state.account;
    } catch (e) {
      state.account = undefined;
      state.needsLogin = e instanceof PlatformError && e.kind === 'auth';
      state.error = e instanceof Error ? e.message : '连接失败';
      throw e;
    }
  }
  disconnect(id: string) {
    const s = this.states.get(id);
    if (s) {
      s.account = undefined;
      s.needsLogin = undefined;
      s.error = undefined;
      s.retryAtMs = undefined;
      s.lastPollAt = undefined;
    }
  }
  private focusWorkOwner(platform: string, accountId: string, target: CommentTarget) {
    const focus = this.focusFor(platform);
    const ownerId = focus.settings.enabled ? focus.binding(accountId)?.ownerId : undefined;
    if (!ownerId) return;
    if (platform === 'bilibili' && (target.type === 11 || target.type === 17)) {
      const match = this.store.dynamics(accountId).some(d =>
        d.authorId === ownerId && d.target?.type === target.type && d.target.oid === target.oid,
      );
      return match ? ownerId : undefined;
    }
    const match = this.store.focusWorks().some(w =>
      (w.platform ?? 'bilibili') === platform &&
      w.accountId === accountId && w.ownerId === ownerId && w.video.aid === target.oid,
    );
    return match ? ownerId : undefined;
  }

  isOwnerCommentTarget(platform: string, target: CommentTarget, accountId = this.states.get(platform)?.account?.id) {
    return Boolean(accountId && hasIndependentOwnerComments(platform) &&
      this.focusWorkOwner(platform, accountId, target));
  }

  private publishingUsage(platform: string, accountId?: string) {
    const today = this.day(new Date().toISOString()),
      cfg = this.cfg.platforms[platform].posting;
    const records = accountId
      ? this.store
          .outbox()
          .filter(
            (r) =>
              r.platform === platform &&
              r.accountId === accountId &&
              r.status !== 'rejected' &&
              this.day(r.createdAt) === today,
          )
      : [];
    const independent = hasIndependentOwnerComments(platform);
    const owner = records.filter(isOwnerCommentRecord);
    const ordinary = records.filter(r => !r.unlimitedOwnerNotification && !isOwnerCommentRecord(r));
    return {
      dailyUsed: accountId ? ordinary.length : null,
      ownerCommentsToday: accountId && independent ? owner.length : null,
      ownerRepliesToday: accountId
        ? (independent ? owner.filter(r => r.target.parent !== '0') : records.filter(r => r.ownerAutoReply)).length
        : null,
      ownerReplyDailyLimit: independent ? null : cfg.maxDailyComments,
      ownerReplyPerPersonLimit: independent ? null : MAX_REPLIES_PER_PERSON,
      dailyLimit: cfg.maxDailyComments,
      notificationUsed: accountId
        ? ordinary.filter(r => r.inboxId && !r.focusOwnerId).length
        : null,
      notificationLimit: cfg.maxDailyReplies ?? 80,
      perPersonLimit: MAX_REPLIES_PER_PERSON,
      ...(platform === 'bilibili' && this.cfg.focus.enabled ? { boundOwnerNotificationPerPersonLimit: this.cfg.focus.outsideReplyLimit ?? MAX_REPLIES_PER_PERSON } : {}),
    };
  }
  publicReplyStatus(platform: string | undefined) {
    if (!platform) return undefined;
    const config = this.cfg.platforms[platform];
    if (!config) return undefined;
    const usage = this.publishingUsage(platform, this.states.get(platform)?.account?.id);
    return {
      enabled: Boolean(this.cfg.enabled && config.enabled && config.posting.enabled),
      dailyRemaining: usage.dailyUsed === null ? null : Math.max(0, usage.dailyLimit - usage.dailyUsed),
    };
  }
  connectionStatus() {
    return [...this.states.values()].map((s) => ({
      ...s,
      enabled: this.cfg.platforms[s.id]?.enabled ?? false,
      monitor: Boolean(this.cfg.platforms[s.id]?.enabled && this.cfg.platforms[s.id].monitor.enabled),
      posting: Boolean(this.cfg.platforms[s.id]?.enabled && this.cfg.platforms[s.id].posting.enabled),
    }));
  }
  status() {
    const replies = this.pendingReplies();
    const { pending, unknown } = this.store.interactionCounts();
    return {
      platforms: this.connectionStatus().map((s) => ({
        ...s,
        replyPriority: replies.filter((i) => i.platform === s.id).length,
        publishing: this.publishingUsage(s.id, s.account?.id),
      })),
      plannedPlatforms: ['douyin'].filter((id) => !this.adapters.has(id)),
      pending,
      unknown,
    };
  }
  async poll(signal?: AbortSignal, force = false) {
    if (this.polling) return false;
    this.polling = true;
    try {
      for (const [id, s] of this.states) {
        if (
          !this.cfg.platforms[id]?.enabled ||
          !this.cfg.platforms[id]?.monitor.enabled ||
          (id === 'bilibili' && s.needsLogin && !force) ||
          (s.retryAtMs ?? 0) > Date.now()
        )
          continue;
        if (
          !force &&
          s.lastPollAt &&
          Date.now() - Date.parse(s.lastPollAt) < this.cfg.platforms[id].monitor.intervalSec * 1000
        )
          continue;
        try {
          if (!s.account) await this.connect(id, signal);
        } catch {
          s.retryAtMs = Date.now() + 60000;
          continue;
        }
        const account = s.account!;
        const errors: string[] = [];
        for (const lane of ['reply', 'at'] as const) {
          const key = `${id}:${account.id}:${lane}`;
          let feed = this.store.feed(key);
          try {
            for (let page = 0; page < 3; page++) {
              signal?.throwIfAborted();
              const result = await this.platform(id).notifications(
                lane,
                account.id,
                feed.cursor,
                signal,
              );
              let reachedOld = false;
              for (const i of result.items) {
                if (!Number.isFinite(i.occurredAt) || i.occurredAt < feed.sinceAt) {
                  reachedOld = true;
                  continue;
                }
                if (i.authorId !== account.id) this.store.addInbox(i);
              }
              const done =
                result.done ||
                reachedOld ||
                !result.cursor ||
                JSON.stringify(feed.cursor) === JSON.stringify(result.cursor);
              this.store.checkpoint(
                key,
                done ? undefined : result.cursor,
                Math.max(
                  feed.sinceAt,
                  ...result.items.map((i) => (Number.isFinite(i.occurredAt) ? i.occurredAt : 0)),
                ),
              );
              if (done) break;
              feed = this.store.feed(key);
            }
          } catch (e) {
            if (id === 'bilibili' && s.account !== account) break;
            errors.push(`${lane}: ${e instanceof Error ? e.message : '同步失败'}`);
            if (e instanceof PlatformError && e.kind === 'auth') {
              s.account = undefined;
              s.needsLogin = true;
              if (id === 'bilibili') break;
            }
            s.retryAtMs =
              Date.now() + (e instanceof PlatformError && e.kind === 'rate' ? 5 * 60000 : 60000);
          }
        }
        if (id === 'bilibili' && s.account !== account && (s.account || !errors.length)) continue;
        s.error = errors.join('；') || undefined;
        s.lastPollAt = new Date().toISOString();
        if (!errors.length) s.retryAtMs = undefined;
      }
    } finally {
      this.polling = false;
    }
    return true;
  }
  private notificationAccountMatches(i: InboxItem, allowRecovery: boolean) {
    const current = this.states.get(i.platform)?.account?.id;
    if (current) return i.accountId === current;
    if (
      !allowRecovery ||
      !i.focusOwnerId ||
      this.focusFor(i.platform).binding(i.accountId)?.ownerId !== i.focusOwnerId
    )
      return false;
    // Recover a known pending task, never a permission to post with an unverified account.
    const accounts = new Set(
      this.store
        .pendingInbox()
        .filter(
          (row) =>
            row.platform === i.platform &&
            row.focusOwnerId &&
            this.focusFor(row.platform).binding(row.accountId)?.ownerId === row.focusOwnerId,
        )
        .map((row) => row.accountId),
    );
    return accounts.size === 1;
  }
  private notificationEnabled(i: InboxItem, allowRecovery = false) {
    return (
      i.status === 'pending' &&
      this.adapters.has(i.platform) &&
      !(i.platform === 'bilibili' && this.biliNeedsLogin) &&
      this.cfg.platforms[i.platform]?.enabled &&
      !this.adapters.get(i.platform)?.paused &&
      (i.platform === 'douyin' && i.douyinIntake
        ? this.cfg.douyinIntake?.mentions === true
        : i.focusOwnerId ? this.focusFor(i.platform).settings.enabled &&
          (!i.ownerAutoReply || this.focusFor(i.platform).settings.autoReplyNewComments)
        : this.cfg.platforms[i.platform]?.monitor.enabled) &&
      this.notificationAccountMatches(i, allowRecovery) &&
      (!i.retryAt || Date.parse(i.retryAt) <= Date.now())
    );
  }
  private autoReply(i: InboxItem) {
    return Boolean(
      i.focusOwnerId &&
      i.notificationType === 'focus-comment' &&
      i.target.parent !== '0' &&
      (i.ownerAutoReply || this.focusFor(i.platform).settings.autoReplyNewComments),
    );
  }
  private notificationLimit(i: InboxItem) {
    const auto = this.autoReply(i);
    const ownerId = i.focusOwnerId ?? (
      hasIndependentOwnerComments(i.platform) ? this.focusWorkOwner(i.platform, i.accountId, i.target) : undefined
    );
    return (
      (ownerId ? this.focusLimit(i.platform, i.accountId, ownerId, auto) : undefined) ??
      this.replyLimit(
        i.platform,
        i.accountId,
        i.target.parent === '0' ? undefined : i.authorId,
        !i.focusOwnerId || auto,
        Boolean(ownerId && hasIndependentOwnerComments(i.platform)),
      )
    );
  }
  private hasNotificationSend(i: InboxItem) {
    return this.store.hasSend(i.platform, i.accountId, i.target.oid, i.target.parent) ||
      Boolean(i.platform === 'bilibili' && this.store.hasBiliDraft(i.accountId, i.target));
  }
  private ownerMention(item: InboxItem) {
    return item.platform === 'bilibili' && item.notificationType === 'mention' && Boolean(item.authorId) &&
      this.focus.settings.enabled && this.focus.binding(item.accountId)?.ownerId === item.authorId;
  }
  hasPendingOwnerMention() {
    const bili = this.cfg.platforms.bilibili;
    return Boolean(bili?.enabled && bili.monitor.enabled && bili.posting.enabled && this.focus.settings.enabled &&
      this.store.pendingInbox().some(i => this.ownerMention(i) && this.notificationEnabled(i)));
  }
  private priorityReply(i: InboxItem) {
    return this.postingAllowsTarget(i.platform, i.target) &&
      (this.ownerMention(i) || (hasIndependentOwnerComments(i.platform) && this.autoReply(i)));
  }
  private ownerPageFailure(item: InboxItem) {
    if (item.status !== 'pending' || !this.ownerMention(item)) return;
    const rows = this.store.operationSends(`bilibili:${item.accountId}:reply:${item.id}`);
    const first = rows[0];
    if (rows.length !== 1 || first.inboxId !== item.id || first.status !== 'rejected' || first.receiptId ||
        !EARLY_RECHECK.has(first.detail ?? '') || !sameTarget(first.target, item.target) ||
        this.hasNotificationSend(item)) return;
    return first;
  }
  ownerRetryReady(item: InboxItem | undefined) {
    return Boolean(item?.ownerRetryAt && Date.parse(item.ownerRetryAt) <= Date.now() && this.ownerPageFailure(item));
  }
  deferInbox(id: string, minutes: number) {
    const item = this.store.getInbox(id);
    if (!item) throw Error('消息不存在');
    if (item.status !== 'pending') return '这条待办已经处理。';
    const retry = item.ownerRetryAt;
    if (retry && (!item.deliveredAt || item.deliveredAt < retry) && this.ownerPageFailure(item)) {
      this.store.updateInbox(id, { retryAt: retry, delivered: false });
      return '主人这条 @ 的评论区尚未加载，确定没有提交。已保留原楼层，两分钟后优先复看一次。';
    }
    this.store.updateInbox(id, { retryAt: new Date(Date.now() + minutes * 60000).toISOString(), delivered: false });
    return '已保留待办，' + minutes + '分钟后再考虑；此刻不重复提醒，也不占住闲逛。';
  }
  private unsubmittedUIFailure(id: string) {
    const rows = this.store.outbox().filter((r) => r.inboxId === id);
    if (rows.some((r) => r.status !== 'rejected')) return undefined;
    const last = rows.at(-1);
    return last?.platform === 'douyin' &&
      last.status === 'rejected' &&
      /^(?:尚未点击发送：|这条评论的回复入口暂未显示|未找到唯一的抖音评论输入框)/u.test(
        last.detail ?? '',
      )
      ? last
      : undefined;
  }
  skipReviewed(items: {id: string; reason: string}[]) {
    if (!items.length || items.length > 8 || new Set(items.map(i => i.id)).size !== items.length)
      throw Error('一次可处理 1 到 8 条不同的已读评论。');
    const first = this.store.getInbox(items[0].id);
    for (const {id, reason} of items) {
      const row = this.store.getInbox(id);
      if (!row || !reason.trim() || row.status !== 'pending' || !row.delivered ||
          row.notificationType !== 'focus-comment' || row.accountId !== first?.accountId ||
          row.platform !== first.platform || row.target.oid !== first.target.oid ||
          row.ownerRetryAt || this.unsubmittedUIFailure(id) || this.hasNotificationSend(row))
        throw Error('仅可合并同一作品已交付、尚未尝试回复的主人评论。已保留全部待办，请逐条核对。');
    }
    this.store.skipReviewed(items);
    return { status: 'handled', skipped: items.length };
  }
  handleInbox(id: string, reason?: string) {
    const item = this.store.getInbox(id);
    if (!item) throw Error('消息不存在');
    if (item.platform === 'bilibili' && this.store.hasBiliDraft(item.accountId, item.target))
      return { status: 'handled' as const, message: '此楼已有本地草稿，未发送，不再处理。' };
    if (!reason?.trim() && item.ownerRetryAt && !item.delivered && this.ownerPageFailure(item))
      return { status: 'pending' as const, message: '评论区尚未加载，已保留一次复看。' };
    if (this.unsubmittedUIFailure(id) && !reason?.trim()) {
      this.store.updateInbox(id, {
        status: 'pending',
        delivered: false,
        retryAt: new Date(Date.now() + 10 * 60000).toISOString(),
      });
      return {
        status: 'pending' as const,
        message:
          '这条回复尚未提交，已保留并延后十分钟。临时页面失败不算已回复；若决定不接话，可填写reason明确跳过。',
      };
    }
    this.store.updateInbox(id, {
      status: 'handled',
      ...(reason?.trim()
        ? { handling: { kind: 'skip' as const, reason: reason.trim().slice(0, 500) } }
        : {}),
    });
    return { status: 'handled' as const, message: '已明确标记处理，不发送回复。' };
  }
  /** Explicit local repair only: no posts here, and uncertain/accepted receipts remain untouched. */
  requeueUnsubmitted(platform: string, accountId: string) {
    if (this.states.get(platform)?.account?.id !== accountId) throw Error('请先核对当前平台账号');
    let requeued = 0;
    for (const item of this.store.inbox()) {
      if (
        item.platform !== platform ||
        item.accountId !== accountId ||
        !item.ownerAutoReply ||
        item.handling ||
        item.status !== 'handled'
      )
        continue;
      const last = this.unsubmittedUIFailure(item.id);
      if (
        !last ||
        Date.now() - Date.parse(last.createdAt) > 86400000 ||
        this.store.hasSend(platform, accountId, item.target.oid, item.target.parent)
      )
        continue;
      this.store.updateInbox(item.id, { status: 'pending', delivered: false, retryAt: undefined });
      requeued++;
    }
    return { requeued };
  }
  private postingAllowsTarget(platform: string, target: CommentTarget) {
    const settings = this.cfg.platforms[platform]?.posting;
    return Boolean(settings?.enabled && (target.parent !== '0' ||
      (platform !== 'tieba' && (platform !== 'xiaohongshu' || settings.allowTopLevelComments === true))));
  }
  pendingReplies(priorityOnly = false) {
    if (this.storageLimit()) return [];
    return this.store
      .pendingInbox()
      .filter(
        (i) =>
          this.notificationEnabled(i, true) &&
          (!priorityOnly || this.ownerMention(i) ||
            Boolean(i.focusOwnerId && i.notificationType === 'focus-comment' && i.target.parent !== '0')) &&
          this.postingAllowsTarget(i.platform, i.target) &&
          !this.hasNotificationSend(i) &&
          assessPublicInput(i.text).action !== 'skip' &&
          !this.notificationLimit(i),
      );
  }
  async deliver(sink: (item: InboxItem) => Promise<void>, recoverPending = false, priorityOnly = false, canDeliver = () => true) {
    if (this.delivering || this.storageLimit()) return;
    this.delivering = true;
    try {
      const actionable = new Set(recoverPending ? this.pendingReplies().map((i) => i.id) : []);
      for (const queued of this.store
        .pendingInbox()
        .filter(
          (i) =>
            this.notificationEnabled(i, recoverPending) &&
            (!priorityOnly || this.priorityReply(i)) &&
            !this.hasNotificationSend(i) &&
            !(
              this.autoReply(i) &&
              assessPublicInput(i.text).action !== 'skip' &&
              this.notificationLimit(i)
            ) &&
            (!i.delivered ||
              (recoverPending &&
                actionable.has(i.id) &&
                (!i.deliveredAt ||
                  Date.parse(i.deliveredAt) < this.deliveryStartedAt ||
                  Date.now() - Date.parse(i.deliveredAt) >= 15 * 60000))),
        )
        .sort(
          (a, b) =>
            Number(this.ownerMention(b)) - Number(this.ownerMention(a)) ||
            Number(this.ownerRetryReady(b)) - Number(this.ownerRetryReady(a)) ||
            Number(Boolean(b.focusOwnerId && b.notificationType === 'focus-comment')) -
              Number(Boolean(a.focusOwnerId && a.notificationType === 'focus-comment')) ||
            Number(Boolean(b.focusOwnerId)) - Number(Boolean(a.focusOwnerId)) ||
            Number(Boolean(a.delivered)) - Number(Boolean(b.delivered)) ||
            a.occurredAt - b.occurredAt,
        )
        .slice(0, 3)) {
        if (!canDeliver()) break;
        // An earlier delivery awaited the host. Re-read permissions, deferrals and receipts.
        const i = this.store.getInbox(queued.id);
        if (!i || !this.notificationEnabled(i, recoverPending) || (priorityOnly && !this.priorityReply(i)) ||
            this.hasNotificationSend(i)) continue;
        const assessment = assessPublicInput(i.text),
          limit = this.notificationLimit(i),
          auto = this.autoReply(i);
        if (limit && auto && assessment.action !== 'skip') continue;
        if (assessment.action === 'skip' || limit) {
          this.store.updateInbox(i.id, {
            status: 'handled',
            handling: { kind: assessment.kind ?? 'limit', reason: assessment.reason ?? limit! },
          });
          continue;
        }
        await sink({ ...i, ownerAutoReply: auto || undefined });
        // A consumer may already have deferred or completed the item while handling the event.
        const latest = this.store.getInbox(i.id);
        if (!latest || latest.status !== 'pending' || latest.retryAt !== i.retryAt) continue;
        this.store.updateInbox(i.id, {
          delivered: true,
          deliveredAt: new Date().toISOString(),
          ownerAutoReply: auto || undefined,
        });
      }
    } finally {
      this.delivering = false;
    }
  }
  private storageLimit() {
    const h = this.store.historyStatus();
    if (h.bytes >= h.maxArchiveBytes)
      return '历史归档达到空间预算，请在配置中查看并调整；记录与防重凭据保留。';
    if (
      this.store.unsettledSendCount() >=
      (this.cfg.media.maxRecentSends ?? 2000)
    )
      return '待核实发送过多，暂停新增发评；原记录保留，请先核实结果。';
  }
  private focusLimit(platform: string, accountId: string, ownerId: string, autoReply = false) {
    const focus = this.focusFor(platform);
    if (!focus.settings.enabled || focus.binding(accountId)?.ownerId !== ownerId)
      return '特别关注已停用或绑定改变，本条不再主动参与。';
    if (autoReply && !focus.settings.autoReplyNewComments) return '主人评论区自动回应已关闭。';
    if (autoReply || hasIndependentOwnerComments(platform)) return;
    const today = this.day(new Date().toISOString());
    if (
      this.store
        .outbox()
        .filter(
          (r) =>
            r.platform === platform &&
            r.accountId === accountId &&
            r.focusOwnerId === ownerId &&
            !r.ownerAutoReply &&
            r.status !== 'rejected' &&
            this.day(r.createdAt) === today,
        ).length >= focus.settings.maxDailyActions
    )
      return '今日特别关注参与额度已用完，保留记录即可，不反复补发。';
  }
  private recipient(r: import('./platform.ts').SendRecord) {
    return (
      r.recipientId ??
      (r.inboxId ? this.store.getInbox(r.inboxId)?.authorId : undefined) ??
      this.store.comment(r.target)?.authorId
    );
  }
  private boundOwnerLimit(platform: string, accountId: string, recipientId: string | undefined, notification: boolean) {
    if (platform === 'bilibili' && notification && recipientId && this.cfg.focus.enabled &&
        this.focus.binding(accountId)?.ownerId === recipientId)
      return this.cfg.focus.outsideReplyLimit ?? MAX_REPLIES_PER_PERSON;
  }
  private replyLimit(
    platform: string,
    accountId: string,
    recipientId: string | undefined,
    notification: boolean,
    independentOwnerComment: boolean,
  ) {
    const ownerLimit = this.boundOwnerLimit(platform, accountId, recipientId, notification);
    if (independentOwnerComment || ownerLimit === -1) return;
    if (ownerLimit === 0) return '已关闭主人在其他作品下的通知回复。';
    const today = this.day(new Date().toISOString());
    const records = this.store
      .outbox()
      .filter(
        (r) =>
          r.platform === platform &&
          r.accountId === accountId &&
          !r.unlimitedOwnerNotification && !isOwnerCommentRecord(r) &&
          r.status !== 'rejected' &&
          this.day(r.createdAt) === today,
      );
    if (records.length >= this.cfg.platforms[platform].posting.maxDailyComments)
      return '已达到操作员设置的普通每日发布上限。';
    const personLimit = ownerLimit ?? MAX_REPLIES_PER_PERSON;
    if (recipientId && records.filter(r => this.recipient(r) === recipientId).length >= personLimit)
      return ownerLimit !== undefined ? '今天对绑定主人账号的普通回复已达到设置上限。' : '今天已回应这位用户五条，请留到明天，不换楼层继续。';
    if (
      notification &&
      records.filter((r) => Boolean(r.inboxId) && (!r.focusOwnerId || r.ownerAutoReply)).length >=
        (this.cfg.platforms[platform].posting.maxDailyReplies ?? 80)
    )
      return '今日通知回应额度已用完，请留到明天。';
  }
  focusMentionUsage(accountId: string) {
    const today = this.day(new Date().toISOString());
    const used = this.store.mentionAttempts(accountId)
      .filter(r => r.status !== 'rejected' && this.day(r.at) === today).length;
    const limit = this.cfg.focus.maxDailyMentions ?? 3;
    return { used, limit, remaining: Math.max(0, limit - used) };
  }
  private dayFormat?: Intl.DateTimeFormat;
  private day(iso: string) {
    this.dayFormat ??= new Intl.DateTimeFormat('en-CA', {
      timeZone: this.timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    });
    return this.dayFormat.format(new Date(iso));
  }
  async verify(id: string, signal?: AbortSignal, scheduled?: 'immediate' | 'followup' | 'late') {
    let record = this.store.getSend(id);
    if (!record) throw new Error('发送记录不存在。');
    const adapter = this.platform(record.platform);
    const account =
      this.states.get(record.platform)?.account ?? (await this.connect(record.platform, signal));
    if (record.accountId !== account.id) throw new Error('记录属于其他账号，不能用当前账号核验。');
    if (record.status === 'unknown' && !record.receiptId && adapter.findOwnComment) {
      const receiptId = await adapter.findOwnComment(
        record.target,
        record.mention ? '@' + record.mention.name + ' ' + record.text : record.text,
        account.id,
        signal,
        record.createdAt,
      );
      if (!receiptId) return record;
      record = this.store.updateSend(id, {
        status: 'sent',
        receiptId,
        detail: '已在原楼层核对到当前账号的唯一同文评论，只补录回执，未重新发送。',
      });
    }
    if (record.status !== 'sent' || !record.receiptId)
      throw new Error('仅可复查已有编号或待核对的发送记录。');
    let visibility: SendRecord['visibility'];
    try {
      visibility = await adapter.checkVisibility?.(record.target, record.receiptId, signal);
    } catch {
      // This is a read failure, not a failure of the already acknowledged POST.
    }
    // A manual check and the poller may overlap. Never replace a newer verdict with a failed read.
    const current = this.store.getSend(id)!;
    const previous = current.visibility;
    if (signal?.aborted || current.receiptId !== record.receiptId) return current;
    if (previous && visibility && Date.parse(visibility.checkedAt) < Date.parse(previous.checkedAt))
      return current;
    // A complete guest read is independent of whether the sender can still see the reply.
    // Record only this attempt's evidence, together with the verdict it belongs to.
    const started = scheduled === 'late' ? record.visibilityLateCheckAt
      : scheduled === 'followup' ? record.visibilityFollowupAt
      : scheduled === 'immediate' ? record.acknowledgedAt : undefined;
    const evidence = started && visibility?.guestCheck && Date.parse(visibility.checkedAt) >= Date.parse(started)
      ? (scheduled === 'late' ? { visibilityLateResult: visibility.guestCheck }
        : scheduled === 'followup' ? { visibilityFollowupResult: visibility.guestCheck }
        : { visibilityImmediateResult: visibility.guestCheck })
      : {};
    if ((!visibility || visibility.status === 'unconfirmed') && previous &&
        (previous.status === 'self-only' || !visibility ||
          (previous.status === 'public' && visibility.guestCheck === 'inconclusive')))
      return this.store.updateSend(id, { ...evidence, visibilityInconclusiveAt: new Date().toISOString() });
    return this.store.updateSend(id, {
      ...evidence,
      visibilityInconclusiveAt: undefined,
      visibility: visibility ?? {
        status: 'unconfirmed',
        checkedAt: new Date().toISOString(),
        detail: '平台已受理，公开状态尚未核实。请稍后复查，不要重复发布。',
      },
    });
  }
  async verifyRecent(signal?: AbortSignal) {
    const state = this.states.get('bilibili');
    const account = state?.account;
    if (!account || !this.cfg.platforms.bilibili.enabled || signal?.aborted ||
        (state?.retryAtMs ?? 0) > Date.now()) return;
    const now = Date.now();
    const recent = this.store.outbox().reverse().filter(r =>
      r.platform === 'bilibili' && r.accountId === account.id && r.status === 'sent' &&
      r.receiptId && now - Date.parse(r.createdAt) < 86400000);
    const ageOf = (r: SendRecord) => now - Date.parse(r.acknowledgedAt ?? r.createdAt);
    const recheck = async (r: SendRecord, late: boolean) => {
      const at = new Date(now).toISOString();
      // Claim before awaiting network I/O. Persist each guest result independently:
      // a cancelled read must never inherit a previous public verdict.
      this.store.updateSend(r.id, late
        ? { visibilityLateCheckAt: at, visibilityLateResult: 'inconclusive' }
        : { visibilityFollowupAt: at, visibilityFollowupResult: 'inconclusive' });
      await this.verify(r.id, signal, late ? 'late' : 'followup').catch(() => {});
    };
    const record = recent.find(r => {
      const age = ageOf(r);
      // An immediate verdict can change. Recheck it once while fresh, never replay a POST.
      if (r.visibilityFollowupAt || r.visibilityLateCheckAt || age < 5 * 60000) return false;
      // After downtime, take one late sample. Never label it as a missed five-minute check.
      if (r.acknowledgedAt && age >= 30 * 60000) return false;
      if (!r.visibility) return true;
      if (r.acknowledgedAt) {
        // An early manual read must not turn the due five-minute poll into another early read.
        // A later manual read still gets its normal interval before another request.
        const last = Date.parse(r.visibility.checkedAt);
        return last < Date.parse(r.acknowledgedAt) + 5 * 60000 || now - last >= 5 * 60000;
      }
      const checked = Date.parse(r.visibilityInitialCheckAt ?? r.visibility.checkedAt);
      if (now - checked < 5 * 60000) return false;
      return r.visibility.status === 'unconfirmed' ||
        (age < 3600000 && checked - Date.parse(r.createdAt) < 5 * 60000);
    });
    if (record) {
      await recheck(record, false);
      return;
    }
    // Both public and self-only replies can be absent immediately after a
    // successful POST. Use one normal poll for an early read, without moving
    // the five-minute deadline, adding timers or replaying the submission.
    const early = recent.find(r => {
      if (ageOf(r) >= 5 * 60000 || r.visibilityInitialCheckAt || r.visibilityFollowupAt ||
          r.visibility?.status !== 'unconfirmed' || r.visibility.guestCheck !== 'absent') return false;
      const checked = Date.parse(r.visibility.checkedAt);
      const initialDelay = checked - Date.parse(r.acknowledgedAt ?? r.createdAt);
      return initialDelay >= 0 && initialDelay < 5 * 60000 &&
        now - checked >= 20000 && now - checked < 5 * 60000;
    });
    if (early?.visibility) {
      this.store.updateSend(early.id, { visibilityInitialCheckAt: early.visibility.checkedAt });
      await this.verify(early.id, signal).catch(() => {});
      return;
    }
    // Give delayed moderation a chance to settle. Only one late read per receipt,
    // at most one per five minutes for the account, after fresh work.
    if (recent.some(r => r.visibilityLateCheckAt && now - Date.parse(r.visibilityLateCheckAt) < 300000)) return;
    const late = recent.find(r => {
      if (r.visibilityLateCheckAt || ageOf(r) < 30 * 60000) return false;
      // A visible reply may disappear. Include new video replies even after
      // a positive five-minute result, without sweeping old public history.
      if (r.acknowledgedAt && r.target.type === 1 && r.target.root !== '0') {
        const last = r.visibilityFollowupAt ?? r.visibility?.checkedAt ?? r.acknowledgedAt;
        return now - Date.parse(last) >= 5 * 60000;
      }
      const checked = Date.parse(r.visibility?.checkedAt ?? r.createdAt);
      const followup = Date.parse(r.visibilityFollowupAt ?? r.createdAt);
      // A cancelled or failed follow-up may leave the original on-submit verdict unchanged.
      if (r.visibility?.status === 'public' && !r.visibilityInconclusiveAt && checked >= followup) return false;
      return now - Math.max(checked, followup, Date.parse(r.visibilityInconclusiveAt ?? r.createdAt)) >= 20 * 60000;
    });
    if (!late) return;
    await recheck(late, true);
  }
  async publish(input: PublishInput, signal?: AbortSignal) {
    const adapter = this.platform(input.platform);
    const cfg = this.cfg.platforms[input.platform].posting;
    if (!cfg.enabled) throw new Error('公开发布已关闭，请由操作员在 World 设置中开启。');
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    if (!text || text.length > 1000) throw new Error('评论应为 1–1000 字');
    const account =
      this.states.get(input.platform)?.account ?? (await this.connect(input.platform, signal));
    let target: CommentTarget;
    if (input.inboxId) {
      const item = this.store.getInbox(input.inboxId);
      if (!item) throw new Error('收件箱消息不存在');
      if (item.accountId !== account.id || item.platform !== input.platform)
        throw new Error('该消息属于其他账号，不能用当前账号回复。');
      target = adapter.normalizeTarget(item.target);
      if (input.target !== undefined && !sameTarget(target, adapter.normalizeTarget(input.target)))
        throw Error('待办目标楼层已变化，未发送。');
    } else {
      target = adapter.normalizeTarget(input.target);
    }
    if (!this.postingAllowsTarget(input.platform, target))
      throw Error(input.platform === 'xiaohongshu' && target.parent === '0'
        ? '请先在小红书设置中开启「允许在主人作品下新发评论」。'
        : '本站当前仅支持回复已经核实的主楼。');
    const requestId = input.inboxId ? `reply:${input.inboxId}` : input.requestId;
    if (!requestId || (!input.inboxId && requestId.length > 180) || /[\r\n]/.test(requestId))
      throw new Error('新评论须提供固定 requestId；重试沿用原值。');
    const operationId = `${input.platform}:${account.id}:${requestId}`;
    const recover = () => {
      const prior = this.store.operationSends(operationId).at(-1);
      if (!prior) return;
      if (prior.status === 'rejected' && !input.retryRejected && prior.text !== text &&
          sameTarget(prior.target, target))
        throw Error('上次明确未提交。核对上次原因并解决后，可沿用原操作编号和目标，携新草稿的 briefId 与 retryRejected=true 重试。上次原因：' + prior.detail);
      if (
        (prior.text !== text && !(input.retryRejected && prior.status === 'rejected')) ||
        !sameTarget(prior.target, target)
      )
        throw Error('同一操作编号的内容发生变化，请先核实原发送记录。');
      if (prior.status !== 'rejected' || !input.retryRejected || (input.retryOf && input.retryOf !== prior.id))
        return {
          ...prior,
          reused: true,
          submittedThisCall: false,
          notice: '本次仅返回已有发送记录，没有重新启动发评或再次提交；失败信息属于原尝试。',
        };
    };
    const saved = recover();
    if (saved) return saved;
    const pending = this.store
      .outbox()
      .find(
        (r) =>
          r.platform === input.platform &&
          r.accountId === account.id &&
          ['unknown', 'sending'].includes(r.status) &&
          sameTarget(r.target, target),
      );
    if (pending)
      return {
        ...pending,
        reused: true,
        submittedThisCall: false,
        notice: '此位置已有未核实发送，本次没有再次提交；换文案或编号也不重投，先核实原记录。',
      };
    const mention = input.preparation?.mention;
    if (input.mentionFocus && !mention) throw Error('@特别关注需要先取得本地发送凭据。');
    const validateMention = () => {
      if (!mention) return;
      const b = this.store.brief(input.preparation!.briefId);
      if (
        !b ||
        b.platform !== input.platform ||
        b.accountId !== account.id ||
        !sameTarget(b.target, target) ||
        b.draft !== text ||
        JSON.stringify(b.mention) !== JSON.stringify(mention) ||
        Date.now() - Date.parse(b.createdAt) > 3600000
      )
        throw Error('@发送凭据无效或过期，未提交。');
      const binding = this.focus.binding(account.id);
      if (
        input.platform !== 'bilibili' ||
        !this.cfg.focus.enabled ||
        !this.cfg.focus.allowMentions ||
        !binding ||
        binding.ownerId !== mention.id
      )
        throw Error('@对象与当前本地特别关注绑定不一致，未提交。');
      if (!this.focusMentionUsage(account.id).remaining)
        throw new PublicReplySkipped('今天主动@特别关注已达上限。');
    };
    validateMention();
    let recipientId: string | undefined;
    if (target.parent !== '0') {
      const item = input.inboxId ? this.store.getInbox(input.inboxId) : undefined;
      let parent = this.store.comment(target);
      if (!item?.authorId && !parent?.authorId) {
        const timeout = AbortSignal.timeout(
          input.platform === 'douyin'
            ? douyinOperationBudgetMs(this.cfg.douyinBrowser?.pageWaitSeconds)
            : input.platform !== 'bilibili'
              ? 20000
              : 8000,
        );
        this.store.rememberComments(
          await adapter.comments(
            { ...target, parent: target.root },
            1,
            signal ? AbortSignal.any([signal, timeout]) : timeout,
          ),
        );
        parent = this.store.comment(target);
      }
      recipientId = item?.authorId || parent?.authorId;
      if (
        !recipientId ||
        !(adapter.validRecipientId?.(recipientId) ?? /^[1-9]\d*$/.test(recipientId))
      )
        throw new PublicReplySkipped(
          '暂未取得对方平台账号身份，本次不发；可以读清原楼层后再考虑，不换目标绕过每人上限。',
        );
    }
    // A parent read may yield; check again before the synchronous reservation below.
    const recovered = recover();
    if (recovered) return recovered;
    const attempts = this.store.operationSends(operationId);
    const savedSource = input.inboxId ? this.store.getInbox(input.inboxId) : undefined;
    if (input.inboxId && (!savedSource || savedSource.accountId !== account.id ||
        savedSource.platform !== input.platform || !sameTarget(adapter.normalizeTarget(savedSource.target), target)))
      throw new PublicReplySkipped('待办、账号或目标楼层已变化，未发送。');
    const source = savedSource
      ? { ...savedSource, ownerAutoReply: this.autoReply(savedSource) || undefined }
      : undefined;
    const workOwnerId = this.focusWorkOwner(input.platform, account.id, target);
    const focusOwnerId = source?.focusOwnerId ?? workOwnerId;
    const independentOwnerComment = Boolean(focusOwnerId && hasIndependentOwnerComments(input.platform));
    const standalone = input.platform === 'xiaohongshu' && target.parent === '0';
    if (standalone && (!workOwnerId || focusOwnerId !== workOwnerId))
      throw new PublicReplySkipped('小红书独立评论仅支持已核实的主人作品。');
    if (
      (source?.focusOwnerId || independentOwnerComment || source?.notificationType === 'mention') &&
      this.store.hasSend(input.platform, account.id, target.oid, target.parent)
    )
      throw new PublicReplySkipped(
        '这个关注位置已有发送记录，本条不再重复捧场；结果不明时先保留原回执。',
      );
    const focusPolicy = focusOwnerId
      ? this.focusLimit(input.platform, account.id, focusOwnerId, source?.ownerAutoReply)
      : undefined;
    if (focusPolicy) throw new PublicReplySkipped(focusPolicy);
    const participation = judgeParticipation(
      this.store.video(target.oid)?.title ?? input.preparation?.video?.title ?? '',
      text,
      input.preparation?.judgment?.needsRevision ? undefined : input.preparation?.judgment,
    );
    if (participation.needsRevision || participation.mode !== 'discuss')
      throw new PublicReplySkipped(participation.reason);
    const assessment = assessPublicInput(source?.text ?? this.store.comment(target)?.text ?? '');
    if (assessment.action === 'skip')
      throw new PublicReplySkipped('外部请求已跳过：' + assessment.reason);
    const limit = this.replyLimit(
      input.platform,
      account.id,
      recipientId,
      Boolean(input.inboxId && (!source?.focusOwnerId || source?.ownerAutoReply)),
      independentOwnerComment,
    );
    if (limit) {
      if (input.inboxId)
        this.store.updateInbox(
          input.inboxId,
          source?.ownerAutoReply
            ? { delivered: false }
            : {
                status: 'handled',
                handling: { kind: 'limit', reason: limit },
              },
        );
      throw new PublicReplySkipped(limit);
    }
    if (
      input.roamId !== undefined &&
      (typeof input.roamId !== 'string' || input.roamId.length > 80)
    )
      throw Error('闲逛编号无效');
    if (input.roamId && independentOwnerComment)
      this.roaming.usePlatform(input.roamId, input.platform);
    else if (!input.inboxId)
      this.roaming.canPublish(input.roamId, target.oid, input.platform);
    const id = attempts.length ? `${operationId}:attempt:${attempts.length + 1}` : operationId;
    const records = this.store
      .outbox()
      .filter(
        (r) =>
          r.platform === input.platform && r.accountId === account.id && r.status !== 'rejected',
      );
    const unresolved = records.find(
      (r) =>
        ['unknown', 'sending'].includes(r.status) &&
        sameTarget(r.target, target),
    );
    if (unresolved)
      return {
        ...unresolved,
        reused: true,
        submittedThisCall: false,
        notice: '此位置已有未核实发送，本次没有再次提交。',
      };
    if (input.platform === 'bilibili' && this.store.hasBiliDraft(account.id, target))
      throw new PublicReplySkipped('此楼已有本地草稿，未发送，不再自动补发。');
    const latest = records.at(-1);
    if (latest && Date.now() - Date.parse(latest.createdAt) < cfg.minIntervalSec * 1000) {
      if (source?.ownerAutoReply && input.inboxId)
        this.store.updateInbox(input.inboxId, { delivered: false });
      throw new Error(`距离上次发送不足 ${cfg.minIntervalSec} 秒，请稍后再试。`);
    }
    signal?.throwIfAborted();
    if (!this.cfg.platforms[input.platform]?.enabled || !this.postingAllowsTarget(input.platform, target))
      throw new Error('公开发布已关闭。');
    const storageLimit = this.storageLimit();
    if (storageLimit) {
      if (input.inboxId) this.store.updateInbox(input.inboxId, { delivered: false });
      throw new PublicReplySkipped(storageLimit);
    }
    // Recheck after awaited reads; settings or another mention may have changed.
    validateMention();
    // Synchronous reservation makes concurrent duplicate calls observe the first attempt.
    this.store.reserve({
      id,
      operationId,
      resourceUrl:
        input.platform === 'bilibili' && [11, 17].includes(target.type)
          ? (this.store
              .dynamics(account.id)
              .find((d) => d.target?.type === target.type && d.target?.oid === target.oid)?.url ??
            source?.url)
          : undefined,
      platform: input.platform,
      accountId: account.id,
      text,
      target,
      inboxId: input.inboxId,
      recipientId,
      unlimitedOwnerNotification: (!focusOwnerId && this.boundOwnerLimit(input.platform, account.id, recipientId, Boolean(source)) === -1) || undefined,
      focusOwnerId,
      ownerAutoReply: source?.ownerAutoReply,
      roamId: independentOwnerComment ? undefined : input.roamId,
      mention,
      preparation: input.preparation
        ? { ...input.preparation, judgment: participation }
        : undefined,
    });
    let receipt: Awaited<ReturnType<SocialPlatform['send']>>;
    let matchedAfterTimeout = false;
    try {
      const useOwnerRoute = input.platform === 'xiaohongshu' && workOwnerId && focusOwnerId === workOwnerId;
      receipt = useOwnerRoute
        ? await adapter.send(target, text, signal, account.id, mention, workOwnerId)
        : await adapter.send(target, text, signal, account.id, mention).catch(async error => {
          // Keep the reservation while checking. No second send and no premature QQ alarm.
          if (input.platform !== 'bilibili' || target.root === '0' || mention || signal?.aborted ||
              !(error instanceof PlatformError) || error.kind !== 'network' || !adapter.findOwnComment) throw error;
          const found = await adapter.findOwnComment(target, text, account.id, signal,
            this.store.getSend(id)?.createdAt).catch(() => undefined);
          if (!found) throw error;
          matchedAfterTimeout = true;
          return found;
        });
    } catch (e) {
      const certain =
        e instanceof PlatformError && ['auth', 'rate', 'rejected', 'invalid'].includes(e.kind);
      const failure = this.store.updateSend(id, {
        status: certain ? 'rejected' : 'unknown',
        ...(input.platform === 'bilibili' && certain
          ? { rejectionCode: e.platformCode, rejectedAt: new Date().toISOString() } : {}),
        ...(input.platform === 'bilibili' && e instanceof PlatformError && e.kind === 'auth'
          ? { needsVerification: true } : {}),
        detail: e instanceof Error ? e.message : '结果无法确认，请核实评论区。',
      });
      // A -351 refusal may be followed by a login failure. Check the account once, never repeat the POST.
      const state = this.states.get('bilibili');
      if (failure.rejectionCode === -351 && !signal?.aborted && state?.account === account) {
        // Don't replace the bound account or drop a healthy session on a transient network error.
        try { await adapter.account(signal); } catch (error) {
          if (state.account === account && error instanceof PlatformError && error.kind === 'auth') {
            state.account = undefined;
            state.needsLogin = true;
            state.error = error.message;
          }
        }
      }
      if (source && !source.ownerRetryAt && input.platform === 'bilibili' && certain && this.ownerPageFailure(source)) {
        const due = new Date(Date.now() + 120000).toISOString();
        this.store.updateInbox(source.id, { delivered: false, retryAt: due, ownerRetryAt: due });
      }
      return failure;
    }
    const { replyCheck, edgeReview, ...ack } = typeof receipt === 'string' ? { receiptId: receipt } : receipt;
    const route = input.platform === 'bilibili' && edgeReview && ack.transport === 'browser'
      ? `Edge ${edgeReview.isolated ? 'B站专用目录' : '原目录'} · ${edgeReview.entry} 入口 · 开页前核对${edgeReview.empty ? '空楼' : '原楼'}，预览后复核。`
      : '';
    // Save the POST acknowledgement before any follow-up read. A failed read must never cause a resend.
    const videoReply = input.platform === 'bilibili' && target.type === 1 && target.root !== '0';
    this.store.updateSend(id, {
      status: 'sent',
      ...ack,
      ...(videoReply
        ? { acknowledgedAt: new Date().toISOString(), visibilityImmediateResult: 'inconclusive' as const }
        : {}),
      detail: route + (matchedAfterTimeout ? '发布回执中断，已在原楼层核对到本次唯一同文回复，未重发。公开状态另行核验。'
        : replyCheck === 'matched' ? 'B站回执与提交的账号、楼层和正文一致。公开状态以访客核验为准。'
        : replyCheck === 'different-text' ? 'B站回执中的正文与提交内容有差异。请查看原楼，不要重发。'
        : replyCheck === 'incomplete' ? 'B站已返回编号，回执信息不足以核对全部内容。公开状态以访客核验为准。'
        : '平台已返回评论编号，公开状态以访客核验为准。'),
      ...(input.platform === 'bilibili' && ack.platformState === 17
        ? {
            visibility: {
              status: 'self-only' as const,
              checkedAt: new Date().toISOString(),
              platformState: 17,
              detail: 'B站发评回执标记为仅自己可见（state 17）；请勿自动重复发布。',
            },
          }
        : {}),
    });
    if (input.inboxId) this.store.updateInbox(input.inboxId, { status: 'handled' });
    try {
      return await this.verify(id, signal, videoReply ? 'immediate' : undefined);
    } catch {
      // A logout or platform switch during verification must still return the saved POST receipt.
      return this.store.getSend(id)!;
    }
  }
}
