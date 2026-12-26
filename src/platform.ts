export interface CommentTarget {
  oid: string;
  type: number;
  root: string;
  parent: string;
}
export interface PublicVideo {
  ownerId?: string;
  publishedAt?: number;
  aid: string;
  id: string;
  title: string;
  url: string;
  author?: string;
  description?: string;
  updatedAt: string;
  observation?: string;
  unavailable?: boolean;
}
export interface PublicComment {
  imageCount?: number;
  createdAt?: number;
  authorId?: string;
  author: string;
  text: string;
  target: CommentTarget;
  id: string;
}
export interface FocusMention {
  id: string;
  name: string;
}
export interface ConversationBrief {
  mention?: FocusMention;
  judgment?: import('./judgment.ts').ParticipationJudgment;
  id: string;
  platform: string;
  accountId: string;
  inboxId?: string;
  target: CommentTarget;
  createdAt: string;
  purpose: string;
  draft: string;
  video?: PublicVideo;
  parent?: PublicComment;
  nearby: PublicComment[];
  recentOwn: string[];
  advice: string[];
  guidance: string[];
}
export interface PreparationNote {
  mention?: FocusMention;
  judgment?: import('./judgment.ts').ParticipationJudgment;
  briefId: string;
  purpose: string;
  advice: string[];
  parent?: PublicComment;
  video?: PublicVideo;
}
export interface InboxItem {
  ownerAutoReply?: boolean;
  douyinIntake?: true;
  imageCount?: number;
  id: string;
  platform: string;
  accountId: string;
  authorId: string;
  author: string;
  text: string;
  target: CommentTarget;
  occurredAt: number;
  status: 'pending' | 'handled';
  delivered?: boolean;
  deliveredAt?: string;
  retryAt?: string;
  /** Earliest single re-offer after a verified pre-submit failure on an owner mention. */
  ownerRetryAt?: string;
  notificationType?: 'mention' | 'reply' | 'focus-video' | 'focus-comment';
  focusOwnerId?: string;
  handling?: { kind: 'unsafe' | 'resource' | 'limit' | 'skip'; reason: string };
  url?: string;
}
export interface SendReceipt {
  /** Result of comparing a platform echo with the outbound form. Never proof of public visibility. */
  replyCheck?: 'matched' | 'different-text' | 'incomplete';
  /** Only populated after both Edge checks and a single page submission. No profile paths or secrets. */
  edgeReview?: { entry: 'BV' | 'AV'; empty: boolean; isolated: boolean };
  platformNotice?: string;
  receiptId: string;
  transport?: 'api' | 'browser';
  platformState?: number;
}
export interface VisibilityReport {
  guestCheck?: 'visible' | 'absent' | 'inconclusive';
  status: 'public' | 'self-only' | 'unconfirmed';
  checkedAt: string;
  detail: string;
  platformState?: number;
}
export interface BiliDraft {
  id: string;
  target: CommentTarget;
  text: string;
  createdAt: string;
  title?: string;
  original?: string;
}
export interface SendRecord {
  rejectionCode?: number;
  rejectedAt?: string;
  needsVerification?: true;
  platformNotice?: string;
  unlimitedOwnerNotification?: true;
  resourceUrl?: string;
  mention?: FocusMention;
  ownerAutoReply?: boolean;
  focusOwnerId?: string;
  recipientId?: string;
  id: string;
  operationId?: string;
  platform: string;
  accountId: string;
  text: string;
  target: CommentTarget;
  status: 'sending' | 'sent' | 'unknown' | 'rejected';
  createdAt: string;
  receiptId?: string;
  transport?: 'api' | 'browser';
  platformState?: number;
  visibility?: VisibilityReport;
  /** Receipt time, not the earlier point when the browser job was reserved. */
  acknowledgedAt?: string;
  /** Original guest lookup only. Neither a local echo nor any later check can fill this in. */
  visibilityImmediateResult?: VisibilityReport['guestCheck'];
  visibilityFollowupResult?: VisibilityReport['guestCheck'];
  visibilityLateResult?: VisibilityReport['guestCheck'];
  /** First inconclusive guest check, preserved when taking the one early reread. */
  visibilityInitialCheckAt?: string;
  visibilityFollowupAt?: string;
  visibilityLateCheckAt?: string;
  visibilityInconclusiveAt?: string;
  detail?: string;
  inboxId?: string;
  roamId?: string;
  preparation?: PreparationNote;
}
/** A receipt settles this notification only. It says nothing about public visibility. */
export function isReplyReceipt(item: InboxItem, record: SendRecord) {
  return record.status === 'sent' && !!record.receiptId && record.inboxId === item.id &&
    record.platform === item.platform && record.accountId === item.accountId &&
    record.target.type === item.target.type && record.target.oid === item.target.oid &&
    record.target.root === item.target.root && record.target.parent === item.target.parent;
}
export function hasIndependentOwnerComments(platform: string) {
  return platform === 'bilibili' || platform === 'douyin' || platform === 'xiaohongshu';
}

export function isOwnerCommentRecord(record: Pick<SendRecord, 'platform' | 'focusOwnerId' | 'ownerAutoReply'>) {
  return hasIndependentOwnerComments(record.platform) && Boolean(record.focusOwnerId || record.ownerAutoReply);
}

export interface NotificationPage {
  items: InboxItem[];
  cursor?: { id: string; time: number };
  done: boolean;
}
export interface Account {
  id: string;
  name: string;
}
export interface Video {
  kind?: 'video' | 'images';
  imageCount?: number;
  ownerId?: string;
  publishedAt?: number;
  id: string;
  aid: string;
  cid: string;
  title: string;
  description: string;
  author: string;
  durationSec: number;
  cover: string;
  url: string;
  parts: Array<{ cid: string; title: string; durationSec: number }>;
}
/** Each adapter owns platform-specific authentication, identifiers and HTTP endpoints. */
export interface SocialPlatform {
  readonly id: string;
  readonly paused?: string;
  normalizeTarget(value: unknown): CommentTarget;
  validRecipientId?(value: string): boolean;
  account(signal?: AbortSignal): Promise<Account>;
  search(query: string, page: number, signal?: AbortSignal): Promise<unknown>;
  nextVideo?(seen: string[], signal?: AbortSignal): Promise<Video>;
  resolveCreator?(input: string, signal?: AbortSignal): Promise<Account>;
  creatorVideos?(
    uid: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ items: Array<Omit<PublicVideo, 'updatedAt'>> }>;
  video(id: string, part: number, signal?: AbortSignal): Promise<Video>;
  subtitles(video: Video, signal?: AbortSignal): Promise<unknown>;
  comments(
    target: CommentTarget,
    page: number,
    signal?: AbortSignal,
    cursor?: string,
  ): Promise<unknown>;
  notifications(
    lane: 'reply' | 'at',
    accountId: string,
    cursor?: { id: string; time: number },
    signal?: AbortSignal,
  ): Promise<NotificationPage>;
  send(
    target: CommentTarget,
    text: string,
    signal?: AbortSignal,
    expectedAccountId?: string,
    mention?: FocusMention,
    verifiedWorkOwner?: string,
  ): Promise<string | SendReceipt>;
  findOwnComment?(
    target: CommentTarget,
    text: string,
    accountId: string,
    signal?: AbortSignal,
    createdAt?: string,
  ): Promise<string | undefined>;
  checkVisibility?(
    target: CommentTarget,
    receiptId: string,
    signal?: AbortSignal,
  ): Promise<VisibilityReport>;
  commentImages?(target: CommentTarget, limit: number, signal?: AbortSignal): Promise<Array<{ atSec: number; bytes: Buffer }>>;
  gallery?(video: Video, indices: number[], signal?: AbortSignal): Promise<Array<{ atSec: number; bytes: Buffer }>>;
  frames?(
    video: Video,
    times: number[],
    signal?: AbortSignal,
  ): Promise<Array<{ atSec: number; bytes: Buffer }>>;
  stream?(video: Video, signal?: AbortSignal): Promise<string>;
}
export class PlatformError extends Error {
  constructor(
    message: string,
    readonly kind: 'auth' | 'rate' | 'rejected' | 'network' | 'invalid' = 'invalid',
    readonly platformCode?: number,
  ) {
    super(message);
  }
}

export function describeDelivery(record: SendRecord) {
  const requiresBrowserSession =
    record.platform === 'douyin' ||
    record.transport === 'browser';
  if (record.status === 'sent') {
    if (record.platform === 'bilibili' && record.visibilityInconclusiveAt)
      return {
        state: 'accepted',
        summary: 'B站已受理，最近一次复查未能确认当前可见性。保留上次结果，请勿补发。',
        requiresBrowserSession,
      };
    if (record.visibility?.status === 'public')
      return {
        state: 'public',
        summary: '已在未登录访客列表中读到此评论。',
        requiresBrowserSession,
      };
    if (record.visibility?.status === 'self-only')
      return {
        state: 'self-only',
        summary: '平台已受理，当前核验为仅自己可见；不要重发。',
        requiresBrowserSession,
      };
    return {
      state: 'accepted',
      summary: record.platform === 'bilibili' && record.visibility?.guestCheck === 'absent'
        ? 'B站已受理，访客查完列表没找到这条。原因未明，请勿补发。'
        : '平台已受理，尚未确认访客能否看到，请勿补发。',
      requiresBrowserSession,
    };
  }
  if (record.status === 'unknown')
    return {
      state: 'unknown',
      summary: '发送结果待核实，不能认定失败，也不能换文案或编号重投同一位置。',
      requiresBrowserSession,
    };
  if (record.status === 'sending')
    return { state: 'sending', summary: '操作仍在处理中，不要重复提交。', requiresBrowserSession };
  return {
    state: 'rejected',
    summary: '本次未被受理，见具体原因；不要把它与结果待核实混为一谈。',
    requiresBrowserSession,
  };
}
