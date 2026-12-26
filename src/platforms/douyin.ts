import { BrowserMeter, BrowserQueue } from '../browser-activity.ts';
import { hideOwnedBrowserWindows } from './windows-browser.ts';
import { douyinPageWaitMs, douyinOperationBudgetMs } from '../config.ts';
import { readDouyinMentionNotices, readDouyinSharedCards, readDouyinOwnerMessages, replyDouyinOwner, type DouyinMention } from './douyin-incoming.ts';
import { readDouyinGroup, sendDouyinGroup, type GroupBinding } from './douyin-chat.ts';
import { browserCacheArgs, clearNetworkCache, officialCommentImage, readCommentImages } from '../resources.ts';
import { MAX_VIDEO_FRAMES } from '../resource-policy.ts';
import { OwnerListTimeout, parseFocusAccount } from '../focus.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  chromium,
  type BrowserContext,
  type Page,
  type Response as BrowserResponse,
  type Route,
  type Locator,
} from 'playwright-core';
import {
  PlatformError,
  type Account,
  type CommentTarget,
  type NotificationPage,
  type PublicComment,
  type SendReceipt,
  type SocialPlatform,
  type Video,
  type VisibilityReport,
} from '../platform.ts';
import { findBrowserExecutable } from './bilibili-browser.ts';
import { numericId, parsePlatformJson } from './bilibili.ts';

const ORIGIN = 'https://www.douyin.com';
const PUBLISH_ROUTE = /^https:\/\/www\.douyin\.com\/aweme\/v1\/web\/comment\/publish\/?(?:\?.*)?$/;
const playerUrl = (id: string) => ORIGIN + '/jingxuan?modal_id=' + numericId(id);
// Type 2 is this World's Douyin namespace, not a platform API parameter.
export const DOUYIN_VIDEO_TYPE = 2;
type Json = Record<string, any>;
export const parseDouyinResponse = parsePlatformJson;
const validSecUid = (value: unknown): value is string =>
  typeof value === 'string' && /^MS4w[A-Za-z0-9_.-]{10,200}$/.test(value);
export function douyinVideoId(input: string): string {
  if (/^[1-9]\d{0,23}$/.test(input)) return numericId(input);
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new PlatformError('请提供抖音视频编号或完整 www.douyin.com 视频链接。');
  }
  if (url.origin !== ORIGIN || url.username || url.password)
    throw new PlatformError('仅接受 HTTPS 抖音官网视频链接；短链请先展开。');
  const match = /^\/(?:video|note)\/([1-9]\d{0,23})\/?$/.exec(url.pathname);
  if (match) return match[1];
  if (['/jingxuan', '/'].includes(url.pathname) && url.searchParams.has('modal_id'))
    return numericId(url.searchParams.get('modal_id'));
  throw new PlatformError('链接中没有可确认的抖音视频编号。');
}
export function douyinTarget(raw: unknown): CommentTarget {
  const value = raw as Partial<CommentTarget> | null;
  if (!value || value.type !== DOUYIN_VIDEO_TYPE)
    throw new PlatformError('抖音评论目标须使用 type=2；不能混用B站楼层。');
  const target = {
    oid: numericId(value.oid),
    type: DOUYIN_VIDEO_TYPE,
    root: numericId(value.root ?? '0', true),
    parent: numericId(value.parent ?? '0', true),
  };
  if ((target.root === '0') !== (target.parent === '0'))
    throw new PlatformError('回复须同时提供原楼与目标评论编号。');
  return target;
}
export function douyinImageUrls(v: Json): Array<string | null> {
  return Array.isArray(v.images) ? v.images.slice(0, 100).map((image: Json) => {
    const variants = image?.url_list;
    if (!Array.isArray(variants)) return null;
    for (const value of variants.slice(0, 8)) {
      if (typeof value !== 'string' || value.length > 4000) continue;
      try {
        const url = new URL(value);
        if (url.protocol === 'https:' && !url.port && !url.username && !url.password &&
            /(^|\.)douyinpic\.com$/i.test(url.hostname)) return url.href;
      } catch { /* Ignore invalid or unexpected destinations. */ }
    }
    return null;
  }) : [];
}
export function mapDouyinVideo(v: Json): Video {
  const id = numericId(v.aweme_id);
  const imageCount = Array.isArray(v.images) ? Math.min(v.images.length, 100) : 0;
  const duration = Number(v.video?.duration ?? v.duration) / 1000;
  return {
    id,
    kind: imageCount ? 'images' : 'video',
    ...(imageCount ? { imageCount } : {}),
    aid: id,
    cid: id,
    title: String(v.desc ?? '').slice(0, 200),
    description: String(v.desc ?? '').slice(0, 4000),
    ownerId: validSecUid(v.author?.sec_uid) ? v.author.sec_uid : undefined,
    publishedAt: Number.isFinite(Number(v.create_time)) ? Number(v.create_time) : undefined,
    author: String(v.author?.nickname ?? '').slice(0, 80),
    durationSec: !imageCount && Number.isFinite(duration) ? Math.max(0, duration) : 0,
    cover: '',
    url: ORIGIN + '/video/' + id,
    parts: [],
  };
}
const DOUYIN_COMMENT_IMG = /(?:^|\.)(?:douyinpic\.com|byteimg\.com)$/i;
function douyinCommentPictures(row: Json): string[] {
  const pictures = row.image_list ?? row.images;
  return Array.isArray(pictures) ? pictures.slice(0, 12).flatMap(image => {
    const variants = [image?.origin_url, image?.large_url, image?.thumb_url, image].flatMap(
      entry => Array.isArray(entry?.url_list) ? entry.url_list.slice(0, 8) : [],
    );
    for (const value of variants) {
      const url = officialCommentImage(value, DOUYIN_COMMENT_IMG);
      if (url) return [url];
    }
    return [];
  }) : [];
}
function commentPictureKey(target: CommentTarget) {
  return [target.oid, target.root, target.parent].join(':');
}
export function mapDouyinComment(v: Json, videoId: string, root?: string): PublicComment {
  if ([v.aweme_id, v.item_id].some(value => value != null && String(value) !== videoId))
    throw new PlatformError('评论所属作品与请求不符，已忽略。');
  const id = numericId(v.cid);
  return {
    id,
    createdAt: Number(v.create_time) || undefined,
    authorId: validSecUid(v.user?.sec_uid) ? v.user.sec_uid : numericId(v.user?.uid),
    author: String(v.user?.nickname ?? '').slice(0, 80),
    text: String(v.text ?? '').slice(0, 2000),
    imageCount: douyinCommentPictures(v).length || undefined,
    target: {
      oid: numericId(videoId),
      type: DOUYIN_VIDEO_TYPE,
      root: root
        ? numericId(root)
        : v.reply_id && String(v.reply_id) !== '0'
          ? numericId(v.reply_id)
          : id,
      parent: id,
    },
  };
}
function douyinPublishMismatch(form: URLSearchParams, target: CommentTarget, text: string) {
  if (form.get('aweme_id') !== target.oid) return '作品编号';
  if (
    (form.get('reply_id') || '0') !== target.root ||
    (form.get('reply_to_reply_id') || '0') !== (target.parent === target.root ? '0' : target.parent)
  ) {
    return '回复楼层';
  }
  if (form.get('text') !== text) return '评论正文';
}

export function matchesDouyinPublish(form: URLSearchParams, raw: CommentTarget, text: string) {
  return !douyinPublishMismatch(form, douyinTarget(raw), text);
}
function edgeExecutable(configured: string) {
  if (configured) return findBrowserExecutable(configured);
  const edge =
    process.platform === 'win32'
      ? join(
          process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)',
          'Microsoft/Edge/Application/msedge.exe',
        )
      : process.platform === 'darwin'
        ? '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'
        : '/usr/bin/microsoft-edge';
  return existsSync(edge) ? edge : findBrowserExecutable();
}
interface Capture {
  creators: Map<string, Account & { handle: string }>;
  videos: Map<string, Video>;
  searchEvidence?: { query: string; ids: Set<string> };
  galleryUrls: Map<string, Array<string | null>>;
  commentPictures: Map<string, string[]>;
  rows: PublicComment[];
  pages: Array<{ oid: string; cursor: string; next: string; more: boolean; root: string; empty?: boolean }>;
  self?: Account;
  pending: Set<Promise<void>>;
}
export interface DouyinVerification {
  paused: boolean;
  at: string;
  pageTitle: string;
  browserMode: 'visible' | 'compatible' | 'windowless';
}
export interface DouyinVerificationCheckpoint {
  url: string;
  verification: DouyinVerification;
  ownerNoticeClaimedAt?: string;
}
export interface DouyinFailure {
  at: string;
  stage: string;
  reason: string;
  elapsedMs: number;
  waitSeconds: number;
}
function browserFailureReason(error: unknown) {
  if (error instanceof PlatformError) return error.message;
  const message = error instanceof Error ? error.message : '';
  const network = message.match(/net::(ERR_[A-Z0-9_]{1,80})/);
  if (network)
    return (
      '网页连接失败（' + network[1] + '）；这不是加载等待时间到期。请检查该浏览器的网络与代理状态。'
    );
  if (/ProcessSingleton|profile.*(?:in use|locked)|user data directory.*in use/i.test(message))
    return '登录资料正在被另一个浏览器占用，未自动删除或重置登录资料；请先关闭同一独立登录窗口再试。';
  if (/Target.*closed|browser has been closed|context.*closed/i.test(message))
    return '浏览器页面或进程被关闭；不能仅凭此判断是超时，请核对是否手动关闭或被其他程序终止。';
  if (/EACCES|EPERM|access.*denied/i.test(message))
    return '浏览器启动或文件访问被系统拒绝；请检查程序路径和本机权限，不要关闭安全保护。';
  if (/ENOENT|executable.*(?:doesn.t exist|not found)/i.test(message))
    return '未找到配置的浏览器程序，请在连接选项核对程序路径。';
  if (
    (error instanceof Error && error.name === 'TimeoutError') ||
    /Timeout \d+ms exceeded/.test(message)
  )
    return '页面等待到达上限；慢网络可在连接选项调整加载等待时间。';
  return '网页操作未完成，原因未能分类；请复制最近失败信息反馈，未输出本机路径或登录资料。';
}
/** Only the official page makes requests; this adapter does not forge signatures or bypass verification. */
export class DouyinPlatform implements SocialPlatform {
  readonly id = 'douyin';
  readonly normalizeTarget = douyinTarget;
  readonly validRecipientId = validSecUid; // Use the same public sec_uid in DOM and API modes for the per-person limit.
  private context?: BrowserContext;
  private hiddenPages = new WeakSet<Page>();
  private hiding = new WeakMap<BrowserContext, Promise<void>>();
  private hideFailed = new WeakSet<BrowserContext>();
  private windowHideState: 'off' | 'hidden' | 'failed' = 'off';
  private pageData = new WeakMap<Page, Capture>();
  private commentGuardedPages = new WeakSet<Page>();
  private chatPage?: Page;
  private chatPageLoadedAt = 0;
  private ownerEmojiCatalog?: { account: string; at: number; names: string[] };
  private groupIdentityCache?: { context: BrowserContext; account: Account; at: number };
  private idleTimer?: ReturnType<typeof setTimeout>;
  private queue = new BrowserQueue();
  private meter = new BrowserMeter();
  private chatMeter = new BrowserMeter();
  private chatStage = '';
  private mainPage?: Page;
  private launching?: Promise<BrowserContext>;
  private visitors = 0;
  private pageAt = new WeakMap<Page, number>();
  private closing?: Promise<void>;
  private watchId = 0;
  onOwnerChange?: () => void;

  activity(sample = false) {
    const mode = this.keepOwnerChatWarm() ? '快速私信' : this.releaseAfterTask() ? '节能' : '均衡';
    const info = this.meter.snapshot(this.context, this.operationStage, this.queue.labels(), mode, sample);
    const chat = this.chatMeter.snapshot(undefined, this.chatStage);
    if (info.active) info.concurrent = chat.active;
    else info.active = chat.active;
    info.recent = [...info.recent, ...chat.recent].sort((a,b) =>
      (b.at + b.startup + b.navigation + b.work) - (a.at + a.startup + a.navigation + a.work)).slice(0, 8);
    return info;
  }

  // A DOM change only wakes the regular bound-owner check. No page payload crosses this boundary.
  private watchOwner(page: Page) {
    const token = ++this.watchId;
    if (!this.keepOwnerChatWarm() || !this.onOwnerChange) return;
    void page.evaluate(() => new Promise<boolean>((resolve) => {
      const selector = '[class*="messageMessageBoxmessageBox"]';
      const last = document.querySelectorAll(selector);
      const node = last[last.length - 1];
      if (!node?.parentElement) return resolve(false);
      const observer = new MutationObserver(() => {
        const rows = document.querySelectorAll(selector);
        if (rows.length && rows[rows.length - 1] !== node) {
          observer.disconnect();
          clearTimeout(timeout);
          resolve(true);
        }
      });
      const timeout = setTimeout(() => {
        observer.disconnect();
        resolve(false);
      }, 14000);
      observer.observe(node.parentElement.parentElement ?? node.parentElement, { childList: true, subtree: true });
    })).then(changed => {
      if (changed && token === this.watchId && this.chatPage === page && !this.stopped && this.keepOwnerChatWarm())
        this.onOwnerChange?.();
    }).catch(() => {});
  }
  private allowedRequest?: import('playwright-core').Request;
  private loginOpen = false;
  private loginPage?: Page;
  private loginNavigationFailed = false;
  private lastCacheClear = 0;
  private clearCachePending = false;
  private stopped = false;
  private lastFeedId?: string;
  private feedUrl?: string;
  private operationStage = '准备操作';
  private lastFailure?: DouyinFailure;
  private verification?: DouyinVerification;
  private verificationReturnUrl?: string;
  private requestedPages = new WeakMap<Page, string>();
  private detail = '视频与评论通过独立 Edge 读取。发评需登录并开启权限。';
  constructor(
    private profileDir: string,
    private executable: () => string,
    private background: () => boolean,
    private enabled: () => boolean,
    private posting: () => boolean,
    private cacheMB: () => number = () => 128,
    _groupListening: () => boolean = () => false,
    private releaseAfterTask: () => boolean = () => true,
    private compatibilityWindow: () => boolean = () => false,
    private pageWaitSeconds: () => number = () => 45,
    private hideCompatibilityWindow: () => boolean = () => false,
    private verificationCheckpoint?: {
      load(): DouyinVerificationCheckpoint | undefined;
      save(value?: DouyinVerificationCheckpoint): void;
    },
    private keepOwnerChatWarm: () => boolean = () => false,
  ) {}
  private timeoutMs() {
    return douyinPageWaitMs(this.pageWaitSeconds());
  }
  status() {
    return {
      available: Boolean(edgeExecutable(this.executable())),
      running: Boolean(this.context),
      runtimeState: !this.enabled()
        ? 'disabled'
        : this.loginOpen
          ? 'login'
          : this.context
            ? 'active'
            : 'idle',
      runtimeNote:
        '节能模式用完退出，均衡模式空闲 90 秒退出。快速私信复用消息页。退出后保留登录资料。',
      loginOpen: this.loginOpen,
      loginNavigationFailed: this.loginOpen && this.loginNavigationFailed,
      windowHiding: {
        enabled: this.hideCompatibilityWindow(),
        state: this.windowHideState,
        active: !!this.context && !this.loginOpen && this.windowHideState === 'hidden',
        detail:
          this.windowHideState === 'failed'
            ? '隐藏未成功，已回退屏幕外兼容窗口；可关闭隐藏选项。'
            : undefined,
      },
      browserMode:
        this.loginOpen || !this.background()
          ? 'visible'
          : this.compatibilityWindow()
            ? 'compatible'
            : 'windowless',
      detail: this.detail,
      lastFailure: this.lastFailure ? { ...this.lastFailure } : undefined,
      verification: this.verification ? { ...this.verification } : undefined,
      capabilities: {
        read: true,
        search: true,
        frames: true,
        publish: 'experimental',
        notifications: false,
        visibility: false,
        subtitles: false,
        focus: true,
        feed: true,
      },
    };
  }
  get paused() {
    return this.verification?.paused ? '抖音官网等待人工验证。' : undefined;
  }
  // Reserve before sending. A restart during an uncertain QQ delivery must not replay it.
  claimVerificationNotice(preview = false): boolean {
    if (this.stopped || this.loginOpen || !this.verification?.paused || !this.verificationCheckpoint) return false;
    const saved = this.verificationCheckpoint.load();
    if (!saved?.verification.paused || saved.ownerNoticeClaimedAt || saved.verification.at !== this.verification.at)
      return false;
    if (!preview) this.verificationCheckpoint.save({ ...saved, ownerNoticeClaimedAt: new Date().toISOString() });
    return true;
  }
  // Only explicit local checks or a changed browser mode resume after a challenge.
  resumeVerificationChecks() {
    if (this.verification) this.verification = { ...this.verification, paused: false };
  }
  private verificationUrl(input?: string) {
    try {
      const u = new URL(input ?? ORIGIN + '/jingxuan');
      if (u.origin !== ORIGIN || u.username || u.password) return ORIGIN + '/jingxuan';
      const search = /^\/search\/([^/]{1,1500})$/.exec(u.pathname);
      if (search) {
        const query = decodeURIComponent(search[1]).trim();
        const type = u.searchParams.get('type');
        if (query && query.length <= 120 && !/[\u0000-\u001f]/.test(query) && (type === 'video' || type === 'user'))
          return ORIGIN + '/search/' + encodeURIComponent(query) + '?type=' + type;
      }
      if (u.pathname === '/jingxuan' || u.pathname === '/') {
        const id = u.searchParams.get('modal_id');
        return id && /^[1-9][0-9]{0,29}$/.test(id) ? playerUrl(id) : ORIGIN + u.pathname;
      }
      if (
        /^\/(?:video|note)\/[1-9][0-9]{0,29}\/?$/.test(u.pathname) ||
        /^\/user\/MS4w[A-Za-z0-9_.-]{10,200}\/?$/.test(u.pathname) ||
        u.pathname === '/user/self' ||
        u.pathname === '/im'
      )
        return ORIGIN + u.pathname;
    } catch {}
    return ORIGIN + '/jingxuan';
  }
  reset() {
    this.stopped = false;
    if (this.verification) return;
    const saved = this.verificationCheckpoint?.load();
    if (!saved?.verification?.paused || typeof saved.url !== 'string') return;
    this.verification = { ...saved.verification };
    this.verificationReturnUrl = this.verificationUrl(saved.url);
  }
  private serial<T>(action: () => Promise<T>): Promise<T> {
    return this.queue.enqueue('窗口管理', 5, action);
  }
  private async hideCompatibleContext(context: BrowserContext): Promise<void> {
    if (
      !this.hideCompatibilityWindow() ||
      this.loginOpen ||
      !this.background() ||
      !this.compatibilityWindow() ||
      this.context !== context ||
      this.hideFailed.has(context) ||
      (context.pages().length && context.pages().every((p) => this.hiddenPages.has(p)))
    )
      return;
    const pending = this.hiding.get(context);
    if (pending) {
      await pending;
      return this.hideCompatibleContext(context);
    }
    const work = (async () => {
      try {
        const pages = context.pages();
        await hideOwnedBrowserWindows(context);
        pages.forEach((p) => this.hiddenPages.add(p));
        this.windowHideState = 'hidden';
      } catch {
        if (this.context === context) {
          this.hideFailed.add(context);
          this.windowHideState = 'failed';
        }
      }
    })();
    this.hiding.set(context, work);
    try {
      await work;
    } finally {
      this.hiding.delete(context);
    }
  }
  private async launch(visible = false) {
    if (this.stopped || !this.enabled()) throw new PlatformError('抖音已关闭。', 'rejected');
    if (this.closing) await this.closing;
    if (this.context) return this.context;
    const executablePath = edgeExecutable(this.executable());
    if (!executablePath)
      throw new PlatformError('未找到Edge或Chrome，请在抖音浏览器设置填写程序路径。', 'rejected');
    const compatible = !visible && this.background() && this.compatibilityWindow();
    if (compatible && process.platform !== 'win32')
      throw new PlatformError(
        '兼容窗口模式目前只支持Windows；请关闭兼容模式，使用无窗口后台或普通窗口。',
        'rejected',
      );
    const context = await chromium.launchPersistentContext(this.profileDir, {
      executablePath,
      headless: !visible && this.background() && !compatible,
      chromiumSandbox: true,
      ignoreDefaultArgs: ['--unsafely-disable-devtools-self-xss-warnings'],
      viewport: visible ? null : { width: 1280, height: 900 },
      timeout: 20000,
      args: [
        ...browserCacheArgs(this.cacheMB()),
        ...(compatible
          ? ['--window-position=-32000,-32000', '--window-size=1280,900']
          : process.platform === 'win32'
            ? ['--window-position=100,100']
            : []),
        '--mute-audio',
        '--disable-notifications',
        '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling',
        '--disable-renderer-backgrounding',
        '--disable-backgrounding-occluded-windows',
      ],
    });

    this.context = context;
    context.once('close', () => {
      if (this.context === context) {
        this.context = undefined;
        this.mainPage = undefined;
        this.chatPage = undefined;
        this.feedUrl = undefined;
        this.groupIdentityCache = undefined;
        this.loginOpen = false;
        this.loginPage = undefined;
        this.loginNavigationFailed = false;
      }
    });
    this.windowHideState = 'off';
    if (compatible && this.hideCompatibilityWindow()) {
      await this.hideCompatibleContext(context);
      context.on('page', () => {
        void this.hideCompatibleContext(context);
      });
    }
    if (this.clearCachePending || Date.now() - this.lastCacheClear > 86400000) {
      try {
        await clearNetworkCache(context);
        this.lastCacheClear = Date.now();
        this.clearCachePending = false;
      } catch {}
    }
    // Cache initialization may create the first blank tab in a new context.
    this.mainPage = context.pages()[0];
    return context;
  }
  private async guardCommentPage(page: Page) {
    if (this.commentGuardedPages.has(page)) return;
    await page.route('**/aweme/v1/web/comment/**', (route) =>
      route.request().method() === 'GET' || this.allowedRequest === route.request()
        ? route.fallback()
        : route.abort(),
    );
    this.commentGuardedPages.add(page);
  }
  private capture(page: Page): Capture {
    const data: Capture = {
      creators: new Map(),
      videos: new Map(),
      galleryUrls: new Map(),
      commentPictures: new Map(),
      rows: [],
      pages: [],
      pending: new Set(),
    };
    page.on('response', (response) => {
      const url = new URL(response.url());
      if (
        url.origin !== ORIGIN ||
        !url.pathname.startsWith('/aweme/v1/web/') ||
        !/\/(?:feed|detail|aweme\/post|comment\/list|search)\/|\/user\/profile\/self\//.test(
          url.pathname,
        )
      )
        return;
      const pending = this.consume(response, url, data)
        .catch(() => {})
        .finally(() => data.pending.delete(pending));
      data.pending.add(pending);
    });
    return data;
  }
  private async consume(response: BrowserResponse, url: URL, data: Capture) {
    if (!response.ok() || Number(response.headers()['content-length'] || 0) > 3_000_000) return;
    const navigation = data.pending;
    const raw = await response.text();
    if (navigation !== data.pending || raw.length > 3_000_000) return;
    const json = parseDouyinResponse(raw);
    if (json.status_code !== undefined && Number(json.status_code) !== 0) return;
    if (url.pathname.includes('/search/') && Array.isArray(json.user_list)) {
      for (const row of json.user_list.slice(0, 50)) {
        const user = row?.user_info;
        const handle =
          typeof user?.unique_id === 'string' && user.unique_id ? user.unique_id : user?.short_id;
        if (
          validSecUid(user?.sec_uid) &&
          typeof handle === 'string' &&
          handle.length <= 80 &&
          typeof user.nickname === 'string'
        )
          data.creators.set(user.sec_uid, {
            id: user.sec_uid,
            name: user.nickname.slice(0, 80),
            handle,
          });
      }
    }
    if (url.pathname.includes('/user/profile/self/')) {
      const user = json.user;
      if (user?.uid && user.nickname)
        data.self = {
          id: validSecUid(user.sec_uid) ? user.sec_uid : numericId(user.uid),
          name: String(user.nickname).slice(0, 80),
        };
      return;
    }
    const videos = [
      ...(json.aweme_detail ? [json.aweme_detail] : []),
      ...(Array.isArray(json.aweme_list) ? json.aweme_list : []),
      ...(Array.isArray(json.data)
        ? json.data.flatMap((x: Json) =>
            x.aweme_info ? [x.aweme_info] : Array.isArray(x.items) ? x.items : [],
          )
        : []),
    ];
    for (const rawVideo of videos.slice(0, 40)) {
      try {
        const v = mapDouyinVideo(rawVideo);
        data.videos.set(v.id, v);
        const query = url.searchParams.get('keyword');
        if (query && url.pathname.includes('/search/')) {
          if (data.searchEvidence?.query !== query) data.searchEvidence = { query, ids: new Set() };
          data.searchEvidence.ids.add(v.id);
        }
        if (v.kind === 'images') data.galleryUrls.set(v.id, douyinImageUrls(rawVideo));
      } catch {
        /* Unrecognized records have no usable target. */
      }
    }
    if (!url.pathname.includes('/comment/list/')) return;
    const id = url.searchParams.get('aweme_id') || url.searchParams.get('item_id');
    const root = url.searchParams.get('comment_id') || undefined;
    const pageId = id || (root ? data.rows.find((c) => c.id === root)?.target.oid : undefined);
    if (!pageId || [url.searchParams.get('item_id'), json.aweme_id, json.item_id]
      .some(value => value != null && String(value) !== pageId)) return;
    if (root && data.rows.some(c => c.id === root && c.target.oid !== pageId)) return;
    const pendingRows: Array<{ row: Json; root?: string }> = (
      Array.isArray(json.comments) ? json.comments : []
    )
      .slice(0, 60)
      .map((row: Json) => ({ row, root }));
    for (let index = 0; index < pendingRows.length && index < 180; index++) {
      try {
        const entry = pendingRows[index],
          c = mapDouyinComment(entry.row, pageId, entry.root);
        const pictures = douyinCommentPictures(entry.row);
        if (pictures.length) data.commentPictures.set(commentPictureKey(c.target), pictures);
        const old = data.rows.findIndex((r) => r.id === c.id);
        if (old < 0) data.rows.push(c);
        else data.rows[old] = c;
        if (Array.isArray(entry.row.reply_comment))
          for (const row of entry.row.reply_comment.slice(0, 60))
            if (pendingRows.length < 180) pendingRows.push({ row, root: c.target.root });
      } catch {
        /* Unrecognized IDs are never guessed or rounded. */
      }
    }
    data.rows = data.rows.slice(-180);
    data.pages.push({
      oid: pageId,
      cursor: url.searchParams.get('cursor') || '0',
      next: String(json.cursor ?? ''),
      more: Boolean(Number(json.has_more)),
      root: root || '0',
      empty: Number(json.status_code) === 0 && Number(json.has_more) === 0 &&
        Number(json.total ?? 0) === 0 && Array.isArray(json.comments) && json.comments.length === 0,
    });
  }
  private async checkPageBlock(page: Page) {
    const title = (await page.title()).trim();
    const matched = title.match(/^(验证码中间页|安全验证|验证中心)(?:$|\s|[-—|])/);
    if (matched) {
      this.verification = {
        paused: true,
        at: new Date().toISOString(),
        pageTitle: matched[1],
        browserMode: this.status().browserMode as DouyinVerification['browserMode'],
      };
      this.verificationReturnUrl = this.verificationUrl(this.requestedPages.get(page));
      const claimed = this.verificationCheckpoint?.load()?.ownerNoticeClaimedAt;
      this.verificationCheckpoint?.save({
        verification: this.verification, url: this.verificationReturnUrl,
        ...(claimed ? { ownerNoticeClaimedAt: claimed } : {}),
      });
      throw new PlatformError(
        '抖音页面要求人工验证，同类自动访问已暂停；这不代表账号掉线。请在小鲸鱼爱冲浪“配置 → 抖音”点击“处理人工验证”，完成官网提示后点击“完成登录并检查后台”。若可见窗口没有验证而后台仍被拦，可在连接选项主动选择兼容窗口模式，再检查推荐流；登录成功不能保证后台可用，不要反复重试或承诺已经恢复。',
        'auth',
      );
    }
  }
  private async settle(
    page: Page,
    data: Capture,
    ready: () => boolean | Promise<boolean>,
    ms = 6500,
  ) {
    const until = Date.now() + ms;
    while (!(await ready()) && Date.now() < until && !page.isClosed()) {
      await this.checkPageBlock(page);
      // A feed or recommendation response may still be streaming long after
      // the requested work is ready. Never wait for all unrelated bodies.
      await Promise.race([page.waitForTimeout(150), ...data.pending]);
    }
  }
  private async dismiss(page: Page) {
    const close = page.locator('#douyin_login_comp_flat_panel .YoNA2Hyj');
    if (await close.isVisible().catch(() => false))
      await close.click({ timeout: 1500 }).catch(() => {});
    const tip = page.getByRole('button', { name: '我知道了', exact: true });
    if (await tip.isVisible().catch(() => false))
      await tip.click({ timeout: 1500 }).catch(() => {});
  }
  private async visit<T>(
    label: string, rank: number,
    url: string,
    action: (page: Page, data: Capture) => Promise<T>,
    signal?: AbortSignal,
    visible = false,
    budgetMs = douyinOperationBudgetMs(this.pageWaitSeconds()),
    kind: 'main' | 'chat' | 'send' = 'main',
  ): Promise<T> {
    const queuedAt = Date.now();
    const cancelled = () => {
      const reason = signal?.reason?.name === 'TimeoutError'
        ? '本次任务达到上游等待上限，已停止。'
        : '本次任务被上游取消；这不是网页加载等待时间到期。';
      this.lastFailure = { at: new Date().toISOString(), stage: '排队', reason,
        elapsedMs: Date.now() - queuedAt, waitSeconds: this.timeoutMs() / 1000 };
      return new PlatformError(reason, 'network');
    };
    return this.queue.enqueue(label, rank, async (wait) => {
      const started = Date.now();
      this.visitors++;
      const chat = kind === 'chat', meter = chat ? this.chatMeter : this.meter;
      const stage = (name: string) => {
        if (chat) this.chatStage = name;
        else this.operationStage = name;
      };
      meter.start(label, wait, !!this.context && !this.closing && !this.launching);
      let success = false;
      if (kind === 'chat') this.watchId++;
      const budget = AbortSignal.timeout(budgetMs),
        combined = signal ? AbortSignal.any([signal, budget]) : budget;
      let ctx: BrowserContext | undefined, p: Page | undefined;
      const abort = () => {
        // Cancel only the current tab. A conversation may still be using this context.
        void p?.close().catch(() => {});
      };
      combined.addEventListener('abort', abort, { once: true });
      stage('启动浏览器');
      try {
        combined.throwIfAborted();
        if (this.loginOpen)
          throw new PlatformError(
            '专用 Edge 正在等待你操作，完成后在配置页点“完成登录并检查后台”。',
            'auth',
          );
        if (this.verification?.paused)
          throw new PlatformError(
            '抖音人工验证仍在等待处理，未重新启动浏览器；请在配置页处理验证并检查后台后再继续。',
            'auth',
          );
        if (this.idleTimer) clearTimeout(this.idleTimer);
        this.launching ??= this.launch(visible).finally(() => { this.launching = undefined; });
        ctx = await this.launching;
        combined.throwIfAborted();
        meter.ready();
        stage('创建页面');
        if (kind === 'chat') {
          if (!this.chatPage || this.chatPage.isClosed()) {
            this.chatPage = await ctx.newPage();
            this.chatPageLoadedAt = 0;
            await this.chatPage.route('**/*', route => {
              const request = route.request(), kind = request.resourceType();
              const recommendationMedia = kind === 'media' || (kind === 'image' && !/\/obj\/|emoji|emoticon|sticker/i.test(request.url()));
              return this.keepOwnerChatWarm() && recommendationMedia ? route.abort() : route.fallback();
            });
          }
          p = this.chatPage;
          if (!this.background()) await p.bringToFront();
        } else {
          if (kind === 'send') p = await ctx.newPage();
          else {
            if (!this.mainPage || this.mainPage.isClosed()) this.mainPage = await ctx.newPage();
            p = this.mainPage;
          }
          await this.guardCommentPage(p);
        }
        combined.throwIfAborted();
        await this.hideCompatibleContext(ctx);
        const warmChat = kind === 'chat' && this.keepOwnerChatWarm();
        const destination = warmChat ? ORIGIN + '/user/self?showTab=post' : url;
        this.requestedPages.set(p, destination);
        p.setDefaultTimeout(this.timeoutMs());
        let data = this.pageData.get(p);
        if (!data) {
          data = this.capture(p);
          this.pageData.set(p, data);
        }
        stage('打开网页');
        const recheckingOriginal = kind === 'main' && this.verificationReturnUrl === this.verificationUrl(url);
        const current = new URL(p.url());
        const onWarmChat = warmChat && current.origin === ORIGIN && current.pathname === '/user/self';
        const refreshWarm = warmChat && Date.now() - this.chatPageLoadedAt >= 35000;
        const expired = kind === 'main' && Date.now() - (this.pageAt.get(p) ?? 0) >= 30000;
        if (expired || (!onWarmChat && p.url() !== destination) || refreshWarm || url === ORIGIN + '/user/self' || recheckingOriginal) {
          data.searchEvidence = undefined;
          data.creators.clear();
          data.videos.clear();
          data.galleryUrls.clear();
          data.commentPictures.clear();
          data.rows = [];
          data.pages = [];
          data.pending = new Set();
          data.self = undefined;
          await p.goto(destination, { waitUntil: 'domcontentloaded', timeout: this.timeoutMs() });
          this.pageAt.set(p, Date.now());
          if (kind === 'chat') this.chatPageLoadedAt = Date.now();
        }
        if (new URL(p.url()).origin !== ORIGIN)
          throw new PlatformError('官网跳转到了未支持的地址，停止本次操作。', 'rejected');
        await this.checkPageBlock(p);
        meter.navigated();
        stage(label);
        const result = await action(p, data);
        combined.throwIfAborted();
        if (kind === 'main' && this.verificationReturnUrl === this.verificationUrl(url)) {
          this.verificationCheckpoint?.save();
          this.verification = undefined;
          this.verificationReturnUrl = undefined;
        }
        success = true;
        return result;
      } catch (error) {
        this.detail = combined.aborted
          ? signal?.aborted
            ? signal.reason?.name === 'TimeoutError'
              ? '本次任务达到上游等待上限，已停止。'
              : '本次任务被上游取消；这不是网页加载等待时间到期。'
            : label === '读取评论'
              ? '抖音读取评论达到 ' + budgetMs / 1000 + ' 秒上限，停在「' + this.operationStage + '」。'
              : '本次操作达到总等待上限，已停止；不会无限等待。'
          : browserFailureReason(error);
        this.lastFailure = {
          at: new Date().toISOString(),
          stage: chat ? this.chatStage : this.operationStage,
          reason: this.detail,
          elapsedMs: Math.max(0, Date.now() - started),
          waitSeconds: this.timeoutMs() / 1000,
        };
        if (!combined.aborted && error instanceof PlatformError) throw error;
        throw new PlatformError(this.detail, 'network');
      } finally {
        combined.removeEventListener('abort', abort);
        const warm = this.keepOwnerChatWarm() && Boolean(this.chatPage && !this.chatPage.isClosed());
        if (p && !p.isClosed()) {
          if (kind === 'send' || combined.aborted || (this.releaseAfterTask() && !(warm && chat)))
            await p.close().catch(() => {});
          else
            await p.locator('video,audio').evaluateAll(nodes => nodes.forEach(node =>
              (node as HTMLMediaElement).pause())).catch(() => {});
        }
        this.visitors--;
        if (ctx && !this.visitors && this.context === ctx) {
          if ((this.releaseAfterTask() && !warm) || combined.aborted || this.stopped || !this.enabled() || this.paused) {
            this.closing = ctx.close().catch(() => {}).finally(() => { this.closing = undefined; });
            await this.closing;
          } else {
            const ownedContext = ctx;
            this.idleTimer = setTimeout(() => {
              if (this.context === ownedContext && !this.loginOpen)
                this.closing = ownedContext.close().catch(() => {}).finally(() => { this.closing = undefined; });
            }, warm ? 35000 : 90000);
            this.idleTimer.unref();
          }
        }
        meter.finish(success, chat ? this.chatStage : this.operationStage);
      }
    }, signal, cancelled, kind === 'main' ? 'read' : kind === 'chat' ? 'chat' : 'exclusive');
  }
  async openLogin() {
    return this.serial(async () => {
      let p = this.loginOpen ? this.loginPage : undefined;
      if (p && !p.isClosed()) {
        await p.bringToFront();
        if (!this.loginNavigationFailed || p.url().startsWith('https://')) {
          this.loginNavigationFailed = false;
          return { detail: '已切回专用 Edge 窗口。请在官网处理登录或验证，完成后回配置页检查后台。' };
        }
      } else {
        if (this.idleTimer) clearTimeout(this.idleTimer);
        if (this.context) await this.context.close();
        const ctx = await this.launch(true);
        p = ctx.pages()[0] ?? await ctx.newPage();
        this.loginPage = p;
        this.loginOpen = true;
        await p.bringToFront();
      }
      try {
        await p.goto(this.verificationReturnUrl ?? ORIGIN + '/jingxuan', {
          waitUntil: 'domcontentloaded',
          timeout: 22000,
        });
        this.loginNavigationFailed = false;
        const login = p.getByRole('button', { name: '登录', exact: true });
        if (!this.verification && (await login.isVisible().catch(() => false)))
          await login.click({ timeout: 5000 }).catch(() => {});
        this.detail = this.verification
          ? '已打开上次受阻的页面。已登录无需重复扫码；若有官网验证请手动完成。若此窗口没有验证提示，也请回配置页点击“完成登录并检查后台”，以实际读取结果判断是否恢复。'
          : '已打开专用Edge；未登录时在其中扫码，已登录则无需重复扫码。完成后回配置页点击“完成登录并检查后台”。';
        return { detail: this.detail };
      } catch {
        // A failed request rejects before Chromium commits its error document.
        // Let that navigation settle so it cannot interrupt a user's immediate retry.
        if (p.url() === 'about:blank' && !p.isClosed())
          await p.waitForURL(url => url.href !== 'about:blank', { waitUntil: 'commit', timeout: 1000 }).catch(() => {});
        if (p.isClosed()) throw new PlatformError('专用 Edge 窗口已关闭，可以从配置页重新打开。', 'network');
        this.loginNavigationFailed = !p.url().startsWith('https://');
        if (!this.loginNavigationFailed) {
          this.detail = '专用 Edge 已打开，官网仍可能在加载。请在窗口里检查，完成后回配置页检查后台。';
          return { detail: this.detail };
        }
        this.detail = '专用 Edge 窗口已打开，但抖音官网加载失败。可以在 Edge 刷新网页，或回配置页再点一次重试。';
        return { detail: this.detail, navigationFailed: true };
      }
    });
  }
  async closeLogin() {
    await this.serial(async () => {
      this.loginOpen = false;
      await this.context?.close();
    });
  }
  private async pageSelf(p: Page): Promise<Account | undefined> {
    // /user/self may be server-rendered without making a profile API request.
    // Its official canonical profile link and visible nickname identify this signed-in account.
    if (
      await p
        .getByRole('button', { name: '登录', exact: true })
        .isVisible()
        .catch(() => false)
    )
      return;
    if (!(await p.locator('link[rel=canonical]').count())) return;
    const raw = await p
      .locator('link[rel="canonical"]')
      .getAttribute('href')
      .catch(() => null);
    if (!raw) return;
    let canonical: URL;
    try {
      canonical = new URL(raw);
    } catch {
      return;
    }
    const id = canonical.pathname.match(/^\/user\/(MS4w[A-Za-z0-9_.-]+)\/?$/)?.[1];
    if (canonical.origin !== ORIGIN || !validSecUid(id)) return;
    const current = new URL(p.url());
    if (current.origin !== ORIGIN || !['/user/self', canonical.pathname].includes(current.pathname))
      return;
    const names = await p.locator('h1').allTextContents();
    if (names.length !== 1 || !names[0].trim()) return;
    return { id, name: names[0].trim().slice(0, 80) };
  }
  private async selfReady(p: Page, data: Capture) {
    data.self = (await this.pageSelf(p)) ?? data.self;
    return Boolean(data.self);
  }
  private async groupIdentity(page: Page, force = false, maxAgeMs = 120000): Promise<Account> {
    const ctx = page.context(),
      cached = this.groupIdentityCache;
    if (!force && cached?.context === ctx && Date.now() - cached.at < maxAgeMs) return cached.account;
    const check = await ctx.newPage(),
      identity = this.capture(check);
    const cancel = () => { void check.close().catch(() => {}); };
    page.once('close', cancel);
    try {
      if (page.isClosed()) throw new PlatformError('会话页面已关闭，停止核对账号。', 'network');
      await check.goto(ORIGIN + '/user/self', { waitUntil: 'domcontentloaded', timeout: Math.min(25000, this.timeoutMs()) });
      await this.settle(
        check,
        identity,
        async () => {
          await this.selfReady(check, identity);
          return !!identity.self && validSecUid(identity.self.id);
        },
        Math.min(30000, this.timeoutMs()),
      );
      if (!identity.self || !validSecUid(identity.self.id))
        throw new PlatformError('抖音群聊尚未核实当前Bot账号，先保留消息稍后再查。', 'auth');
      this.groupIdentityCache = { context: ctx, account: identity.self, at: Date.now() };
      return identity.self;
    } finally {
      page.off('close', cancel);
      await check.close().catch(() => {});
      if (!this.background()) await page.bringToFront();
    }
  }

  async incomingMentions(accountId: string, signal?: AbortSignal) {
    return this.visit('查看提及', 3, ORIGIN + '/jingxuan', async p => {
      if ((await this.groupIdentity(p)).id !== accountId)
        throw new PlatformError('抖音当前账号和已连接账号不同，停止接收提及。', 'auth');
      await this.dismiss(p);
      return readDouyinMentionNotices(p);
    }, signal);
  }

  async incomingShares(accountId: string, peer: string, signal?: AbortSignal) {
    return this.visit('主人分享', 4, ORIGIN + '/jingxuan', async p => {
      if ((await this.groupIdentity(p)).id !== accountId)
        throw new PlatformError('抖音当前账号和已连接账号不同，停止接收分享。', 'auth');
      await this.dismiss(p);
      return readDouyinSharedCards(p, peer);
    }, signal, false, 75000, 'chat');
  }

  async incomingOwnerChat(account: string, peer: string, signal?: AbortSignal) {
    return this.visit('主人私信', 4, ORIGIN + '/jingxuan', async p => {
      if ((await this.groupIdentity(p)).id !== account)
        throw new PlatformError('抖音当前账号与主人私信绑定不符。', 'auth');
      await this.dismiss(p);
      this.chatStage = '打开主人私信会话';
      try {
        const previous = this.ownerEmojiCatalog;
        const refresh = previous?.account !== account || Date.now() - previous.at > 15 * 60000;
        const chat = await readDouyinOwnerMessages(p, peer, refresh);
        this.watchOwner(p);
        if (refresh || chat.emojiCatalog?.length)
          this.ownerEmojiCatalog = { account, at: Date.now(), names: chat.emojiCatalog ?? [] };
        return { ...chat, emojiCatalog: this.ownerEmojiCatalog?.account === account ? this.ownerEmojiCatalog.names : [] };
      } catch (error) {
        const detail = error instanceof Error ? error.message.split('\n')[0] : '网页未就绪';
        throw new PlatformError('暂时读不到主人私信：' + detail, 'network');
      }
    }, signal, false, 75000, 'chat');
  }

  async sendOwnerChat(binding: {
    account: string; peer: string; conversation: string; messageId: string;
  }, draft: string, reserve: () => void, signal?: AbortSignal) {
    return this.visit('回复主人', 4, ORIGIN + '/jingxuan', async p => {
      if ((await this.groupIdentity(p, false, 25000)).id !== binding.account)
        throw new PlatformError('抖音登录账号已变化，未发送。', 'auth');
      await this.dismiss(p);
      this.chatStage = '在主人私信会话核对并提交';
      try {
        return await replyDouyinOwner(p, binding, draft, reserve,
          this.ownerEmojiCatalog?.account === binding.account ? this.ownerEmojiCatalog.names : undefined);
      } catch (error) {
        throw new PlatformError('主人私信未提交：' + (error instanceof Error ? error.message.split('\n')[0] : '网页未就绪'), 'network');
      }
    }, signal, false, 75000, 'chat');
  }

  async incomingComment(notice: DouyinMention, signal?: AbortSignal): Promise<PublicComment | undefined> {
    return this.visit('定位提及', 3, playerUrl(notice.oid), async (p, data) => {
      await this.commentArea(p, data, notice.oid);
      const find = () => data.rows.find(c => c.id === notice.cid && c.target.oid === notice.oid &&
        c.target.parent === notice.cid && c.authorId === notice.sender);
      for (let page = 0; page < 2 && !find(); page++)
        if (!(await this.scrollComments(p, data, notice.oid, 3000))) break;
      return find();
    }, signal);
  }

  async readGroup(binding: GroupBinding, signal?: AbortSignal) {
    return this.visit('读取群聊', 1,
      ORIGIN + '/jingxuan',
      async (p) => {
        const account = await this.groupIdentity(p);
        if (binding.accountId && account.id !== binding.accountId)
          throw new PlatformError('抖音登录账号已改变，群聊停止发送。', 'rejected');
        try {
          return await readDouyinGroup(p, binding, account.id);
        } catch (e) {
          throw new PlatformError(
            '群消息读取暂未完成：' + (e instanceof Error ? e.message.split('\n')[0] : '页面未就绪'),
            'network',
          );
        }
      },
      signal,
      false,
      75000,
      'chat',
    );
  }
  async sendGroup(binding: GroupBinding, draft: string, signal?: AbortSignal) {
    let stage = '核对账号',
      attempted = false;
    try {
      return await this.visit('发送群聊', 2,
        ORIGIN + '/jingxuan',
        async (p) => {
          try {
            const account = await this.groupIdentity(p, true);
            if (!binding.accountId || account.id !== binding.accountId)
              throw new PlatformError('抖音群发送账号与绑定不同。', 'rejected');
            return await sendDouyinGroup(p, binding, account.id, draft, (next) => {
              stage = next;
              if (next === '提交群消息') attempted = true;
            });
          } catch (e) {
            throw new PlatformError(
              stage + '：' + (e instanceof Error ? e.message.split('\n')[0] : '页面未就绪'),
              'network',
            );
          }
        },
        signal,
        false,
        75000,
        'chat',
      );
    } catch (e) {
      return {
        status: attempted ? ('unknown' as const) : ('not_submitted' as const),
        detail: stage + ' · ' + (e instanceof Error ? e.message : '群页面未就绪'),
      };
    }
  }
  async account(signal?: AbortSignal): Promise<Account> {
    return this.visit('核对账号', 3,
      ORIGIN + '/user/self',
      async (p, data) => {
        await this.settle(p, data, () => this.selfReady(p, data), this.timeoutMs());
        if (!data.self)
          throw new PlatformError(
            '尚未确认抖音登录账号；请在配置页打开独立Edge登录。浏览公开内容不需要先登录。',
            'auth',
          );
        this.detail = '已核对抖音账号：' + data.self.name;
        return data.self;
      },
      signal,
    );
  }
  async checkPendingVideoSearch(signal?: AbortSignal) {
    const url = this.verificationReturnUrl && new URL(this.verificationReturnUrl);
    if (!url || !url.pathname.startsWith('/search/') || url.searchParams.get('type') !== 'video') return false;
    await this.search(decodeURIComponent(url.pathname.slice('/search/'.length)), 1, signal);
    return true;
  }

  async search(query: string, page = 1, signal?: AbortSignal) {
    if (!query.trim() || query.length > 120) throw new PlatformError('检索词应为1–120字。');
    if (page !== 1) throw new PlatformError('抖音搜索目前支持读取首屏。');
    return this.visit('搜索作品', 0,
      ORIGIN + '/search/' + encodeURIComponent(query) + '?type=video',
      async (p, data) => {
        await this.dismiss(p);
        const checking = this.verificationReturnUrl === ORIGIN + '/search/' + encodeURIComponent(query) + '?type=video';
        const found = () => data.searchEvidence?.query === query && data.searchEvidence.ids.size > 0;
        await this.settle(p, data, () => checking ? found() : data.videos.size > 0);
        if (checking && !found()) {
          await this.checkPageBlock(p);
          throw new PlatformError('原搜索页尚未读到这个关键词的视频结果，保留原验证记录。', 'network');
        }
        const items = [...data.videos.values()].filter(v => !checking || data.searchEvidence?.ids.has(v.id)).slice(0, 10);
        this.detail = items.length
          ? '已读取抖音搜索结果。'
          : '搜索结果未提供可核实的视频编号；可能需要登录或完成网页验证。';
        return { page: 1, items, limited: true, reason: this.detail, externalContent: true };
      },
      signal,
    );
  }
  async resolveCreator(input: string, signal?: AbortSignal): Promise<Account> {
    const parsed = parseFocusAccount(input, 'douyin');
    if (parsed.uid) return { id: parsed.uid, name: '抖音主人' };
    return this.visit('查找主人', 3,
      ORIGIN + '/search/' + encodeURIComponent(parsed.name!) + '?type=user',
      async (p, data) => {
        await this.dismiss(p);
        const domCandidates = async () =>
          p.locator('a[href*="/user/MS4w"]').evaluateAll((anchors, handle) => {
            const found = new Map<string, string>();
            for (const anchor of anchors) {
              const a = anchor as HTMLAnchorElement;
              const u = new URL(a.href),
                id = u.pathname.match(/^\/user\/(MS4w[A-Za-z0-9_.-]{10,200})\/?$/)?.[1];
              if (u.origin !== 'https://www.douyin.com' || !id) continue;
              let node: HTMLElement | null = a;
              for (let n = 0; n < 5 && node; n++, node = node.parentElement) {
                const text = node.innerText;
                const actual = text.match(/抖音号[：:]\s*([^\s]+)/)?.[1];
                if (actual === handle) {
                  found.set(id, a.innerText.trim().slice(0, 80) || handle);
                  break;
                }
              }
            }
            return [...found].map(([id, name]) => ({ id, name }));
          }, parsed.name!);
        const candidates = async () => {
          const accounts = [...data.creators.values()]
            .filter((c) => c.handle === parsed.name)
            .map(({ id, name }) => ({ id, name }));
          return [
            ...new Map([...(await domCandidates()), ...accounts].map((c) => [c.id, c])).values(),
          ];
        };
        await this.settle(p, data, async () => (await candidates()).length > 0, 10000);
        const matched = await candidates();
        if (matched.length !== 1)
          throw new PlatformError(
            '没有唯一核对到这个抖音号；请改填主人完整用户主页链接，不会按同名账号猜测。',
          );
        return matched[0];
      },
      signal,
    );
  }
  async creatorVideos(owner: string, limit: number, signal?: AbortSignal) {
    if (!validSecUid(owner)) throw new PlatformError('抖音关注需要已经核实的用户主页身份。');
    const count = Math.max(1, Math.min(30, Math.trunc(limit)));
    return this.visit('主人作品', 3,
      ORIGIN + '/user/' + owner,
      async (p, data) => {
        await this.dismiss(p);
        this.operationStage = '等待主人作品列表';
        const owned = () =>
          [...data.videos.values()]
            .filter((v) => v.ownerId === owner)
            .sort((a, b) => (b.publishedAt ?? 0) - (a.publishedAt ?? 0));
        const fromPage = () =>
          p.evaluate(
            ({ owner, count }) => {
              const canonical =
                document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href;
              if (
                !canonical ||
                new URL(canonical).origin !== 'https://www.douyin.com' ||
                new URL(canonical).pathname.replace(/\/$/, '') !== '/user/' + owner
              )
                return [];
              const author = document.querySelector('h1')?.textContent?.trim().slice(0, 80) ?? '';
              const items = new Map<
                string,
                {
                  id: string;
                  aid: string;
                  title: string;
                  url: string;
                  ownerId: string;
                  author: string;
                }
              >();
              for (const a of document.querySelectorAll<HTMLAnchorElement>(
                '[data-e2e="user-post-list"] a[href], [data-e2e="user-post-item"] a[href], a[data-e2e="user-post-item"][href]',
              )) {
                const u = new URL(a.href),
                  id = u.pathname.match(/^\/(?:video|note)\/(\d+)\/?$/)?.[1];
                const title = (
                  a.getAttribute('title') ||
                  a.querySelector('img')?.getAttribute('alt') ||
                  a.textContent ||
                  ''
                ).trim();
                if (u.origin === 'https://www.douyin.com' && id && title)
                  items.set(id, {
                    id,
                    aid: id,
                    title: title.slice(0, 200),
                    url: u.origin + u.pathname,
                    ownerId: owner,
                    author,
                  });
              }
              return [...items.values()].slice(0, count);
            },
            { owner, count },
          );
        await this.settle(
          p,
          data,
          async () => owned().length > 0 || (await fromPage()).length > 0,
          this.timeoutMs(),
        );
        const items = owned().length ? owned().slice(0, count) : await fromPage();
        if (!items.length) {
          await this.checkPageBlock(p);
          const current = new URL(p.url());
          if (current.origin === ORIGIN && current.pathname.replace(/\/$/, '') === '/user/' + owner)
            throw new OwnerListTimeout(this.timeoutMs() / 1000);
          throw new PlatformError('抖音已离开绑定的主人主页，未继续读取作品和评论，已有记录保留。', 'network');
        }
        return { items };
      },
      signal,
    );
  }
  async nextVideo(seen: string[] = [], signal?: AbortSignal): Promise<Video> {
    return this.visit('浏览推荐', 0,
      this.feedUrl ?? ORIGIN + '/jingxuan',
      async (p, data) => {
        await this.dismiss(p);
        const exclude = new Set([...seen, ...(this.lastFeedId ? [this.lastFeedId] : [])]);
        const hasPlayer = await p.locator('video').evaluateAll((vs) =>
          vs.some((v) => {
            const r = v.getBoundingClientRect();
            return r.width >= 160 && r.height >= 90 && r.top < innerHeight && r.bottom > 0;
          }),
        );
        if (!this.feedUrl || !hasPlayer) {
          const recommendation = p.getByRole('link', { name: '推荐', exact: true });
          if (await recommendation.count()) await recommendation.click({ timeout: 6500 });
          await this.dismiss(p);
        }
        const active = () =>
          p.evaluate(() => {
            const candidates: Array<{ id: string; score: number }> = [];
            for (const a of document.querySelectorAll<HTMLAnchorElement>('a[href]')) {
              const copy = a.getBoundingClientRect();
              if (
                copy.width <= 0 ||
                copy.height <= 0 ||
                copy.top >= innerHeight ||
                copy.bottom <= 0
              )
                continue;
              const u = new URL(a.href);
              if (u.origin !== 'https://www.douyin.com') continue;
              const id =
                u.searchParams.get('aweme_id') || u.pathname.match(/^\/video\/(\d+)\/?$/)?.[1];
              if (!id || !/^[1-9]\d{0,23}$/.test(id)) continue;
              let region: HTMLElement | null = a;
              while (region && !region.querySelector('video')) region = region.parentElement;
              if (!region || region === document.body) continue;
              const players = [...region.querySelectorAll('video')].filter((v) => {
                const r = v.getBoundingClientRect();
                return r.width >= 160 && r.height >= 90 && r.top < innerHeight && r.bottom > 0;
              });
              if (players.length !== 1) continue;
              const r = players[0].getBoundingClientRect();
              candidates.push({
                id,
                score:
                  Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0)) *
                  Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)),
              });
            }
            candidates.sort((a, b) => b.score - a.score);
            return candidates[0]?.id;
          });
        for (let step = 0; step < 5; step++) {
          let id: string | undefined;
          await this.settle(
            p,
            data,
            async () => {
              id = await active();
              return Boolean(id && (!step || !exclude.has(id)));
            },
            step ? 3500 : 12000,
          );
          if (id && !exclude.has(id)) {
            await this.settle(
              p,
              data,
              async () => Boolean(await this.pageVideo(p, data, id!)),
              5000,
            );
            const video = await this.pageVideo(p, data, id);
            if (video) {
              this.lastFeedId = id;
              this.feedUrl = p.url();
              this.detail = '已读取抖音推荐流新视频。';
              return video;
            }
          }
          // Focus the actual large player before scrolling; never type into a comment editor.
          const player = p.locator('video').filter({ visible: true });
          const players = await player.all();
          for (const v of players) {
            const r = await v.boundingBox();
            if (r && r.width >= 160 && r.height >= 90 && r.y + r.height > 0 && r.y < 900) {
              await p.mouse.move(
                Math.max(1, Math.min(1270, r.x + r.width / 2)),
                Math.max(60, Math.min(830, r.y + r.height / 2)),
              );
              break;
            }
          }
          await p.evaluate(() => {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
          });
          await p.keyboard.press('ArrowDown');
          await p.waitForTimeout(800);
        }
        throw new PlatformError(
          '推荐流没有切到可核实的新视频，本轮停止翻页；不把重复或无关视频算成新观看。',
          'network',
        );
      },
      signal,
    );
  }
  private async pageVideo(p: Page, data: Capture, id: string): Promise<Video | undefined> {
    const cached = data.videos.get(id);
    if (cached && (cached.kind === 'images' ? cached.imageCount : cached.durationSec > 0)) return cached;
    // The official web app may render the target gallery without a separate detail request.
    const embedded = await p.evaluate((wanted) => {
      const raw = document.querySelector('script#RENDER_DATA[type="application/json"]')?.textContent;
      if (!raw || raw.length > 3_000_000) return;
      try {
        const data = JSON.parse(raw.startsWith('%') ? decodeURIComponent(raw) : raw);
        const detail = data?.app?.videoDetail;
        if (detail?.awemeId !== wanted || !Array.isArray(detail.images) || !detail.images.length)
          return;
        return {
          aweme_id: wanted,
          desc: typeof detail.desc === 'string' ? detail.desc.slice(0, 4000) : '',
          create_time: detail.createTime,
          author: {
            nickname: detail.authorInfo?.nickname,
            sec_uid: detail.authorInfo?.secUid,
          },
          images: detail.images.slice(0, 100).map((image: { urlList?: unknown } | null) => ({
            url_list: Array.isArray(image?.urlList)
              ? image.urlList.slice(0, 8).map((url: unknown) =>
                  typeof url === 'string' && url.length <= 4000 ? url : null,
                )
              : [],
          })),
        };
      } catch {
        return;
      }
    }, id);
    if (embedded) {
      const video = mapDouyinVideo(embedded);
      data.videos.set(id, video);
      data.galleryUrls.set(id, douyinImageUrls(embedded));
      return video;
    }
    // Server-rendered pages may never request the detail API. Bind visible facts to an exact public hashtag link.
    const facts = await p.evaluate((wanted) => {
      const link = [...document.querySelectorAll<HTMLAnchorElement>('a[href]')].find((a) => {
        try {
          return (
            a.getBoundingClientRect().width > 0 &&
            a.getBoundingClientRect().top < innerHeight &&
            a.getBoundingClientRect().bottom > 0 &&
            new URL(a.href).origin === 'https://www.douyin.com' &&
            new URL(a.href).searchParams.get('aweme_id') === wanted
          );
        } catch {
          return false;
        }
      });
      if (!link) return;
      let region: HTMLElement | null = link;
      while (
        region &&
        !region.querySelector('video') &&
        !(
          region.innerText.includes('图文') &&
          [...region.querySelectorAll('img')].filter((img) => {
            const r = img.getBoundingClientRect();
            return (
              img.naturalWidth >= 160 &&
              r.width >= 160 &&
              r.height >= 90 &&
              r.top < innerHeight &&
              r.bottom > 0
            );
          }).length
        )
      )
        region = region.parentElement;
      if (!region || region === document.body) return;
      const players = [...region.querySelectorAll('video')].filter((v) => {
        const r = v.getBoundingClientRect();
        return (
          r.width >= 160 &&
          r.height >= 90 &&
          r.top < innerHeight &&
          r.bottom > 0 &&
          Number.isFinite(v.duration) &&
          v.duration > 3
        );
      });
      const images =
        !players.length && region.innerText.includes('图文')
          ? [...region.querySelectorAll('img')].filter((img) => {
              const r = img.getBoundingClientRect();
              return (
                img.naturalWidth >= 160 &&
                r.width >= 160 &&
                r.height >= 90 &&
                r.top < innerHeight &&
                r.bottom > 0
              );
            })
          : [];
      if (players.length !== 1 && !images.length) return;
      const desc = link.closest<HTMLElement>('[data-e2e="video-desc"]');
      let title = desc?.innerText ?? '';
      if (!title) {
        let copy: HTMLElement | null = link.parentElement;
        for (let i = 0; i < 4 && copy; i++, copy = copy.parentElement) {
          const text = copy.innerText.trim();
          if (text && !text.startsWith('#') && text.length < 4000) {
            title = text;
            break;
          }
        }
      }
      if (!title) return;
      const author = (region.innerText.match(/@([^\n·]+)(?:\s*·|\n)/)?.[1] ?? '').trim();
      return {
        title: title.slice(0, 200),
        description: title.slice(0, 4000),
        author,
        duration: players[0]?.duration ?? 0,
        kind: players.length ? ('video' as const) : ('images' as const),
      };
    }, id);
    if (!facts) return cached;
    const v: Video = {
      id,
      aid: id,
      cid: id,
      kind: facts.kind,
      title: facts.title,
      description: facts.description,
      author: facts.author,
      durationSec: facts.duration,
      cover: '',
      url: ORIGIN + '/video/' + id,
      parts: [],
    };
    data.videos.set(id, v);
    return v;
  }
  async video(input: string, part = 1, signal?: AbortSignal): Promise<Video> {
    const id = douyinVideoId(input);
    const note = input.startsWith(ORIGIN + '/note/');
    if (part !== 1) throw new PlatformError('抖音视频请提供具体作品链接，暂不支持合集分集参数。');
    return this.visit('读取作品', 1,
      playerUrl(id),
      async (p, data) => {
        await this.dismiss(p);
        await this.settle(p, data, async () => {
          const item = await this.pageVideo(p, data, id);
          if (!item) return false;
          if (note || item.kind === 'images') return Boolean(item.imageCount);
          return true;
        }, note ? 15000 : this.timeoutMs());
        const video = await this.pageVideo(p, data, id);
        if (video && (!note || video.kind === 'images')) {
          this.detail = video.kind === 'images' ? '已读取抖音图文详情。' : '已读取抖音视频详情。';
          return video;
        }
        throw new PlatformError(
          '官网尚未返回这条视频的可核实详情；不会把推荐作品当成目标。请检查登录或验证提示。',
          'network',
        );
      },
      signal,
    );
  }
  async subtitles(_video: Video) {
    return {
      available: false,
      reason: '本版尚未接入抖音完整字幕；网页文字、弹幕和评论不等于字幕。',
    };
  }
  private async pageComments(p: Page, data: Capture, id: string) {
    const rows = await p.locator('[data-e2e="comment-item"]').evaluateAll((es) =>
      es.flatMap((e) => {
        const marker = [...e.querySelectorAll('[id^="tooltip_"]')].find(
          (n) => n.closest('[data-e2e="comment-item"]') === e,
        );
        const cid = marker?.id.match(/^tooltip_(\d+)$/)?.[1];
        const body = [...e.querySelectorAll('[data-e2e="comment-text"], .FduGc_lz')].find(
          (n) => n.closest('[data-e2e="comment-item"]') === e,
        );
        const author = [...e.querySelectorAll<HTMLAnchorElement>('a[href*="/user/"]')].find(
          (n) => n.closest('[data-e2e="comment-item"]') === e && n.innerText.trim(),
        );
        if (!cid || !author || !e.getClientRects().length) return [];
        const container = e.closest('[data-e2e-vid], [data-aweme-id]');
        const owner = container?.getAttribute('data-e2e-vid') ?? container?.getAttribute('data-aweme-id');
        const images = [...e.querySelectorAll<HTMLImageElement>(
          '[data-e2e="comment-image"] img, img[data-e2e="comment-image"], .comment-image img, img.comment-image, .comment-pictures img',
        )].filter(img => img.closest('[data-e2e="comment-item"]') === e)
          .slice(0, 12).map(img => img.currentSrc || img.src);
        let thread: Element = e;
        let ancestor = e.parentElement?.closest('[data-e2e="comment-item"]');
        while (ancestor) {
          thread = ancestor;
          ancestor = ancestor.parentElement?.closest('[data-e2e="comment-item"]');
        }
        const root = [...thread.querySelectorAll('[id^="tooltip_"]')]
          .find((n) => n.closest('[data-e2e="comment-item"]') === thread)
          ?.id.match(/^tooltip_(\d+)$/)?.[1];
        if (!root) return [];
        const copy = body?.cloneNode(true) as HTMLElement | undefined;
        for (const badge of copy?.querySelectorAll('.comment-item-tag,.semi-tag') ?? []) badge.remove();
        for (const image of copy?.querySelectorAll('img[alt]') ?? [])
          image.replaceWith(document.createTextNode(image.getAttribute('alt') ?? ''));
        const url = new URL(author.href),
          sec =
            url.origin === 'https://www.douyin.com'
              ? url.pathname.match(/^\/user\/(MS4w[A-Za-z0-9_.-]+)\/?$/)?.[1]
              : undefined;
        return [
          {
            cid,
            owner,
            root,
            text: (copy?.textContent ?? '').trim().slice(0, 2000),
            images,
            author: author.innerText.trim().slice(0, 80),
            sec,
          },
        ];
      }),
    );
    for (const row of rows) {
      // A modal can coexist with unrelated feed comments. The requested URL alone proves
      // nothing about a row. Keep server ownership and thread identity authoritative.
      const index = data.rows.findIndex(c => c.id === row.cid);
      const known = data.rows[index];
      const root = data.rows.find(c => c.id === row.root);
      if (
        (row.owner && row.owner !== id) ||
        (known && (known.target.oid !== id || known.target.root !== row.root)) ||
        (root && (root.target.oid !== id || root.target.root !== row.root)) ||
        (row.owner !== id && !known && !root)
      ) continue;
      const target = { oid: id, type: DOUYIN_VIDEO_TYPE, root: numericId(row.root), parent: numericId(row.cid) };
      const key = commentPictureKey(target);
      const images = row.images.flatMap(image => {
        const url = officialCommentImage(image, DOUYIN_COMMENT_IMG);
        return url ? [url] : [];
      });
      if (!data.commentPictures.has(key) && images.length) data.commentPictures.set(key, images);
      const imageCount = data.commentPictures.get(key)?.length;
      if (!row.text && !imageCount) continue;
      const comment: PublicComment = {
        id: numericId(row.cid),
        createdAt: index >= 0 ? data.rows[index].createdAt : undefined,
        authorId: validSecUid(row.sec)
          ? row.sec
          : index >= 0
            ? data.rows[index].authorId
            : undefined,
        author: row.author,
        text: row.text,
        imageCount,
        target,
      };
      if (index < 0) data.rows.push(comment);
      else data.rows[index] = comment;
    }
    data.rows = data.rows.slice(-180);
    return data.rows.some((c) => c.target.oid === id);
  }
  private async commentArea(p: Page, data: Capture, id: string, refresh = true, composingTopLevel = false, listOnly = false): Promise<void> {
    this.operationStage = '核对评论所属作品';
    const work = '[data-e2e-vid="' + id + '"], [data-aweme-id="' + id + '"]';
    const ownButton = p.locator(work).locator('[data-e2e="feed-comment-icon"]');
    // Only a list read may finish without an open panel. Posting and exact
    // thread reads still have to locate and open the corresponding controls.
    const received = () => listOnly && (data.rows.some(c => c.target.oid === id && c.target.root === c.id) ||
      data.pages.some(x => x.oid === id && x.root === '0' && x.cursor === '0' && x.empty));
    await this.settle(
      p,
      data,
      async () => received() || (listOnly && await ownButton.filter({ visible: true }).count() > 0) ||
        Boolean(await this.pageVideo(p, data, id)),
      this.timeoutMs(),
    );
    await this.dismiss(p);
    this.operationStage = '等待评论入口';
    const rows = p.locator('[data-e2e="comment-item"]');
    const visible = async () => {
      if (received()) return true;
      if (composingTopLevel && await p.locator('.comment-input-inner-container:visible').count() === 1) return true;
      const matched = await this.pageComments(p, data, id);
      if (await ownButton.count())
        return matched || data.pages.some(x => x.oid === id && x.root === '0');
      return Boolean(await rows.filter({ visible: true }).count());
    };
    // A panel which is still mounting must not be toggled shut by an impatient second click.
    await this.settle(p, data, visible, 1200);
    if (listOnly && !received() && await ownButton.filter({ visible: true, hasText: /^\s*抢首评\s*$/ }).count())
      return;
    for (let attempt = 0; attempt < 2 && !(await visible()); attempt++) {
      const buttons = await ownButton.count() ? ownButton : p.locator('[data-e2e="feed-comment-icon"]');
      // The feed behind a work overlay can have an identical button at the same coordinates.
      const frontButton = () => buttons.evaluateAll((elements, expected) => elements.findIndex(el => {
        const work = el.closest('[data-e2e-vid], [data-aweme-id]');
        if (work && (work.getAttribute('data-e2e-vid') ?? work.getAttribute('data-aweme-id')) !== expected) return false;
        const r = el.getBoundingClientRect();
        const left = Math.max(0, r.left), right = Math.min(innerWidth, r.right);
        const top = Math.max(0, r.top), bottom = Math.min(innerHeight, r.bottom);
        if (right <= left || bottom <= top) return false;
        const front = document.elementFromPoint((left + right) / 2, (top + bottom) / 2);
        return front !== null && el.contains(front);
      }), id);
      const tab = p.getByText('评论', { exact: true }).filter({ visible: true });
      // Work details often arrive before the player mounts its controls.
      await this.settle(p, data, async () =>
        (await visible()) || (await frontButton()) >= 0 || (await tab.count()) === 1,
      this.timeoutMs());
      if (await visible()) break;
      const index = await frontButton();
      if (index >= 0) await buttons.nth(index).dispatchEvent('click');
      else if (await tab.count() === 1) await tab.dispatchEvent('click');
      else break;
      this.operationStage = '等待读取评论列表';
      await this.settle(
        p,
        data,
        async () =>
          (await visible()) ||
          Boolean((await rows.count()) && data.rows.some((c) => c.target.oid === id)),
        this.timeoutMs(),
      );
      if (await visible()) break;
      // Only an already populated but hidden panel gets a second opening attempt.
      if (await ownButton.count() || !(await rows.count())) break;
    }
    if (data.pending.size && !received())
      await Promise.race([Promise.allSettled([...data.pending]), p.waitForTimeout(1200)]);
    await this.pageComments(p, data, id);
    if (refresh && !received() && !(composingTopLevel && await visible()) && !data.rows.some((c) => c.target.oid === id) && !(await rows.count())) {
      // One read-only refresh, only after the configured loading wait. Never retry a write.
      this.operationStage = '刷新评论页面';
      await p.reload({ waitUntil: 'domcontentloaded', timeout: this.timeoutMs() });
      await this.commentArea(p, data, id, false, composingTopLevel, listOnly);
    }
  }
  private async scrollComments(p: Page, data: Capture, id: string, waitMs: number) {
    const rows = p.locator('[data-e2e="comment-item"]');
    const fingerprint = () =>
      rows.evaluateAll((es) =>
        es
          .map(
            (e) =>
              [...e.querySelectorAll('[id^="tooltip_"]')].find(
                (n) => n.closest('[data-e2e="comment-item"]') === e,
              )?.id ?? '',
          )
          .join('|'),
      );
    const pageCount = () => data.pages.filter(page => page.oid === id).length;
    const before = await fingerprint(),
      pages = pageCount();
    const last = rows.filter({ visible: true }).last();
    if (!(await last.count())) return false;
    await last.scrollIntoViewIfNeeded({ timeout: Math.min(waitMs, 5000) });
    await last.hover({ timeout: Math.min(waitMs, 5000) });
    await p.mouse.wheel(0, 650);
    await this.settle(
      p,
      data,
      async () => {
        await this.pageComments(p, data, id);
        return pageCount() !== pages || (await fingerprint()) !== before;
      },
      waitMs,
    );
    return pageCount() !== pages || (await fingerprint()) !== before;
  }
  private async rowFor(p: Page, data: Capture, oid: string, id: string) {
    const cid = numericId(id);
    if (!data.rows.some((c) => c.id === cid && c.target.oid === oid))
      throw new PlatformError('尚未读取这条评论，请先展开对应楼层。', 'rejected');
    const rows = p.locator('[data-e2e="comment-item"]');
    const matches = await rows.evaluateAll(
      (es, { id, oid }) =>
        es.flatMap((e, index) => {
          const container = e.closest('[data-e2e-vid], [data-aweme-id]');
          const owner = container?.getAttribute('data-e2e-vid') ?? container?.getAttribute('data-aweme-id');
          if (!e.getClientRects().length || (owner && owner !== oid)) return [];
          return [...e.querySelectorAll('[id^="tooltip_"]')].some(
            (n) => n.id === 'tooltip_' + id && n.closest('[data-e2e="comment-item"]') === e,
          )
            ? [index]
            : [];
        }),
      { id: cid, oid },
    );
    if (matches.length !== 1)
      throw new PlatformError('这条评论当前未唯一显示，未选择其他楼层。', 'rejected');
    return rows.nth(matches[0]);
  }
  private async ownAction(
    row: Locator,
    id: string,
    name: string | RegExp,
  ): Promise<Locator | undefined> {
    const actions = row.getByText(name, { exact: true }).filter({ visible: true });
    for (let i = 0; i < Math.min(10, await actions.count()); i++) {
      const action = actions.nth(i);
      if (
        await action.evaluate((e, id) => {
          const row = e.closest('[data-e2e="comment-item"]');
          return (
            row &&
            [...row.querySelectorAll('[id^="tooltip_"]')].some(
              (n) => n.id === 'tooltip_' + id && n.closest('[data-e2e="comment-item"]') === row,
            )
          );
        }, id)
      )
        return action;
    }
  }
  private async revealThread(p: Page, data: Capture, target: CommentTarget) {
    this.operationStage = '展开指定楼层';
    const deadline = Date.now() + this.timeoutMs();
    let root: Locator | undefined,
      stalled = 0;
    // Notifications may point beyond the first page. Locate the exact root in the official UI.
    for (let step = 0; step < 20 && Date.now() < deadline; step++) {
      await this.pageComments(p, data, target.oid);
      if (data.rows.some(c => c.id === target.root && c.target.oid !== target.oid))
        throw new PlatformError('官网显示原楼属于其他作品，已停止。请重新读取目标作品的评论，不补发旧稿。', 'rejected');
      try {
        root = await this.rowFor(p, data, target.oid, target.root);
        break;
      } catch (e) {
        if (!(e instanceof PlatformError)) throw e;
      }
      const moved = await this.scrollComments(
        p,
        data,
        target.oid,
        Math.max(1, Math.min(5000, deadline - Date.now())),
      );
      stalled = moved ? 0 : stalled + 1;
      if (stalled >= 2) break;
    }
    if (!root)
      throw new PlatformError(
        '已在限定时间内翻找官网评论列表，仍未展示指定主楼；可能未加载、被折叠或已删除，未改发其他楼层。',
        'rejected',
      );
    for (let step = 0; step < 20 && Date.now() < deadline; step++) {
      await this.pageComments(p, data, target.oid);
      const child =
        target.parent !== target.root &&
        data.rows.find((c) => c.target.oid === target.oid && c.id === target.parent && c.target.root === target.root);
      if (child) {
        try {
          await this.rowFor(p, data, target.oid, target.parent);
          return;
        } catch (e) {
          if (!(e instanceof PlatformError)) throw e;
        }
      }
      const expand = await this.ownAction(root, target.root, /(?:展开|查看|更多).*回复|回复.*更多/);
      if (!expand) {
        if (target.parent === target.root) return;
        break;
      }
      const before = data.rows
        .filter((c) => c.target.root === target.root)
        .map((c) => c.id)
        .join('|');
      await expand.click();
      await this.settle(
        p,
        data,
        async () => {
          await this.pageComments(p, data, target.oid);
          const child =
            target.parent !== target.root &&
            data.rows.find((c) => c.target.oid === target.oid && c.id === target.parent && c.target.root === target.root);
          if (child) {
            try {
              await this.rowFor(p, data, target.oid, target.parent);
              return true;
            } catch (e) {
              if (!(e instanceof PlatformError)) throw e;
            }
          }
          return (
            data.rows
              .filter((c) => c.target.root === target.root)
              .map((c) => c.id)
              .join('|') !== before
          );
        },
        Math.max(1, Math.min(5000, deadline - Date.now())),
      );
      if (target.parent === target.root) return;
    }
    if (target.parent === target.root) return;
    await this.pageComments(p, data, target.oid);
    const child =
      target.parent !== target.root &&
      data.rows.find((c) => c.target.oid === target.oid && c.id === target.parent && c.target.root === target.root);
    if (child) {
      await this.rowFor(p, data, target.oid, target.parent);
      return;
    }
    throw new PlatformError('官网尚未展示指定子回复；已保留原目标，未改发其他楼层。', 'rejected');
  }
  async comments(raw: CommentTarget, page = 1, signal?: AbortSignal, cursor?: string) {
    const t = douyinTarget(raw);
    if (page > 3) throw new PlatformError('抖音单次最多查看前三页评论。');
    if (cursor !== undefined && !/^\d{1,24}$/.test(cursor))
      throw new PlatformError('抖音评论游标无效。');
    return this.visit('读取评论', 2,
      playerUrl(t.oid),
      async (p, data) => {
        await this.commentArea(p, data, t.oid, true, false, t.root === '0' && page === 1 && !cursor);
        if (t.root !== '0') await this.revealThread(p, data, t);
        // Reconstruct the requested cursor after a cold start, without replaying an API request.
        const deadline = Date.now() + this.timeoutMs();
        let stalled = 0;
        for (let step = 0; step < 20 && Date.now() < deadline; step++) {
          const reachedCursor =
            !cursor || data.pages.some((x) => x.oid === t.oid && x.root === t.root && x.cursor === cursor);
          if (reachedCursor && (cursor || step >= page - 1)) break;
          this.operationStage = '读取后续评论';
          const moved = await this.scrollComments(
            p,
            data,
            t.oid,
            Math.max(1, Math.min(5000, deadline - Date.now())),
          );
          stalled = moved ? 0 : stalled + 1;
          if (stalled >= 2) break;
        }
        const scope = t.root === '0' ? '0' : t.root;
        const latest = data.pages.filter((x) => x.oid === t.oid && x.root === scope).at(-1);
        const reached = !cursor || data.pages.some((x) => x.oid === t.oid && x.root === scope && x.cursor === cursor);
        const rows = data.rows.filter(
          (c) =>
            c.target.oid === t.oid &&
            (t.root === '0' ? c.id === c.target.root : c.target.root === t.root),
        );
        const firstPrompt = !rows.length && t.root === '0' && await p
          .locator('[data-e2e-vid="' + t.oid + '"], [data-aweme-id="' + t.oid + '"]')
          .locator('[data-e2e="feed-comment-icon"]:visible').filter({ hasText: /^\s*抢首评\s*$/ }).count();
        this.detail = rows.length
          ? '已读取官网提供的评论；未登录时数量可能受限。'
          : firstPrompt ? '目标作品显示「抢首评」，本次没有读到可核实的评论。'
          : t.root === '0' && !cursor && latest?.empty && latest.cursor === '0'
            ? '官网返回该作品的空评论列表，本次没有读到评论。'
          : await p.locator('[data-e2e="comment-item"]').count()
            ? '网页有评论节点，但未核实可读正文和作品归属，已忽略不确定楼层。不能据此判断作品没有评论。'
            : '评论正文尚未读取成功；此结果不能证明登录失效。可稍后重读，或在配置页检查对应作品页面。';
        return {
          ...(rows.length
            ? {}
            : {
                readState: await p.locator('[data-e2e="comment-item"]').evaluateAll((es) => ({
                  nodes: es.length,
                  visible: es.filter((e) => {
                    const r = e.getBoundingClientRect();
                    return r.width > 0 && r.height > 0;
                  }).length,
                  markers: es.filter((e) => e.querySelector('[id^="tooltip_"]')).length,
                  bodies: es.filter((e) => e.querySelector('[data-e2e="comment-text"], .FduGc_lz'))
                    .length,
                  authors: es.filter((e) =>
                    [...e.querySelectorAll<HTMLAnchorElement>('a[href*="/user/"]')].some((a) =>
                      a.innerText.trim(),
                    ),
                  ).length,
                  sampleIds: es.slice(0, 3).map((e) => e.querySelector('[id^="tooltip_"]')?.id),
                })),
              }),
          items: reached
            ? rows
                .filter((c) => t.root === '0' || c.id !== t.root)
                .slice(-40)
                .map((c) =>
                  t.root === '0'
                    ? {
                        ...c,
                        replies: data.rows
                          .filter(
                            (r) =>
                              r.target.oid === t.oid && r.target.root === c.id && r.id !== c.id,
                          )
                          .slice(0, 20),
                      }
                    : c,
                )
            : [],
          root: t.root === '0' ? undefined : rows.find((c) => c.id === t.root),
          page,
          limited: true,
          nextCursor: latest?.more && latest.next !== cursor ? latest.next : undefined,
          reason: reached ? this.detail : '网页尚未到达指定游标，未把旧页当成新页。',
        };
      },
      signal,
      false,
      // One wall-clock budget for the first panel, refresh and cursor work.
      this.timeoutMs() * 2 + 5000,
    );
  }
  async commentImages(raw: CommentTarget, limit: number, signal?: AbortSignal) {
    const target = douyinTarget(raw);
    if (target.parent === '0') throw new PlatformError('请指定一个有配图的评论楼层。');
    return this.visit('查看配图', 2, playerUrl(target.oid), async (p, data) => {
      await this.commentArea(p, data, target.oid);
      await this.revealThread(p, data, target);
      await this.pageComments(p, data, target.oid);
      const key = commentPictureKey(target);
      const urls = data.commentPictures.get(key);
      const frames = await readCommentImages(urls ?? [], limit, ORIGIN + '/', signal);
      if (!frames.length) throw new PlatformError('抖音未交付这条评论可读取的配图。');
      return frames;
    }, signal);
  }
  async gallery(video: Video, indices: number[], signal?: AbortSignal) {
    const id = douyinVideoId(video.url);
    if (id !== douyinVideoId(video.id) || video.kind !== 'images')
      throw new PlatformError('目标作品未核实为对应图文。');
    if (!indices.length || indices.length > 6 || indices.some(i => !Number.isSafeInteger(i) || i < 1 || i > 100))
      throw new PlatformError('图文读取范围无效。');
    return this.visit('读取图集', 1, playerUrl(id), async (p, data) => {
      await this.dismiss(p);
      await this.settle(p, data, async () => {
        await this.pageVideo(p, data, id);
        return data.galleryUrls.has(id);
      }, 6000);
      const urls = data.galleryUrls.get(id);
      if (!urls?.length) throw new PlatformError('官网未返回目标图文的图片列表，未把封面当作整组。', 'network');
      const frames: Array<{ atSec: number; bytes: Buffer }> = [];
      for (const index of indices) {
        signal?.throwIfAborted();
        const url = urls[index - 1];
        if (!url) continue;
        try {
          const timeout = AbortSignal.timeout(8000);
          const response = await fetch(url, {
            redirect: 'error',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
            headers: { Referer: ORIGIN + '/' },
          });
          const mime = (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
          const cap = 4 * 1024 * 1024;
          if (!response.ok || !/^image\/(jpeg|png|webp)$/.test(mime) ||
              Number(response.headers.get('content-length') || 0) > cap) {
            await response.body?.cancel();
            continue;
          }
          const reader = response.body?.getReader();
          if (!reader) continue;
          const chunks: Uint8Array[] = [];
          let length = 0;
          try {
            for (;;) {
              const part = await reader.read();
              if (part.done) break;
              length += part.value.length;
              if (length > cap) break;
              chunks.push(part.value);
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
          if (!length || length > cap) continue;
          const encoded = await p.evaluate(async ({ base64, mime }) => {
            const input = Uint8Array.from(atob(base64), c => c.charCodeAt(0));
            const image = await createImageBitmap(new Blob([input], { type: mime }));
            try {
              const scale = Math.min(1, 960 / Math.max(image.width, image.height));
              const canvas = document.createElement('canvas');
              canvas.width = Math.max(1, Math.round(image.width * scale));
              canvas.height = Math.max(1, Math.round(image.height * scale));
              const ctx = canvas.getContext('2d');
              if (!ctx) throw Error('Cannot render image');
              ctx.fillStyle = '#fff';
              ctx.fillRect(0, 0, canvas.width, canvas.height);
              ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
              return canvas.toDataURL('image/jpeg', 0.8).split(',')[1];
            } finally { image.close(); }
          }, { base64: Buffer.concat(chunks, length).toString('base64'), mime });
          frames.push({ atSec: index, bytes: Buffer.from(encoded, 'base64') });
        } catch {
          signal?.throwIfAborted();
          if (p.isClosed()) throw new PlatformError('读取图文时网页已关闭。', 'network');
          // Partial delivery is explicit; do not substitute the cover or a different work.
        }
      }
      if (!frames.length) throw new PlatformError('本批图片未能读取，未返回封面替代。', 'network');
      return frames;
    }, signal);
  }
  async frames(video: Video, times: number[], signal?: AbortSignal) {
    const id = douyinVideoId(video.url);
    if (id !== douyinVideoId(video.id)) throw new PlatformError('采样地址与视频编号不一致。');
    return this.visit('查看画面', 1,
      playerUrl(id),
      async (p, data) => {
        await this.dismiss(p);
        this.operationStage = '核对视频详情';
        let observed: Video | undefined;
        await this.settle(p, data, async () => {
          observed = await this.pageVideo(p, data, id);
          return Boolean(observed && (observed.kind === 'images' || observed.durationSec > 0));
        }, this.timeoutMs());
        if (!observed) throw new PlatformError('等待结束，官网仍未提供目标作品编号 ' + id + ' 的详情。', 'network');
        if (observed.kind !== 'video') throw new PlatformError('目标作品详情显示为图文，未按视频抽帧。', 'rejected');
        if (!(observed.durationSec > 0) || !(video.durationSec > 0) || Math.abs(observed.durationSec - video.durationSec) >= 2)
          throw new PlatformError('目标视频时长未匹配：初读 ' + video.durationSec + ' 秒，本次 ' + observed.durationSec + ' 秒。', 'rejected');
        this.operationStage = '匹配目标播放器';
        // A second slide may be preloaded with the same duration. Keep the exact DOM node across seeks.
        const handle = await p.waitForFunction(({ id, duration }) => {
          const tagged = document.querySelector('[data-e2e-vid] video');
          const matches = [...document.querySelectorAll('video')].filter(v => {
            const box = v.getBoundingClientRect();
            if (box.width < 160 || box.height < 90 || box.bottom <= 0 || box.top >= innerHeight ||
                box.right <= 0 || box.left >= innerWidth || !Number.isFinite(v.duration) ||
                Math.abs(v.duration - duration) >= 2) return false;
            if (tagged) return v.closest('[data-e2e-vid]')?.getAttribute('data-e2e-vid') === id;
            return true;
          });
          return matches.length === 1 ? matches[0] : undefined;
        }, { id, duration: video.durationSec }, { timeout: this.timeoutMs() }).catch(error => {
          if (error instanceof Error && error.name === 'TimeoutError')
            throw new PlatformError('等待结束，页面没有唯一可见且与目标作品编号、时长相符的播放器。', 'network');
          throw error;
        });
        try {
          const player = handle.asElement()!;
          this.operationStage = '读取视频画面';
          const frames = [];
          for (const time of times.slice(0, MAX_VIDEO_FRAMES)) {
            signal?.throwIfAborted();
            await player.evaluate(async (el, t) => {
              const v = el as HTMLVideoElement;
              v.pause();
              if (v.readyState < 1)
                await new Promise<void>((resolve, reject) => {
                  const timer = setTimeout(() => reject(Error('metadata timeout')), 6000);
                  v.addEventListener(
                    'loadedmetadata',
                    () => {
                      clearTimeout(timer);
                      resolve();
                    },
                    { once: true },
                  );
                });
              v.currentTime = Math.min(t, Math.max(0, v.duration - 0.1));
            }, time);
            await p.waitForFunction(
              ({ v, time, id }) => {
                const owner = v.closest('[data-e2e-vid]');
                return v.isConnected && (!owner || owner.getAttribute('data-e2e-vid') === id) &&
                  v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - time) < 1;
              },
              { v: player, time: Math.min(time, Math.max(0, video.durationSec - 0.1)), id },
              { timeout: 8000 },
            );
            const atSec = await player.evaluate((el) => (el as HTMLVideoElement).currentTime);
            const bytes = await player.screenshot({ type: 'jpeg', quality: 75, timeout: 6000 });
            if (bytes.length < 1000)
              throw new PlatformError('目标画面尚未解码，未返回空白图片。', 'network');
            frames.push({ atSec, bytes });
          }
          return frames;
        } finally {
          await handle.dispose();
        }
      },
      signal,
    );
  }
  async notifications(): Promise<NotificationPage> {
    throw new PlatformError('抖音通知监听尚未接入；不会假报没有新消息。', 'invalid');
  }
  async send(
    raw: CommentTarget,
    text: string,
    signal?: AbortSignal,
    expectedAccountId?: string,
  ): Promise<SendReceipt> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.sendAttempt(raw, text, signal, expectedAccountId);
      } catch (e) {
        // Only known UI failures before a click may reconstruct the page. Never retry a POST or unknown outcome.
        const recoverable =
          e instanceof PlatformError &&
          e.kind === 'rejected' &&
          /^(?:尚未点击发送：(?!核对账号)|这条评论的回复入口暂未显示|未找到唯一的抖音评论输入框)/u.test(
            e.message,
          );
        if (attempt || !recoverable || signal?.aborted) throw e;
      }
    }
  }
  private async sendAttempt(
    raw: CommentTarget,
    text: string,
    signal?: AbortSignal,
    expectedAccountId?: string,
  ): Promise<SendReceipt> {
    const t = douyinTarget(raw);
    if (!this.posting()) throw new PlatformError('抖音公开发布已关闭。', 'rejected');
    if (!text.trim() || text.length > 1000)
      throw new PlatformError('评论内容应为1–1000字。', 'rejected');
    if (!expectedAccountId) throw new PlatformError('尚未核对抖音账号，未提交。', 'auth');
    let sendClicked = false;
    let stage = '核对账号';
    try {
      return await this.visit('发表评论', 3,
        playerUrl(t.oid),
        async (p, data) => {
          this.operationStage = stage;
          // Verify in the same authenticated context without destroying the prepared comment page.
          const check = await this.context!.newPage(),
            identity = this.capture(check);
          check.setDefaultTimeout(this.timeoutMs());
          try {
            await check.goto(ORIGIN + '/user/self', {
              waitUntil: 'domcontentloaded',
              timeout: this.timeoutMs(),
            });
            await this.settle(
              check,
              identity,
              async () => {
                await this.selfReady(check, identity);
                return Boolean(
                  identity.self &&
                  (identity.self.id === expectedAccountId ||
                    validSecUid(identity.self.id) === validSecUid(expectedAccountId)),
                );
              },
              this.timeoutMs(),
            );
            if (identity.self?.id !== expectedAccountId)
              throw new PlatformError('抖音发评账号与准备记录不一致，未提交。', 'auth');
          } finally {
            await check.close().catch(() => {});
          }
          stage = this.operationStage = '加载评论区';
          await this.commentArea(p, data, t.oid, true, t.root === '0');
          if (t.root !== '0') {
            stage = this.operationStage = '展开指定楼层';
            await this.revealThread(p, data, t);
            const observed = data.rows.find((c) => c.target.oid === t.oid && c.id === t.parent);
            if (observed?.target.root !== t.root)
              throw new PlatformError(
                '评论所属主楼已更新，请使用本次读取返回的target再准备回复。',
                'rejected',
              );
            const row = await this.rowFor(p, data, t.oid, t.parent),
              reply = await this.ownAction(row, t.parent, '回复');
            if (!reply)
              throw new PlatformError('这条评论的回复入口暂未显示，未改发其他位置。', 'rejected');
            stage = this.operationStage = '打开子回复输入框';
            await reply.click();
          }
          stage = this.operationStage = '填写评论';
          const editors = p.locator('[contenteditable="true"]:visible, .comment-input-inner-container textarea:visible, .comment-input-inner-container [contenteditable="plaintext-only"]:visible');
          const placeholder = p
            .locator('.comment-input-inner-container')
            .getByText(/^(?:留下你的(?:精彩)?评论吧|说点什么|写(?:下)?评论)[…。.！!]*$/u)
            .filter({ visible: true });
          await editors.or(placeholder).first().waitFor({ state: 'visible' });
          if (!(await editors.count())) {
            if ((await placeholder.count()) !== 1)
              throw new PlatformError('未找到唯一的抖音评论输入框，尚未提交。', 'rejected');
            await placeholder.click();
            await editors.first().waitFor({ state: 'visible' });
          }
          if ((await editors.count()) !== 1)
            throw new PlatformError('未找到唯一的抖音评论输入框，尚未提交。', 'rejected');
          const editor = editors.first();
          const editorWork = await editor.evaluate(el => {
            const work = el.closest('[data-e2e-vid], [data-aweme-id]');
            return work?.getAttribute('data-e2e-vid') ?? work?.getAttribute('data-aweme-id');
          });
          if (editorWork && editorWork !== t.oid)
            throw new PlatformError('评论框属于其他作品，未填写或提交。', 'rejected');
          await editor.fill(text);
          // The narrowest ancestor containing one visible send button avoids the video danmaku sender.
          let container = editor.locator('..');
          let send = container.getByText('发送', { exact: true }).filter({ visible: true });
          for (let i = 0; i < 4 && (await send.count()) !== 1; i++) {
            container = container.locator('..');
            send = container.getByText('发送', { exact: true }).filter({ visible: true });
          }
          if ((await send.count()) === 0) {
            const commentBox = editor.locator('xpath=ancestor::*[contains(concat(" ", normalize-space(@class), " "), " comment-input-inner-container ")][1]');
            send = commentBox
              .locator('.commentInput-right-ct span')
              .filter({ has: p.locator('svg path[fill="#FE2C55"]') })
              .filter({ visible: true });
          }
          if ((await send.count()) !== 1)
            throw new PlatformError('评论发送按钮不唯一，尚未提交。', 'rejected');
          let submitted = false;
          let blockReason: string | undefined;
          let rejectRequest: () => void = () => {};
          const rejectedRequest = new Promise<undefined>((resolve) => {
            rejectRequest = () => resolve(undefined);
          });
          const allow = async (route: Route) => {
            const request = route.request();
            if (submitted) {
              await route.abort();
              return;
            }
            const url = new URL(request.url());
            if (
              url.origin !== ORIGIN ||
              url.pathname.replace(/\/$/, '') !== '/aweme/v1/web/comment/publish' ||
              request.method() !== 'POST' ||
              !this.enabled() ||
              !this.posting() ||
              signal?.aborted
            ) {
              blockReason = '抖音评论的发送条件已变化，未提交。';
            } else {
              const mismatch = douyinPublishMismatch(
                new URLSearchParams(request.postData() || ''),
                t,
                text,
              );
              if (mismatch) blockReason = '网页提交的' + mismatch + '与准备记录不一致，已阻止提交。';
            }
            if (blockReason) {
              rejectRequest();
              await route.abort();
              return;
            }
            submitted = true;
            this.allowedRequest = request;
            await route.fallback();
          };
          await p.route(PUBLISH_ROUTE, allow);
          const response = p
            .waitForResponse(
              (r) =>
                new URL(r.url()).origin === ORIGIN &&
                new URL(r.url()).pathname.replace(/\/$/, '') === '/aweme/v1/web/comment/publish' &&
                r.request().method() === 'POST',
              { timeout: this.timeoutMs() },
            )
            .catch(() => undefined);
          try {
            stage = this.operationStage = '点击发送';
            sendClicked = true;
            await send.click();
            stage = this.operationStage = '等待发送回执';
            const result = await Promise.race([response, rejectedRequest]);
            if (blockReason) throw new PlatformError(blockReason, 'rejected');
            if (!result) {
              if (submitted) throw new Error('提交后未取得回执；请核实原记录，禁止自动重发。');
              throw new Error('点击发送后未取得回执，结果待核对；禁止自动重发。');
            }
            if (!result.ok()) throw new Error('HTTP response could not confirm submission');
            const body = parseDouyinResponse(await result.text());
            if (Number(body.status_code) !== 0)
              throw new PlatformError(
                '抖音未接受这条评论；请检查网页提示，不自动重试。',
                'rejected',
              );
            const receiptId = numericId(body.comment?.cid);
            this.detail = '抖音已返回评论编号；尚未核验访客可见性。';
            return { receiptId, transport: 'browser' };
          } catch (e) {
            if (submitted && !(e instanceof PlatformError))
              throw new PlatformError('抖音发送结果不明；请核对原记录，禁止自动重发。', 'network');
            throw e;
          } finally {
            this.allowedRequest = undefined;
            await p.unroute(PUBLISH_ROUTE, allow);
          }
        },
        signal,
        false,
        douyinOperationBudgetMs(this.pageWaitSeconds()),
        'send',
      );
    } catch (e) {
      if (
        !sendClicked &&
        !(e instanceof PlatformError && ['auth', 'rejected', 'invalid'].includes(e.kind))
      )
        throw new PlatformError(
          '尚未点击发送：' +
            (this.lastFailure?.stage ?? stage) +
            '未完成；' +
            browserFailureReason(e) +
            ' 未提交内容。',
          'rejected',
        );
      throw e;
    }
  }
  async findOwnComment(
    target: CommentTarget,
    text: string,
    accountId: string,
    signal?: AbortSignal,
  ) {
    if (target.root !== '0' || !validSecUid(accountId)) return undefined;
    const page = await this.comments(target, 1, signal);
    const matching = page.items.filter(
      (c) =>
        c.authorId === accountId &&
        c.text.trim() === text.trim() &&
        c.target.oid === target.oid &&
        c.target.root === c.id,
    );
    return matching.length === 1 ? matching[0].id : undefined;
  }
  async checkVisibility(): Promise<VisibilityReport> {
    return {
      status: 'unconfirmed',
      checkedAt: new Date().toISOString(),
      detail: '本版尚未验证抖音访客可见性；收到评论编号不代表别人已看到，不自动重发。',
    };
  }
  async clearCache() {
    return this.serial(async () => {
      if (this.loginOpen || !this.context) {
        this.clearCachePending = true;
        return { detail: '抖音网络缓存将在下次普通访问时清理；登录资料保留。' };
      }
      await clearNetworkCache(this.context);
      this.lastCacheClear = Date.now();
      this.clearCachePending = false;
      return { detail: '抖音网络缓存已清理；登录资料保留。' };
    });
  }
  async stop() {
    this.stopped = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    await this.context?.close().catch(() => {});
    this.watchId++;
    await this.queue.drain();
    this.loginOpen = false;
  }
}
