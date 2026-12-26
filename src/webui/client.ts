import { POST_PLATFORMS, PUBLIC_POST_NAMES, isPublicPostPlatform, type PublicPostPlatform } from '../public-post-policy.ts';
import { expressionSettings, type PublicPlatformSettings } from './expression.ts';
import type { DouyinFailure, DouyinVerification } from '../platforms/douyin.ts';
import type { GroupChats } from '../group-chat.ts';
import type { DynamicPost } from '../dynamic-publishing.ts';
import type { PublicDynamic } from '../platforms/bilibili-dynamics.ts';
import { focusView, focusStatus, type FocusSnapshot } from './focus.ts';
import {
  buildInteractions, commentLink, deliveryGroup, matchesEntry, replyCheckpoints,
  filterInteractions,
  safeBiliLink,
  type InteractionFilter,
} from '../interactions.ts';
import {
  DEFAULT_ACTIVE_HOURS,
  douyinOwnerChatInterval,
  ROAMING_PLATFORMS,
  ROAMING_PRESETS,
  roamingConfig,
  SOCIALMEDIA_CONFIG_GROUP,
  type SocialMediaConfigSection,
  type RoamingConfig,
} from '../config.ts';
import { RESOURCE_DEFAULTS } from '../resource-policy.ts';
import type { RoamSession } from '../roaming.ts';
import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { BiliDraft, InboxItem, SendRecord, PublicVideo, PublicComment } from '../platform.ts';
import './style.css';
type Activity = { bilibili: import('../browser-activity.ts').BrowserActivity;
  douyin: import('../browser-activity.ts').BrowserActivity; streak?: number;
  biliDrafts?: BiliDraft[]; phase: string };
interface Snapshot {
  activity?: Activity;
  douyinIntake?: { mentions: string; shares: string; ownerChat?: string };
  douyinOwnerChat?: {
    checking: boolean; intervalSec: number; checkedAt?: number; retryAt?: number;
    lastIncoming?: { at: number; seenAt: number; kind: 'text' | 'video' | 'emoji' };
    lastReply?: { at: number; id?: string; status: 'sent' | 'unknown'; nativeEmoji?: string };
    emojiChoices?: string[];
  };
  biliMentions?: {
    usedToday: number | null;
    limit: number;
    recent: Array<{ at: string; kind: 'comment' | 'dynamic'; status: string; name: string; text: string; url?: string }>;
  };
  activeHours?: { open: boolean; timezone: string };
  recordsRevision?: string;
  dynamics?: {
    enabled: boolean;
    allowPublishing?: boolean;
    posts?: DynamicPost[];
    readsToday: number;
    limit: number;
    items: PublicDynamic[];
  };
  groupChat?: ReturnType<GroupChats['status']> & { error?: string };
  resources?: {
    todayCalls: number;
    byPlatform?: Record<string, number>;
    maxDailyVisualCalls: number;
    unlimitedDailyVisualCalls?: boolean;
    publishedBytes: number;
    maxPublishedBytes: number;
    cacheBytes: number;
    cacheEntries: number;
    cacheDays: number;
    history: {
      count: number;
      sent: number;
      bytes: number;
      recent: number;
      maxArchiveBytes: number;
    };
  };
  publicPlatforms?: PublicPlatformSettings;
  focus?: FocusSnapshot;
  focusPlatforms?: Record<string, FocusSnapshot>;
  config?: SocialMediaConfigSection;
  videos?: PublicVideo[];
  comments?: PublicComment[];
  stats?: { sent: number; unconfirmed: number };
  douyin?: {
    running: boolean;
    loginOpen: boolean;
    loginNavigationFailed?: boolean;
    detail: string;
    lastFailure?: DouyinFailure;
    windowHiding?: { enabled: boolean; state: string; active: boolean; detail?: string };
    verification?: DouyinVerification;
  };
  credentialSaved: boolean;
  publishing?: {
    transport: string;
    browser: {
      available: boolean;
      running: boolean;
      officialWindow?: boolean;
      ordinaryEdgeAvailable?: boolean;
      ordinaryLogin?: boolean;
      loginOpen?: boolean;
      ready?: boolean;
      detail?: string;
      checkedAt?: string;
    };
  };
  roaming?: {
    idleSeconds?: number;
    idle?: boolean;
    enabled: boolean;
    usedToday: number;
    limits: RoamingConfig;
    active?: RoamSession;
    recent: RoamSession[];
    platforms?: Record<string, { limits: RoamingConfig; usedToday: number }>;
  };
  lastError?: string;
  pending: number;
  unknown: number;
  platforms: Array<{
    id: string;
    enabled: boolean;
    monitor: boolean;
    posting: boolean;
    account?: { id: string; name: string };
    error?: string;
    lastPollAt?: string;
    publishing?: { ownerCommentsToday: number | null };
  }>;
  inbox: InboxItem[];
  outbox: SendRecord[];
}
interface CommentReadProof {
  accountId?: string;
  at: string;
  commentCount: number;
}
export function connectionEvidence(state: Snapshot, platform: string, read?: CommentReadProof) {
  const account = state.platforms.find((p) => p.id === platform)?.account?.id;
  const own = account
    ? state.outbox.filter(
        (r) =>
          r.platform === platform && r.accountId === account && r.status === 'sent' && r.receiptId,
      )
    : [];
  const comment = own.find((r) => r.target.root === '0'),
    reply = own.find((r) => r.target.root !== '0'),
    visible = own.find((r) => r.visibility?.status === 'public');
  const received = account
    ? state.inbox.filter((i) => i.platform === platform && i.accountId === account)
    : [];
  const proof = read?.accountId === account ? read : undefined;
  const stamp = (at?: string) => (at ? '最近记录 ' + prettyTime(at) : '');
  const p = state.platforms.find((p) => p.id === platform);
  const rows = [
    {
      key: 'account',
      label: '登录账号',
      state: p?.error ? 'attention' : account ? 'confirmed' : 'pending',
      value: p?.error ? '需要检查' : account ? '账号已核对' : '尚未核对',
      detail: p?.error ?? p?.account?.name ?? '登录后检查；已登录不代表所有读写都已通过。',
    },
    {
      key: 'read',
      label: '评论读取',
      state: proof?.commentCount || received.length ? 'confirmed' : 'pending',
      value: proof?.commentCount
        ? '已读到评论'
        : received.length
          ? '有评论通知记录'
          : proof
            ? '页面已读 · 暂无评论'
            : '尚未验证',
      detail: proof
        ? stamp(proof.at) + ' · ' + proof.commentCount + '条评论'
        : received.length
          ? '依据当前账号收到的评论通知，当前连接仍以检查结果为准。'
          : '抖音可填作品链接测试；B站可先同步评论通知。',
    },
    {
      key: 'comment',
      label: '主评论发送',
      state: comment ? 'confirmed' : 'pending',
      value: comment ? '平台已受理' : '尚无成功记录',
      detail: comment
        ? stamp(comment.createdAt) + '；不等于其他账号可见。'
        : '不会为检查自动公开发评。正常发送后显示结果。',
    },
    {
      key: 'reply',
      label: '回复评论',
      state: reply ? 'confirmed' : 'pending',
      value: reply ? '回复已受理' : '尚无回复成功记录',
      detail: reply
        ? stamp(reply.createdAt) + '；回复和主评论分别判断。'
        : '需要实际楼层回复的成功回执，仅有主评论不算。',
    },
    {
      key: 'visibility',
      label: '他人可见',
      state: visible ? 'confirmed' : 'pending',
      value: visible ? '有公开核验记录' : '尚未验证',
      detail: visible
        ? stamp(visible.visibility?.checkedAt) + '；仅代表当时这条评论。'
        : platform === 'bilibili'
          ? '只有从访客列表查到同一评论编号，才标为访客可见。可在互动记录中复查，无需重发。'
          : '平台受理不等于公开。请用其他账号查看原评论，不要反复重发。',
    },
  ];
  if (platform === 'bilibili') {
    const posts = account
      ? (state.dynamics?.posts ?? []).filter(
          (p) => p.accountId === account && p.status === 'sent' && p.dynamicId,
        )
      : [];
    const post = posts[0],
      mention = own.find((r) => r.mention) || posts.find((p) => p.mention);
    rows.push(
      {
        key: 'dynamic',
        label: '发布动态',
        state: post ? 'confirmed' : 'pending',
        value: post ? '动态已受理' : '尚无发布成功记录',
        detail: post
          ? stamp(post.attemptedAt ?? post.createdAt) + '；公开状态需从其他账号核对。'
          : '先开启动态发布；读取动态或开启开关不等于发布已验证。',
      },
      {
        key: 'mention',
        label: '@特别关注',
        state: mention ? 'confirmed' : 'pending',
        value: mention ? '已提交含@内容' : '尚未验证',
        detail: mention
          ? '已有带@内容的成功回执；对方是否收到通知仍未验证。'
          : '先绑定主人并允许主动 @。评论和动态共用每日次数，网页须核对所选账号。',
      },
    );
  }
  return rows;
}
function el<K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}
function prettyTime(value: string | number) {
  return new Date(value).toLocaleString();
}
export function mount(ctx: WebUiPanelContext, settingsMode = false) {
  const root = ctx.root;
  const saveConfig = async (_group: string, values: Record<string, unknown>) => {
    const result = await ctx.invoke<{ message: string }>('settings', [values]);
    feedback.textContent = result.message ?? '已保存，即时生效';
    feedback.hidden = false;
  };
  const feedback = el('p', '', 'sm-feedback');
  feedback.hidden = true;
  feedback.setAttribute('role', 'status');
  const expanded = new Set<string>(ctx.memo?.get<string[]>('expanded-videos', []) ?? []);
  function scrollHost(): HTMLElement {
    let n = root.parentElement;
    while (n) {
      if (/(auto|scroll)/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight)
        return n;
      n = n.parentElement;
    }
    return (document.scrollingElement ?? document.documentElement) as HTMLElement;
  }
  root.classList.add('socialmedia-desk');
  let evidenceSnapshot: Snapshot | undefined;
  const readProofs = new Map<string, CommentReadProof>(
    Object.entries(ctx.memo?.get<Record<string, CommentReadProof>>('read-checks', {}) ?? {}),
  );
  const evidenceViews = new Map<string, { summary: HTMLElement; body: HTMLDListElement }>();
  function usageChecks(id: string) {
    const box = fold('使用检查', 'sm-subsection sm-readiness');
    box.dataset.platform = id;
    const count = el('span', '', 'sm-fold-status'),
      body = el('dl');
    box.querySelector('summary')!.append(count);
    box.append(
      body,
      el(
        'p',
        '依据当前账号的检查与历史回执显示。“已受理”不代表公开或通知已送达；这里不会自动发送测试内容。',
        'sm-muted',
      ),
    );
    evidenceViews.set(id, { summary: count, body });
    return box;
  }
  function loginGuide(id: string) {
    const box = fold('登录、验证码与验证结果', 'sm-subsection sm-setup-guide'),
      list = el('ol');
    const steps =
      id === 'bilibili'
        ? [
            '网页登录时，点「打开B站网页登录」，在专用窗口完成登录或安全验证，核对头像和昵称。',
            '回到这里点「完成B站网页登录」，再点「检查登录」核对账号。不要把验证码或登录资料发给 Bot。',
            '“检查网页发评”只检查网页和评论框，不会真实发送。“立即同步”读取评论通知，不代表已经回复。',
            '动态发布和主动@的开关只是授权。实际发送后才有回执；公开可见与@通知送达还需单独核对。',
          ]
        : [
            '点击“打开登录／验证窗口”，在独立 Edge 登录。',
            '在官网手动完成验证后，回到这里点“完成登录并检查后台”。',
            '在“读取与连接检查”检查推荐流，或填作品链接测试评论。后台遇到验证时可在连接选项中使用兼容窗口模式。',
            '读取检查不会公开发送。正常发评后查看回执；结果未知时不要重复提交，先去原作品或其他账号核对。',
          ];
    for (const step of steps) list.append(el('li', step));
    box.append(list);
    return box;
  }
  function renderEvidence(state: Snapshot) {
    evidenceSnapshot = state;
    for (const [id, view] of evidenceViews) {
      const rows = connectionEvidence(state, id, readProofs.get(id));
      view.summary.textContent =
        rows.filter((r) => r.state === 'confirmed').length + '项已有结果 / ' + rows.length + '项';
      view.body.replaceChildren();
      for (const row of rows) {
        const term = el('dt', row.label),
          value = el('dd');
        value.dataset.state = row.state;
        value.append(el('span', row.value, 'sm-evidence-value'), el('small', row.detail));
        view.body.append(term, value);
      }
    }
  }

  function fold(title: string, cls = 'sm-subsection') {
    const details = el('details', undefined, cls);
    details.append(el('summary', title));
    return details;
  }
  const header = el('header', undefined, 'sm-tv-heading');
  const headingText = el('div', undefined, 'sm-brand');
  headingText.append(el('h2', '小鲸鱼爱冲浪'), el('p', settingsMode ? '平台与画面设置' : '互动记录', 'sm-muted'));
  const idleClock = el('div', undefined, 'sm-idle-clock');
  const clockLabel = el('span', '本轮空闲时长', 'sm-clock-label');
  const clockValue = el('strong', '等待同步', 'sm-clock-value');
  clockValue.setAttribute('role', 'timer');
  clockValue.setAttribute('aria-label', '本轮空闲时长');
  idleClock.append(clockLabel, clockValue);
  header.append(headingText, idleClock);
  let idleSample: { seconds: number; at: number; idle: boolean } | undefined;
  function updateIdleClock() {
    const age = idleSample ? Math.max(0, Math.floor((Date.now() - idleSample.at) / 1000)) : 0;
    const state = !idleSample || age > 30 ? 'waiting' : idleSample.idle ? 'idle' : 'busy';
    idleClock.dataset.state = state;
    const seconds = (idleSample?.seconds ?? 0) + age;
    const display = state === 'idle'
      ? [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
        .map(v => String(v).padStart(2, '0')).join(':')
      : state === 'busy' ? '忙碌中' : '等待同步';
    if (clockValue.textContent !== display) clockValue.textContent = display;
  }
  ctx.interval(updateIdleClock, 1000);
  const capabilities = fold('平台能力与限制 · B站 / 抖音 / 小红书 / 贴吧', 'sm-subsection sm-capabilities');
  capabilities.append(
    el(
      'p',
      '各平台的能力不同。展开查看当前支持范围；开启平台或发布权限不会解锁尚未接入的功能。',
      'sm-muted',
    ),
  );
  for (const [id, title, rows] of [
    [
      'bilibili',
      '哔哩哔哩',
      [
        ['可用', '视频详情、评论与楼中楼；可用字幕、可选画面采样；回复及@通知、特别关注与闲逛。'],
        [
          '边界',
          '动态读取、纯文字动态发布和主动 @ 为实验功能。发布回执、访客可见和 @ 通知送达需分别核对。画面采样另需 FFmpeg。',
        ],
      ],
    ],
    [
      'douyin',
      '抖音',
      [
        [
          '可用',
          '官网可访问的视频、图文与评论；精确楼中楼回复、推荐流闲逛、特别关注；本地指定群的监听与发言。',
        ],
        ['边界', '完整字幕和全站回复通知未接入。评论 @ 与主人私信的视频分享可在抖音设置中单独试用。群聊仅监听指定群。'],
      ],
    ],
    ...(['xiaohongshu', 'tieba'] as const).map(id => [
      id,
      id === 'xiaohongshu' ? '小红书' : '百度贴吧 · 实验',
      [
        ['可用', '登录绑定后可自动刷帖、浏览主人作品，以及读取官网可见的正文和评论。'],
        ['边界', id === 'xiaohongshu' ? '易风控：已有用户反馈账号被限制发言。公开评论和回复可能受限，可只开启浏览。' : '部分作品或功能会受登录、验证和官网页面影响。评论回复需单独授权。'],
      ],
    ] as const),
  ] as const) {
    const section = el('article', undefined, 'sm-platform sm-capability-platform');
    section.dataset.platform = id;
    const list = el('dl');
    for (const [label, description] of rows) list.append(el('dt', label), el('dd', description));
    section.append(el('h3', title), list);
    capabilities.append(section);
  }
  capabilities.append(
    el(
      'p',
      '使用须知：各平台分别登录、设置特别关注并授权发评。新评论采用有限范围轮询，不是全量实时推送；返回评论编号只代表平台受理，不保证其他账号可见。浏览器后台模式仍会占用资源；抖音默认任务结束立即释放，登录资料保留。',
      'sm-muted',
    ),
  );
  const alert = el('p', '', 'sm-alert');
  alert.setAttribute('role', 'status');
  alert.setAttribute('aria-live', 'polite');
  alert.hidden = true;

  const controls = el('div', undefined, 'sm-controls');
  function toggle(label: string, key: string) {
    const wrap = el('label', undefined, 'sm-toggle');
    const input = el('input');
    input.type = 'checkbox';
    input.addEventListener(
      'change',
      () =>
        void perform(async () => {
          await saveConfig('world:socialmedia', { [key]: input.checked });
          await refresh();
        }),
      { signal: ctx.signal },
    );
    wrap.append(input, document.createTextNode(label));
    controls.append(wrap);
    return input;
  }
  const enabled = toggle('启用 B站', 'worlds.socialmedia.platforms.bilibili.enabled');
  const notificationsToggle = toggle('接收评论通知', 'worlds.socialmedia.platforms.bilibili.monitor.enabled');
  const posting = toggle('允许公开发评论', 'worlds.socialmedia.platforms.bilibili.posting.enabled');
  const roamingEnabled = toggle('允许空闲时闲逛（全部平台）', 'worlds.socialmedia.roaming.enabled');
  const hint = el('p', '允许发评论后，Bot可自行决定回应；内容会发布到B站。', 'sm-muted');
  const accountSection = el('section', undefined, 'sm-config-section sm-platform-card');
  accountSection.dataset.platform = 'bilibili';
  const connectionSummary = el('p', '正在读取连接状态…', 'sm-summary');
  accountSection.append(el('h3', '哔哩哔哩 · 账号与交流'), connectionSummary, controls, hint);
  const connectionResults = el('div', undefined, 'sm-connection-results');
  connectionResults.setAttribute('aria-label', '连接检查结果');
  connectionResults.setAttribute('aria-live', 'polite');
  const diagnosticRows = new Map<string, HTMLParagraphElement>();
  function diagnosticButton(
    label: string,
    working: string,
    action: () => Promise<{ detail: string; status?: string }>,
  ) {
    const row = el('p');
    row.hidden = true;
    row.setAttribute('role', 'status');
    diagnosticRows.set(label, row);
    connectionResults.append(row);
    const b = button(label, async () => {
      row.hidden = false;
      row.dataset.state = 'checking';
      row.textContent = label + ' · ' + working;
      b.textContent = label + '…';
      b.setAttribute('aria-busy', 'true');
      try {
        const result = await action();
        if (!ctx.signal.aborted) {
          row.dataset.state = result.status ?? 'success';
          row.textContent = label + ' · ' + result.detail + ' · ' + new Date().toLocaleTimeString();
        }
      } catch (e) {
        if (!ctx.signal.aborted) {
          row.dataset.state = 'error';
          row.textContent =
            label + ' · ' + (e instanceof Error ? e.message : '检查未完成，请稍后重试');
        }
      } finally {
        b.textContent = label;
        b.removeAttribute('aria-busy');
      }
    });
    return b;
  }
  const toolbar = el('div', undefined, 'sm-toolbar');
  function button(label: string, action: () => Promise<void>, parent: HTMLElement = toolbar) {
    const b = el('button', label);
    b.type = 'button';
    b.onclick = () => { if (!ctx.signal.aborted) void perform(action, b); };
    parent.append(b);
    return b;
  }
  const loginBox = el('section', undefined, 'sm-login');
  loginBox.hidden = true;
  const qrImage = el('img');
  qrImage.alt = '使用哔哩哔哩手机客户端扫码登录';
  qrImage.width = 220;
  qrImage.height = 220;
  const qrHint = el('p', '请用 B站 App 扫码，并在手机上确认。');
  loginBox.append(qrImage, qrHint);
  let qrActive = false;
  let qrPolling = false;
  let qrRevision = 0;
  function clearQr() {
    qrRevision++;
    qrActive = false;
    loginBox.hidden = true;
    qrImage.removeAttribute('src');
  }
  let refreshing = false;
  const qrButton = button('扫码登录', async () => {
    if (qrButton.hidden) return;
    clearQr();
    const revision = qrRevision;
    const q = await ctx.invoke<{ image: string }>('login');
    if (ctx.signal.aborted || revision !== qrRevision) return;
    if (!q.image.startsWith('data:image/png;base64,')) throw new Error('二维码格式异常');
    qrImage.src = q.image;
    loginBox.hidden = false;
    qrHint.textContent = '请用 B站 App 扫码，并在手机上确认。';
    qrActive = true;
  });
  qrButton.hidden = true;
  diagnosticButton('检查登录', '正在核对登录…', async () => {
    const account = await ctx.invoke<{ id: string; name: string }>('connect');
    await refresh();
    return { detail: '登录有效 · ' + account.name + '（UID ' + account.id + '）' };
  });
  const suggestions = fold('相关推荐与合集');
  const suggestionBar = el('div', undefined, 'sm-public-search');
  const suggestionInput = el('input');
  suggestionInput.placeholder = 'BV 号或 B 站视频链接';
  suggestionInput.setAttribute('aria-label', '推荐来源视频');
  suggestionBar.append(suggestionInput);
  const suggestionStatus = el('p', '', 'sm-muted');
  suggestionStatus.setAttribute('role', 'status');
  const suggestionGroups = el('div', undefined, 'sm-bili-suggestions');
  suggestions.append(
    el('p', '查看播放页右侧的视频，点标题可以接着逛。这里只预览，不发言。', 'sm-muted'),
    suggestionBar, suggestionStatus, suggestionGroups,
  );
  type Suggestion = { id: string; title: string; author?: string; duration?: string };
  async function previewSuggestions(input: string) {
    if (suggestionInput.disabled) return;
    suggestionGroups.replaceChildren();
    suggestionInput.value = input.trim();
    if (!suggestionInput.value) {
      suggestionStatus.textContent = '先填一个视频，或点上方「看看下一条推荐」自动填入。';
      suggestionInput.focus();
      return;
    }
    suggestionInput.disabled = previewButton.disabled = true;
    suggestionStatus.textContent = '正在读取播放页…';
    try {
      const result = await ctx.invoke<{ fromVideo: string; related: Suggestion[]; collection: Suggestion[] }>(
        'biliSuggestionsCheck', [suggestionInput.value],
      );
      if (ctx.signal.aborted) return;
      suggestionInput.value = result.fromVideo;
      suggestionStatus.textContent = result.related.length || result.collection.length
        ? '来自 ' + result.fromVideo
        : '这次没有读到可继续浏览的视频，可以换一条试试。';
      for (const [label, items] of [['相关推荐', result.related], ['同一合集', result.collection]] as const) {
        if (!items.length) continue;
        const list = el('ul', undefined, 'sm-public-matches');
        for (const item of items) {
          const li = el('li');
          const pick = button(item.title || item.id, () => previewSuggestions(item.id), li);
          const info = [item.author, item.duration].filter(Boolean).join(' · ');
          if (info) pick.append(el('small', info, 'sm-muted'));
          list.append(li);
        }
        const group = el('section');
        group.append(el('h4', label), list);
        suggestionGroups.append(group);
      }
    } catch (error) {
      suggestionStatus.textContent = error instanceof Error ? error.message : '读取失败，请稍后再试。';
    } finally {
      suggestionInput.disabled = previewButton.disabled = false;
    }
  }
  const previewButton = button('查看推荐与合集', () => previewSuggestions(suggestionInput.value), suggestionBar);
  suggestionInput.onkeydown = event => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      previewButton.click();
    }
  };
  diagnosticButton('看看下一条推荐', '正在读取 B 站首页推荐…', async () => {
    const result = await ctx.invoke<{ detail: string; id: string }>('biliFeedCheck');
    if (result.id && !suggestionInput.value.trim()) suggestionInput.value = result.id;
    return result;
  });
  const browserDiagnostic = diagnosticButton(
    '检查网页发评',
    '正在打开官方页面并检查评论框，最多约60秒；不会发送评论…',
    async () => {
      const result = await ctx.invoke<{ detail: string }>('browserCheck');
      await refresh();
      return result;
    },
  );
  diagnosticButton('立即同步', '正在读取评论通知…', async () => {
    const result = await ctx.invoke<{ operation: { status: string; detail: string } }>('sync');
    await refresh();
    return result.operation;
  });
  const logoutButton = button('退出登录', async () => {
    clearQr();
    await ctx.invoke('logout');
    await refresh();
  });
  const credentials = el('details');
  credentials.hidden = true;
  credentials.append(el('summary', '已有登录 Cookie（可选）'));
  const secret = el('textarea');
  secret.setAttribute('aria-label', 'B站登录 Cookie');
  secret.autocomplete = 'off';
  secret.spellcheck = false;
  secret.placeholder = '仅在本机保存，不会进入模型上下文';
  credentials.append(secret);
  button(
    '保存并检查',
    async () => {
      if (credentials.hidden) return;
      clearQr();
      const value = secret.value;
      secret.value = '';
      await ctx.invoke('cookie', [value]);
      await refresh();
    },
    credentials,
  );
  credentials.append(
    el('p', '优先使用扫码登录。Cookie 等同账号凭证，不要发到聊天或截图里。', 'sm-muted'),
  );
  const roamSection = el('section', undefined, 'sm-roaming sm-roaming-master');
  const roamSummary = el('p', '', 'sm-muted');
  roamSummary.setAttribute('aria-live', 'polite');
  const roamPlatformStates = el('div', undefined, 'sm-roaming-states');
  const roundCounts = fold('各平台今日轮次');
  roundCounts.append(roamPlatformStates);
  roamSection.append(
    el('h3', '闲逛总开关'),
    roamingEnabled.parentElement!,
    roamSummary,
    roundCounts,
  );
  const hoursBox = fold('全平台活跃时段', 'sm-subsection sm-active-hours');
  const hoursBadge = el('span', '', 'sm-fold-status');
  hoursBox.querySelector('summary')!.append(hoursBadge);
  const hoursLabel = el('label', undefined, 'sm-toggle');
  const hoursOn = el('input');
  hoursOn.type = 'checkbox';
  hoursLabel.append(hoursOn, document.createTextNode('限制自动社交时段'));
  const hoursStatus = el('p', '', 'sm-muted');
  const hoursFields = el('div', undefined, 'sm-hours-fields');
  function clockInput(label: string) {
    const field = el('label', label);
    const input = el('input');
    input.type = 'time';
    field.append(input);
    hoursFields.append(field);
    return input;
  }
  const startTime = clockInput('开始');
  const endTime = clockInput('结束');
  function hourValues() {
    return {
      'worlds.socialmedia.activeHours.enabled': hoursOn.checked,
      'worlds.socialmedia.activeHours.start': startTime.value,
      'worlds.socialmedia.activeHours.end': endTime.value,
    };
  }
  let hoursDirty = false;
  function hoursEdited() {
    hoursDirty = true;
    refreshSaveHints();
    hoursFields.hidden = !hoursOn.checked;
  }
  hoursOn.addEventListener('change', hoursEdited, { signal: ctx.signal });
  for (const input of [startTime, endTime]) input.addEventListener('input', hoursEdited, { signal: ctx.signal });
  hoursBox.append(hoursLabel, hoursStatus, hoursFields);
  hoursBox.append(el('small', '支持跨午夜，起止相同表示全天。休息时保留评论待办，暂停新的闲逛、群聊通知和主动动态。'));
  function browserPlatform(id: 'douyin', title: string, description: string) {
    const section = el('section', undefined, 'sm-config-section sm-platform-card');
    section.dataset.platform = id;
    section.append(el('h3', title + ' · 账号与交流'), el('p', description, 'sm-muted'));
    const enabled = toggle(
      '启用' + title,
      'worlds.socialmedia.platforms.' + id + '.enabled',
    );
    const posting = toggle(
      '允许' + title + '公开发评',
      'worlds.socialmedia.platforms.' + id + '.posting.enabled',
    );
    const status = el('p', '尚未检查' + title + '连接', 'sm-summary');
    status.setAttribute('aria-live', 'polite');
    const hidingNote = el('p', '', 'sm-muted');
    hidingNote.hidden = true;
    const connection = el('div', undefined, 'sm-login-desk');
    const verificationNote = el('div', undefined, 'sm-verification');
    const reason = el('strong');
    verificationNote.append(reason, el('p', '在专用 Edge 手动验证，已登录无需再扫码。若官网没有提示，直接点「完成登录并检查后台」。'));
    verificationNote.hidden = true;
    verificationNote.setAttribute('role', 'status');
    const failureBox = fold('最近一次失败', 'sm-subsection sm-browser-failure');
    failureBox.hidden = true;
    const failureReport = el('pre', undefined, 'sm-failure-report');
    const copyStatus = el('small', '', 'sm-muted');
    copyStatus.setAttribute('aria-live', 'polite');
    failureBox.append(failureReport);
    button(
      '复制失败信息',
      async () => {
        try {
          if (!navigator.clipboard?.writeText) throw Error('Clipboard unavailable');
          await navigator.clipboard.writeText(failureReport.textContent ?? '');
          copyStatus.textContent = '已复制；不包含登录资料和本机路径。';
        } catch {
          copyStatus.textContent = '未能自动复制，可选中上方文字手动复制。';
        }
      },
      failureBox,
    );
    failureBox.append(
      copyStatus,
      el(
        'p',
        '等待设置是上限，不是窗口最短停留时间。这里保留最近失败，后续读取成功也不会抹掉；重启后重新记录。',
        'sm-muted',
      ),
    );
    const input = el('input');
    input.type = 'url';
    input.placeholder = '粘贴' + title + '完整作品链接或作品编号';
    input.setAttribute('aria-label', title + '读取测试的视频');
    const buttons = el('div', undefined, 'sm-toolbar');
    const actionButtons: HTMLButtonElement[] = [];
    let hasFeedback = false;
    let opening = false;
    let lastLoginOpen = false;
    const action = (label: string, method: string, read = false) => {
      const control = button(
        label,
        async () => {
          hasFeedback = true;
          status.dataset.state = 'notice';
          if (method !== id + 'Close' && !enabled.checked) {
            status.textContent = '请先勾选“启用' + title + '”，开关会立即保存。';
            return;
          }
          if (read && !input.value.trim()) {
            status.textContent = '请先粘贴' + title + '作品链接或作品编号，再检查读取。';
            input.focus();
            return;
          }
          opening = method === 'douyinLogin';
          for (const other of actionButtons) other.disabled = true;
          status.dataset.state = 'busy';
          status.textContent = opening
            ? '正在打开或切回专用 Edge… 如有抖音任务在运行，需等它结束。'
            : method === 'douyinFinishLogin' ? '正在核对登录账号和后台读取能力…'
            : read ? '正在读取指定作品和评论…' : label + '…';
          try {
            const accountId = evidenceSnapshot?.platforms.find((p) => p.id === id)?.account?.id;
            const r = await ctx.invoke<{ detail: string; commentCount?: number; backgroundReady?: boolean; navigationFailed?: boolean }>(
              method,
              read ? [input.value.trim()] : [],
            );
            if (read && typeof r.commentCount === 'number') {
              readProofs.set(id, {
                accountId,
                at: new Date().toISOString(),
                commentCount: r.commentCount,
              });
              ctx.memo?.set('read-checks', Object.fromEntries(readProofs));
            }
            opening = false;
            status.dataset.state = r.backgroundReady === false || r.navigationFailed ? 'notice' : 'done';
            status.textContent = r.detail;
            await refresh();
          } catch (e) {
            status.dataset.state = 'notice';
            status.textContent = e instanceof Error ? e.message : '操作未完成';
            throw e;
          } finally {
            opening = false;
            for (const other of actionButtons) other.disabled = false;
          }
        },
        buttons,
      );
      actionButtons.push(control);
      return control;
    };
    const loginButton = action(
      id === 'douyin' ? '打开登录／验证窗口' : '打开' + title + '登录窗口',
      id + 'Login',
    );
    const finishButton = action('完成登录并检查后台', id + 'FinishLogin');
    action('关闭' + title + '登录窗口', id + 'Close');
    const readButton = action('测试' + title + '读取', id + 'Check', true);
    const checks = fold('读取与连接检查', 'sm-subsection sm-connection-check');
    checks.append(el('p', '检查指定作品和评论，不会发布内容。', 'sm-muted'), input, readButton);
    if (id === 'douyin') {
      const feedButton = action('检查抖音推荐流', 'douyinFeedCheck');
      checks.append(
        feedButton,
        el(
          'p',
          '使用当前后台设置检查推荐流，不需要填写链接，不会发评。已登录不代表后台可用；官网要求验证时，点击上方“处理人工验证”。完成后检查后台，若仍被拦可在连接选项主动选择兼容窗口模式。兼容模式可能显示任务栏图标。',
          'sm-muted',
        ),
      );
    }
    const switches = el('div', undefined, 'sm-controls');
    switches.append(enabled.parentElement!, posting.parentElement!);
    connection.append(verificationNote, buttons, status, hidingNote);
    section.append(switches, connection, failureBox);
    return {
      section,
      checks,
      render(state: Snapshot) {
        const hiding = id === 'douyin' ? state.douyin?.windowHiding : undefined;
        hidingNote.hidden = !hiding?.enabled;
        if (hiding?.enabled)
          hidingNote.textContent =
            hiding.state === 'failed'
              ? (hiding.detail ?? '隐藏失败，已使用原兼容方式。')
              : hiding.active
                ? '兼容浏览器窗口已隐藏；任务结束仍退出。'
                : state.douyin?.loginOpen
                  ? '登录／验证窗口保持可见。'
                  : '隐藏兼容窗口已开启，浏览器按任务启动和退出。';
        const verification = id === 'douyin' ? state.douyin?.verification : undefined;
        verificationNote.hidden = !verification;
        if (id === 'douyin') {
          const open = !!state.douyin?.loginOpen;
          if (lastLoginOpen && !open && !actionButtons.some(b => b.disabled)) {
            hasFeedback = false;
            delete status.dataset.state;
          }
          lastLoginOpen = open;
          const retry = open && state.douyin?.loginNavigationFailed;
          loginButton.textContent = retry ? '重试加载抖音官网' : open ? '切回专用 Edge' : verification ? '处理人工验证' : '打开登录／验证窗口';
          loginButton.classList.toggle('sm-next-step', !open || !!retry);
          finishButton.classList.toggle('sm-next-step', open && !retry);
          if (opening && open) status.textContent = '专用 Edge 已打开，正在等待官网加载…';
          if (verification) {
            const text = (verification.paused ? '需人工验证 · 已暂停' : '原页面待核对') +
              (verification.pageTitle ? '「' + verification.pageTitle + '」' : '');
            if (reason.textContent !== text) reason.textContent = text;
          }
        }
        const failure = id === 'douyin' ? state.douyin?.lastFailure : undefined;
        failureBox.hidden = !failure;
        if (failure) {
          const report = [
            title + '最近失败',
            '时间：' + prettyTime(failure.at),
            '环节：' + failure.stage,
            '原因：' + failure.reason,
            '耗时：' + (Math.max(0, failure.elapsedMs) / 1000).toFixed(1) + '秒',
            '加载等待上限：' + failure.waitSeconds + '秒',
          ].join('\n');
          if (failureReport.textContent !== report) {
            failureReport.textContent = report;
            copyStatus.textContent = '';
          }
        }
        const p = state.platforms.find((p) => p.id === id);
        enabled.checked = p?.enabled ?? state.config?.platforms[id]?.enabled ?? false;
        posting.checked = p?.posting ?? state.config?.platforms[id]?.posting.enabled ?? false;
        if (!hasFeedback)
          status.textContent = !enabled.checked
            ? '勾选「启用抖音」后即可登录和读取'
            : p?.account
              ? '已登录 ' + p.account.name + (state.douyin?.loginOpen ? ' · 专用窗口已打开' : ' · 浏览器按需启动')
              : '已启用 · 尚未确认登录；可打开登录窗口或检查读取';
      },
    };
  }
  const dyControls = browserPlatform(
    'douyin',
    '抖音',
    '支持视频、图文和评论。主人私信、群聊和评论 @ 可单独设置。',
  );
  const douyinSection = dyControls.section;
  const settings = el('div', undefined, 'sm-settings');
  accountSection.append(
    toolbar,
    connectionResults,
    loginBox,
    suggestions,
  );
  const extraInputs = new Map<string, HTMLInputElement | HTMLSelectElement>();
  const dirtyExtras = new Set<string>();
  type SaveScope = 'bilibili' | 'douyin' | PublicPostPlatform | 'resources';
  const saveHints = new Map<string, { hint: HTMLElement; submit: HTMLButtonElement; title: string }>();
  let savingSettings = false;
  function settingScope(key: string): SaveScope {
    if (key.startsWith('worlds.socialmedia.media.')) return 'resources';
    if (
      key.startsWith('worlds.socialmedia.platforms.douyin.') ||
      key.startsWith('worlds.socialmedia.douyinBrowser.')
    )
      return 'douyin';
    const platform = key.split('.')[3];
    return isPublicPostPlatform(platform) ? platform : 'bilibili';
  }
  function refreshSaveHints() {
    const changed = [...dirtyExtras].map(settingScope);
    const shared = changed.filter(k => k === 'resources').length;
    for (const [id, { hint, submit, title }] of saveHints) {
      const local = changed.filter(k => k === id).length;
      const scopes = [local && title + ' ' + local + ' 项', shared && '全局画面 ' + shared + ' 项', hoursDirty && '全平台时段'].filter(Boolean);
      const bar = hint.parentElement!;
      bar.dataset.dirty = String(scopes.length > 0);
      platformButtons.get(id)!.dataset.edited = String(local > 0);
      submit.disabled = savingSettings || !scopes.length;
      submit.textContent = scopes.length > 1 ? '保存这些修改'
        : shared ? '保存画面设置' : hoursDirty ? '保存时段' : '保存' + title + '设置';
      hint.textContent = savingSettings ? '正在保存…' : scopes.length ? '待保存 · ' + scopes.join('、') : '无待保存修改';
    }
  }

  const ownerReplySection = el('section', undefined, 'sm-subsection');
  ownerReplySection.append(el('h4', '主人 @ 我的回复额度'),
    el('p', '按 B 站特别关注绑定的账号识别。主人在别人作品下 @ 我或回复我时共用此限额；普通用户每人每天最多 5 条。主人自己作品的评论区单独计数。', 'sm-muted'));
  const extraSection = el('details', undefined, 'sm-subsection sm-platform-limits');
  extraSection.append(
    el('summary', '回应与发布额度'),
    el(
      'p',
      '主人评论自动回应单独计账，不占这里的普通额度；普通通知与闲逛分别计数，共用普通发布上限，普通渠道同一人每天最多五条（B站绑定主人在其他作品下的通知可单独调高）。',
      'sm-muted',
    ),
  );
  const focusSection = el('details', undefined, 'sm-subsection sm-platform-focus');
  focusSection.append(
    el('summary', 'B站特别关注'),
    el(
      'p',
      '自己填写主人账号。昵称重名时按最早主动联系记录固定UID；绑定不授予评论者额外权限。',
      'sm-muted',
    ),
  );
  const biliFocusStatus = el('p', '', 'sm-muted');
  focusSection.append(biliFocusStatus);
  const douyinFocusSection = el('details', undefined, 'sm-subsection sm-platform-focus');
  douyinFocusSection.append(
    el('summary', '抖音特别关注'),
    el(
      'p',
      '填写你自己的主人抖音号或完整主页，与B站独立。更换Bot小号不会改变这里指定的主人；评论者不能修改绑定。',
      'sm-muted',
    ),
  );
  const douyinFocusStatus = el('p', '', 'sm-muted');
  douyinFocusSection.append(douyinFocusStatus);
  const resourceSection = el('section', undefined, 'sm-config-section sm-visual-card');
  const visualKeys = {
    calls: 'worlds.socialmedia.media.maxDailyVisualCalls',
    frames: 'worlds.socialmedia.media.maxFrames',
    video: 'worlds.socialmedia.media.maxVideoFrames',
    unlimited: 'worlds.socialmedia.media.unlimitedDailyVisualCalls',
  };
  const videoModes = [
    {
      label: '低 · 扫一眼', video: 2, detail: '最多 2 帧 · 快速省钱',
      use: '看题材或认个场景，适合去评论区接句话。容易漏掉剧情转折。',
    },
    {
      label: '中 · 日常推荐', video: 9, detail: '最多 9 帧 · 通常一张分镜',
      use: '适合日常看作品。五分钟视频约取 9 帧，可以顺着时间看大致过程。',
    },
    {
      label: '高 · 看仔细', video: 12, detail: '取帧较多 · 超过 9 帧分两张',
      use: '最多 12 帧，适合细看教程或多场景片段。取帧更慢，送给模型的图片可能更多；日常可用中档。',
    },
  ] as const;
  const visualPresets = el('div', undefined, 'sm-presets sm-visual-presets');
  visualPresets.setAttribute('role', 'group');
  visualPresets.setAttribute('aria-label', '视频抽帧档位');
  const visualCustom = fold('自定义次数和张数', 'sm-subsection sm-visual-custom');
  const visualToday = el('p', '正在读取今日用量…', 'sm-visual-today');
  let lastVisualLimit = RESOURCE_DEFAULTS.maxDailyVisualCalls;
  function visualField(key: string) {
    return extraInputs.get(key) as HTMLInputElement;
  }
  function changeNumber(key: string, value: number) {
    const input = visualField(key);
    input.value = String(value);
    input.dispatchEvent(new Event('input'));
  }
  const visualToggle = el('button', '关闭画面', 'sm-visual-toggle');
  visualToggle.type = 'button';
  visualToggle.addEventListener('click', () => {
    const current = Number(visualField(visualKeys.calls).value);
    if (current > 0) lastVisualLimit = current;
    changeNumber(visualKeys.calls, current > 0 ? 0 : lastVisualLimit);
  }, { signal: ctx.signal });
  const videoButtons = videoModes.map(mode => {
    const option = el('button');
    option.type = 'button';
    option.append(el('strong', mode.label), el('span', mode.detail), el('small', mode.use));
    option.addEventListener('click', () => {
      changeNumber(visualKeys.video, mode.video);
    }, { signal: ctx.signal });
    visualPresets.append(option);
    return option;
  });
  function syncVisualControls() {
    const daily = visualField(visualKeys.calls);
    const video = visualField(visualKeys.video);
    const unlimited = visualField(visualKeys.unlimited);
    if (!daily?.value || !video?.value || !unlimited) return;
    const limit = Number(daily.value);
    visualToggle.textContent = limit === 0 ? '开启画面' : '关闭画面';
    daily.disabled = unlimited.checked && limit > 0;
    videoButtons.forEach((option, index) => {
      option.setAttribute('aria-pressed', String(Number(video.value) === videoModes[index].video));
    });
  }
  const visualHeading = el('div', undefined, 'sm-visual-heading');
  visualHeading.append(el('h3', '全平台画面默认值'), visualToggle);
  resourceSection.append(
    visualHeading,
    el('p', '按视频时长取帧，短片会少取。图片会增加模型输入，抽帧也占用本机资源。只回评论时可先读文字。', 'sm-muted'),
    visualToday, visualPresets, visualCustom,
  );
  const resourceAdvanced = fold('高级 · 图片大小、缓存和 FFmpeg');
  resourceSection.append(resourceAdvanced);
  const resourceStatus = el('p', '', 'sm-muted'),
    resourceFeedback = el('p', '', 'sm-muted');
  resourceAdvanced.append(resourceStatus);
  resourceSection.append(resourceFeedback);
  button(
    '清理图片缓存',
    async () => {
      resourceFeedback.textContent = '正在清理本World图片缓存…';
      const r = await ctx.invoke<{ removed: number }>('clearMediaCache');
      resourceFeedback.textContent =
        '已清理' + r.removed + '份本World图片缓存；历史附件与累计预算保留。';
      await refresh();
    },
    resourceSection,
  );
  button(
    '清理浏览器网络缓存',
    async () => {
      resourceFeedback.textContent = '正在清理网络缓存；若有访问正在进行，等本次访问结束后处理…';
      const r = await ctx.invoke<{ results: Array<{ detail: string }> }>('clearBrowserCache');
      resourceFeedback.textContent = r.results.map((x) => x.detail).join(' ');
    },
    resourceSection,
  );
  button(
    '归档旧发言记录',
    async () => {
      const r = await ctx.invoke<{ history: { archived: number } }>('maintainResources');
      resourceFeedback.textContent =
        '已归档' + r.history.archived + '条旧记录；完整回执和防重信息保留。';
      await refresh();
    },
    resourceSection,
  );
  const maintenance = fold('缓存与记录维护', 'sm-subsection sm-maintenance');
  for (const b of [...resourceSection.children])
    if (b instanceof HTMLButtonElement) maintenance.append(b);
  maintenance.append(resourceFeedback);
  resourceSection.append(maintenance);
  const advanced = fold('连接选项', 'sm-subsection sm-platform-advanced');
  const douyinLimits = fold('发言额度', 'sm-subsection sm-platform-limits');
  const douyinAdvanced = fold('连接选项', 'sm-subsection sm-platform-advanced');
  function statusBadge(section: HTMLDetailsElement) {
    const badge = el('span', '', 'sm-fold-status');
    section.querySelector('summary')!.append(badge);
    return badge;
  }
  const douyinNotifications = fold('评论 @ 与私信分享', 'sm-subsection sm-intake-settings');
  const intakeBadge = statusBadge(douyinNotifications);
  const douyinIntakeStatus = el('p', '', 'sm-setting-note');
  douyinNotifications.append(
    el('p', '这两个开关可以单独使用，只在本次运行有效。', 'sm-muted'),
    douyinIntakeStatus,
  );
  const ownerChatSettings = fold('主人私信监听', 'sm-subsection sm-owner-chat-settings');
  const ownerSettingsBadge = statusBadge(ownerChatSettings);
  const ownerChatSettingStatus = el('p', '', 'sm-muted');
  ownerChatSettings.append(ownerChatSettingStatus);
  const groupSection = fold('群聊监听', 'sm-subsection sm-group-settings');
  const groupBadge = statusBadge(groupSection);
  const groupAdvanced = fold('高级设置 · 群聊频率', 'sm-subsection sm-group-advanced');
  groupSection.append(groupAdvanced);
  const groupStatus = el('p', '尚未开启群聊监听', 'sm-muted');
  groupSection.append(
    groupStatus,
    el(
      'p',
      '只监听你填写的群。首次保存后检查，固定真实会话；旧消息只作上下文。群越多、间隔越短，后台读取越频繁。默认查完释放浏览器；没有新消息就不会反复唤醒小K。',
      'sm-muted',
    ),
  );
  button(
    '保存后检查群连接',
    async () => {
      await perform(async () => {
        const r = await ctx.invoke<{ message: string }>('groupCheck');
        feedback.textContent = r.message;
        feedback.hidden = false;
        await refresh();
      });
    },
    groupSection,
  );
  const bindingActions = el('div');
  groupSection.append(bindingActions);
  let bindingDigest = '';
  function renderBindingActions(groups: NonNullable<Snapshot['groupChat']>['groups']) {
    const digest = JSON.stringify(groups.map((g) => [g.id, g.name]));
    if (digest === bindingDigest) return;
    bindingDigest = digest;
    bindingActions.replaceChildren();
    for (const g of groups) {
      const row = el('div', undefined, 'sm-subsection');
      row.append(el('p', g.name + ' · ' + g.id, 'sm-muted'));
      button(
        '重新核对并绑定',
        async () => {
          await perform(async () => {
            const p = await ctx.invoke<{
              token: string;
              previous?: { name: string; accountId: string };
              proposed: { name: string; accountId: string };
            }>('groupPreview', [g.id]);
            const review = el('div', undefined, 'sm-entry');
            review.append(
              el(
                'p',
                '旧绑定：' +
                  (p.previous
                    ? p.previous.name + ' · 账号…' + p.previous.accountId.slice(-10)
                    : '尚未绑定'),
              ),
              el(
                'p',
                '本次检查：' + p.proposed.name + ' · 账号…' + p.proposed.accountId.slice(-10),
              ),
              el('small', '请核对群名和账号。采用后，旧记录归档保留；本次历史消息不补回。'),
            );
            button(
              '采用本次检查结果',
              async () => {
                await perform(async () => {
                  await ctx.invoke('groupRebind', [g.id, p.token]);
                  review.remove();
                  await refresh();
                });
              },
              review,
            );
            button(
              '取消',
              async () => {
                review.remove();
              },
              review,
            );
            row.append(review);
          });
        },
        row,
      );
      bindingActions.append(row);
    }
  }
  const biliSocial = fold('动态与主动 @', 'sm-subsection sm-bili-social');
  const biliSocialAdvanced = fold(
    '高级设置 · 动态频率与 @',
    'sm-subsection sm-bili-social-advanced',
  );
  const dynamicFeedback = el(
    'p',
    '动态读取、纯文字发布和主动 @ 为实验功能，各自单独开启。发布后分别核对访客能否看到、对方是否收到 @。',
    'sm-muted',
  );
  biliSocial.append(dynamicFeedback);
  const readDynamicsButton = button(
    '读取特别关注的最新动态',
    async () => {
      dynamicFeedback.textContent = '正在通过官网读取动态…';
      try {
        const r = await ctx.invoke<{ items: PublicDynamic[] }>('readDynamics', [
          { action: 'list', scope: 'focus', limit: 5 },
        ]);
        dynamicFeedback.textContent =
          '已读取' + r.items.length + '条动态；完整范围以官网返回为准。';
        await refresh();
      } catch (e) {
        dynamicFeedback.textContent = e instanceof Error ? e.message : '动态读取未完成';
        throw e;
      }
    },
    biliSocial,
  );
  const biliFocusTiming = fold('检查范围与频率');
  const douyinFocusTiming = fold('检查范围与频率');
  focusSection.append(biliFocusTiming);
  douyinFocusSection.append(douyinFocusTiming);
  const isFocusPrimary = (path: string) =>
    /\.(enabled|account|autoReplyNewComments|replyExistingComments)$/.test(path);
  const roamCards = new Map<string, HTMLDetailsElement>();
  const roamFields = new Map<string, HTMLDetailsElement>();
  const roamStatuses = new Map<string, HTMLParagraphElement>();
  for (const [id, title] of [
    ['bilibili', 'B站'],
    ['douyin', '抖音'],
    ...POST_PLATFORMS.map(id => [id, PUBLIC_POST_NAMES[id]] as const),
  ] as const) {
    const card = fold(title + '活跃度', 'sm-subsection sm-platform-roaming'),
      status = el('p', '', 'sm-muted');
    const choices = el('div', undefined, 'sm-presets sm-presets-compact');
    for (const [key, label] of [
      ['light', '轻量'],
      ['balanced', '均衡'],
      ['active', '活跃'],
      ['free', '放养'],
    ] as const) {
      const values = ROAMING_PRESETS[key];
      const b = button(
        label,
        async () => {
          const patch = Object.fromEntries(
            Object.entries(values).map(([k, v]) => [
              'worlds.socialmedia.platforms.' + id + '.roaming.' + k,
              v,
            ]),
          );
          await saveConfig('world:socialmedia', patch);
          for (const k of Object.keys(patch)) dirtyExtras.delete(k);
          refreshSaveHints();
          await refresh();
        },
        choices,
      );
      b.dataset.roamPreset = key;
      b.replaceChildren(
        el('strong', label),
        el('small', key === 'free' ? '阅读不限量 · 高消耗' : values.maxDailySessions + '轮/天'),
        el('small', '空闲 ' + values.idleMinutes + ' 分钟 · 间隔 ' + values.minIntervalMinutes + ' 分钟'),
        el('small', {
          light: '空闲很久才逛，适合减少后台请求。',
          balanced: '偶尔主动看新内容，适合日常。',
          active: '更常看看有什么新内容，后台请求会增多。',
          free: '空闲时可能多次唤醒小K。模型请求和网页访问都会变多，发评额度仍生效。',
        }[key]),
      );
    }
    const fields = fold('自定义等待与额度');
    card.append(
      status,
      el(
        'p',
        '点选立即应用本平台的等待时间与闲逛额度，覆盖这些项目的手动调整。不会开启发言权限。',
        'sm-muted',
      ),
      choices,
      fields,
    );
    roamCards.set(id, card);
    roamFields.set(id, fields);
    roamStatuses.set(id, status);
  }
  type NumberPreset = readonly [number, string, string];
  const numberPresets: Record<string, readonly NumberPreset[]> = {
    maxDailyVisualCalls: [
      [8, '8 次 · 偶尔看', '适合控制每日视觉用量。'],
      [20, '20 次 · 日常推荐', '留给日常刷视频和翻几组图文。'],
      [40, '40 次 · 经常看', '适合多平台频繁观察。'],
    ],
    maxFrames: [
      [1, '1 张 · 先看一张', '适合扫封面或开头。'],
      [2, '2 张 · 日常推荐', '兼顾开头和下一张内容。'],
      [6, '6 张 · 多看几张', '适合连贯图文，单次送给模型的图会更多。'],
    ],
    pageWaitSeconds: [
      [20, '20 秒 · 尽快返回', '页面通常很快时用，慢页面容易超时。'],
      [45, '45 秒 · 日常推荐', '适合大多数作品和评论区。'],
      [90, '90 秒 · 网络较慢', '给长时间加载的页面更多机会，加载完就继续。'],
    ],
    maxImageKB: [
      [256, '256 KB · 省空间', '适合大致看画面，小字可能变糊。'],
      [512, '512 KB · 日常推荐', '兼顾分镜可读性和附件体积。'],
      [1024, '1024 KB · 保留细节', '适合字幕和图中文字，附件可能更大。'],
    ],
    cacheDays: [
      [3, '3 天 · 少占空间', '适合很少回看旧作品。'],
      [7, '7 天 · 日常推荐', '一周内回看可以复用缓存。'],
      [14, '14 天 · 经常回看', '减少重复下载，缓存可能留得更久。'],
    ],
    maxCacheMB: [
      [64, '64 MB · 轻量', '空间紧张时选，旧图更早退出缓存。'],
      [200, '200 MB · 日常推荐', '适合日常跨平台回看。'],
      [512, '512 MB · 经常回看', '适合重复打开很多作品。'],
    ],
    browserCacheMB: [
      [64, '64 MB · 轻量', '适合较少使用网页。'],
      [128, '128 MB · 日常推荐', '适合日常刷网页。'],
      [256, '256 MB · 频繁读取', '可以缓存更多网页资源。'],
    ],
    historyDays: [
      [30, '30 天 · 最近一个月', '更早记录较早归档。'],
      [90, '90 天 · 日常推荐', '近期视图保留较长时间。'],
      [180, '180 天 · 回看半年', '较久以前的详细发言留在近期区更久。'],
    ],
    minIntervalSec: [
      [30, '30 秒 · 回得较快', '适合需要及时跟上对话的场合。'],
      [60, '60 秒 · 日常推荐', '连续发言之间留出一点间隔。'],
      [180, '180 秒 · 放慢频率', '适合不希望密集发言的频道。'],
    ],
    pollIntervalSec: [
      [30, '30 秒 · 更及时', '更快发现消息，网页检查也更频繁。'],
      [60, '60 秒 · 日常推荐', '兼顾响应速度和后台请求。'],
      [180, '180 秒 · 少打扰', '后台请求更少，新消息可能晚一些出现。'],
    ],
    autoReplyIntervalMinutes: [
      [2, '2 分钟 · 回得更快', '适合新作品发布后集中看评论。'],
      [5, '5 分钟 · 日常推荐', '通常能及时发现新评论。'],
      [15, '15 分钟 · 减少检查', '适合更新较少的作品。'],
    ],
    intervalMinutes: [
      [15, '15 分钟 · 经常看看', '适合关注对象更新较频繁。'],
      [60, '60 分钟 · 日常推荐', '每小时看一次近期作品。'],
      [180, '180 分钟 · 偶尔看看', '减少后台检查，适合更新少的账号。'],
    ],
    maxDailyReplies: [
      [5, '5 条 · 少量回应', '适合只回复几条最相关的通知。'],
      [20, '20 条 · 日常', '给活跃评论区留出更多回应空间。'],
      [40, '40 条 · 通知多', '适合确实收到较多通知的账号。'],
    ],
    maxVideos: [
      [3, '3 个 · 只看最近', '适合更新少或只关心最近作品的账号。'],
      [8, '8 个 · 日常', '最近发布的多条作品都能纳入检查。'],
      [15, '15 个 · 追得更远', '检查范围更广，每轮读取可能更久。'],
    ],
  };
  const numberControls = new Map<string, { buttons: HTMLButtonElement[]; choices: readonly NumberPreset[] }>();
  function syncNumberPreset(path: string) {
    const control = numberControls.get(path);
    const input = extraInputs.get(path);
    if (!control || !input) return;
    control.buttons.forEach((option, index) => {
      option.disabled = input.disabled;
      option.setAttribute('aria-pressed', String(input.value === String(control.choices[index][0])));
    });
  }
  const visualCards = new Map(ROAMING_PLATFORMS.map(id => [id, fold('本站画面设置', 'sm-subsection')]));
  const learningCards = new Map(ROAMING_PLATFORMS.map(id => [
    id, fold('语料学习偏好', 'sm-subsection'),
  ]));
  const learningUsage = new Map(ROAMING_PLATFORMS.map(id => {
    const status = el('p', '', 'sm-muted');
    visualCards.get(id)!.append(status);
    return [id, status] as const;
  }));
  const platformOptionLabels: Record<string, string> = {
    inherit: '沿用全局设置', bounded: '本站独立限额', unlimited: '本站每日不限次数',
    off: '关闭', light: '低 · 偶尔参考', medium: '中 · 日常参考', strong: '高 · 优先参考',
  };
  const excluded = new Set([
    'worlds.socialmedia.deFishEnabled', 'worlds.socialmedia.deFishDisabled', 'worlds.socialmedia.deFishCustom',
    'worlds.socialmedia.platforms.douyin.enabled',
    'worlds.socialmedia.platforms.douyin.posting.enabled',
    'worlds.socialmedia.platforms.bilibili.enabled',
    'worlds.socialmedia.platforms.bilibili.monitor.enabled',
    'worlds.socialmedia.platforms.bilibili.posting.enabled',
    'worlds.socialmedia.focus.maxDailyActions',
    'worlds.socialmedia.platforms.douyin.focus.maxDailyActions',
  ]);
  for (const [path, prop] of Object.entries(SOCIALMEDIA_CONFIG_GROUP.schema.properties)) {
    if (path.startsWith('worlds.socialmedia.activeHours.') || path.startsWith('worlds.socialmedia.roaming.') || path.startsWith('worlds.socialmedia.experiments.') || excluded.has(path)) continue;
    const roamPath = path.match(
      /^worlds\.socialmedia\.platforms\.(bilibili|douyin|tieba|xiaohongshu)\.roaming\.(.+)$/,
    );
    const platformSetting = path.match(/^worlds\.socialmedia\.platforms\.(bilibili|douyin|tieba|xiaohongshu)\.(visualDaily|corpusWeight)$/);
    if (/^worlds\.socialmedia\.platforms\.(tieba|xiaohongshu)\./.test(path) && !roamPath && !platformSetting) continue;
    const ownerQuota = path === 'worlds.socialmedia.focus.outsideReplyLimit';
    const replyTotal = path === 'worlds.socialmedia.platforms.bilibili.posting.maxDailyReplies';
    const parent = ownerQuota ? ownerReplySection : replyTotal ? extraSection : platformSetting
      ? (platformSetting[2] === 'visualDaily' ? visualCards : learningCards).get(platformSetting[1] as typeof ROAMING_PLATFORMS[number])!
      :
      path.startsWith('worlds.socialmedia.platforms.bilibili.dynamics.') ||
      /^worlds\.socialmedia\.focus\.(allowMentions|maxDailyMentions)$/.test(path)
        ? ['enabled', 'allowPublishing', 'autonomousEnabled', 'allowMentions'].includes(
            path.split('.').at(-1)!,
          )
          ? biliSocial
          : biliSocialAdvanced
        : path.startsWith('worlds.socialmedia.platforms.douyin.chat.')
          ? ['enabled', 'allowSend', 'groups', 'activity', 'proactiveEnabled'].includes(
              path.split('.').at(-1)!,
            )
            ? groupSection
            : groupAdvanced
          : roamPath
            ? ['enabled', 'idleMinutes', 'minIntervalMinutes', 'forums'].includes(roamPath[2])
              ? roamCards.get(roamPath[1])!
              : roamFields.get(roamPath[1])!
            : path.startsWith('worlds.socialmedia.media.')
              ? path === visualKeys.unlimited
                ? resourceSection
                : path === visualKeys.calls || path === visualKeys.frames || path === visualKeys.video
                  ? visualCustom
                  : resourceAdvanced
              : path.startsWith('worlds.socialmedia.focus.')
                ? isFocusPrimary(path)
                  ? focusSection
                  : biliFocusTiming
                : path.startsWith('worlds.socialmedia.platforms.douyin.focus.')
                  ? isFocusPrimary(path)
                    ? douyinFocusSection
                    : douyinFocusTiming
                  : /^worlds\.socialmedia\.douyinIntake\.ownerChat(Mode)?$/.test(path) ? ownerChatSettings
                  : path.startsWith('worlds.socialmedia.douyinIntake.') ? douyinNotifications
                  : path.startsWith('worlds.socialmedia.platforms.douyin.') ||
                          path.startsWith('worlds.socialmedia.douyinBrowser.')
                        ? path.startsWith('worlds.socialmedia.douyinBrowser.')
                          ? douyinAdvanced
                          : douyinLimits
                        : /maxDailyComments|maxDailyReplies|minIntervalSec/.test(path)
                          ? extraSection
                          : advanced;
    const label = el('label', undefined, 'sm-config-field');
    const copy = el('span');
    copy.append(el('strong', ownerQuota ? '每天最多回复主人几次' : replyTotal ? '普通通知每日总额度' : prop.title));
    if (prop.description) copy.append(el('small', prop.description));
    if (prop.type === 'integer' && prop.minimum !== undefined && prop.maximum !== undefined)
      copy.append(el('small', ownerQuota ? '可填 0–100，或 -1 表示不限次数' : '可填 ' + prop.minimum + '–' + prop.maximum));
    let input: HTMLInputElement | HTMLSelectElement;
    if (prop.enum) {
      const select = el('select');
      for (const v of prop.enum) {
        const o = el(
          'option',
          platformSetting ? platformOptionLabels[v] ?? v :
          v === 'fast' ? '快速 · 有变化提前检查' : v === 'light' ? '节能 · 约 30 秒' :
          v === 'quiet'
            ? '安静'
            : v === 'balanced'
              ? '均衡'
              : v === 'active'
                ? '活跃'
                : v === 'browser'
                  ? '官网评论框（推荐）'
                  : v === 'api'
                    ? '接口（实验）'
                    : v === 'free'
                      ? '放养 · 阅读不限量'
                      : v === 'bounded'
                        ? '按额度闲逛'
                        : v,
        );
        o.value = v;
        select.append(o);
      }
      input = select;
    } else {
      const field = el('input');
      field.type =
        prop.type === 'boolean' ? 'checkbox' : prop.type === 'integer' ? 'number' : 'text';
      if (roamPath?.[2] === 'forums') field.placeholder = '弱智吧，抗压背锅吧';
      if (prop.minimum !== undefined) field.min = String(prop.minimum);
      if (prop.maximum !== undefined) field.max = String(prop.maximum);
      input = field;
    }
    input.setAttribute('aria-label', prop.title);
    const help = [...copy.querySelectorAll('small')];
    if (help.length) {
      const idBase = (settingsMode ? 'sm-setting-' : 'sm-panel-') + path;
      help.forEach((line, index) => { line.id = idBase + '-' + index; });
      input.setAttribute('aria-describedby', help.map(line => line.id).join(' '));
    }
    input.addEventListener(
      'input',
      () => {
        dirtyExtras.add(path);
        if (input instanceof HTMLInputElement && input.type === 'checkbox') {
          const peerKey =
            path.endsWith('.focus.enabled') && !input.checked
              ? path.replace(/enabled$/, 'autoReplyNewComments')
              : path.endsWith('.focus.autoReplyNewComments') && input.checked
                ? path.replace(/autoReplyNewComments$/, 'enabled')
                : undefined;
          const peer = peerKey ? extraInputs.get(peerKey) : undefined;
          if (peerKey && peer instanceof HTMLInputElement && peer.checked !== input.checked) {
            peer.checked = input.checked;
            dirtyExtras.add(peerKey);
          }
        }
        refreshSaveHints();
        if (path === visualKeys.calls || path === visualKeys.frames || path === visualKeys.video || path === visualKeys.unlimited)
          syncVisualControls();
        syncNumberPreset(path);
        if (path === visualKeys.unlimited) syncNumberPreset(visualKeys.calls);
        feedback.hidden = true;
      },
      { signal: ctx.signal },
    );
    extraInputs.set(path, input);
    label.append(copy, input);
    if (path === visualKeys.unlimited) {
      label.classList.add('sm-visual-unlimited');
      resourceSection.insertBefore(label, visualCustom);
    } else parent.append(label);
    const key = path.split('.').at(-1)!;
    const presetKey = key === 'intervalSec' || key === 'pollSeconds' ? 'pollIntervalSec' : key;
    const choices = numberPresets[presetKey]?.filter(([value]) =>
      value >= (prop.minimum ?? 0) && value <= (prop.maximum ?? Infinity),
    );
    if (prop.type === 'integer' && choices && choices.length >= 2) {
      const presets = el('div', undefined, 'sm-number-presets');
      presets.setAttribute('role', 'group');
      presets.setAttribute('aria-label', prop.title + '预设');
      const buttons = choices.map(([value, name, hint]) => {
        const option = el('button', name);
        option.type = 'button';
        option.append(el('small', hint));
        option.addEventListener('click', () => changeNumber(path, value), { signal: ctx.signal });
        presets.append(option);
        return option;
      });
      numberControls.set(path, { buttons, choices });
      label.after(presets);
    }
  }
  for (const [id, fields] of roamFields) roamCards.get(id)!.append(fields);
  groupSection.append(groupAdvanced);
  function revealInvalid(input: HTMLElement) {
    const pane = input.closest<HTMLElement>('[data-setting-pane]');
    const id = pane?.closest<HTMLElement>('.sm-platform-card')?.dataset.platform;
    if (id && pane) showCategory.get(id)?.(pane.dataset.settingPane!);
    for (let parent = input.parentElement; parent; parent = parent.parentElement)
      if (parent.tagName === 'DETAILS') (parent as HTMLDetailsElement).open = true;
    input.focus();
  }
  const saveExtras = async (scope: Exclude<SaveScope, 'resources'>) => {
    const values: Record<string, unknown> = {};
    for (const [key, input] of extraInputs) {
      if (!dirtyExtras.has(key) || ![scope, 'resources'].includes(settingScope(key))) continue;
      if (!input.validity.valid || (input instanceof HTMLInputElement && input.type === 'number' && !input.value.trim())) {
        revealInvalid(input);
        throw new Error('请检查「' + input.getAttribute('aria-label') + '」的取值范围。');
      }
      const p = SOCIALMEDIA_CONFIG_GROUP.schema.properties[key];
      values[key] =
        p.type === 'boolean'
          ? (input as HTMLInputElement).checked
          : p.type === 'integer'
            ? Number(input.value)
            : input.value;
    }
    const hours = hoursDirty ? hourValues() : undefined;
    if (hours && (!startTime.value || !endTime.value)) {
      hoursFields.hidden = false;
      revealInvalid(!startTime.value ? startTime : endTime);
      throw Error('请填写开始和结束时间。');
    }
    const prefix = scope === 'bilibili' ? 'worlds.socialmedia.focus.' : 'worlds.socialmedia.platforms.' + scope + '.focus.';
    const focusChanged = [...dirtyExtras].some((k) => k.startsWith(prefix));
    if (!Object.keys(values).length && !hours) return;
    const checkFocus = prefix && focusChanged && (extraInputs.get(prefix + 'enabled') as HTMLInputElement)?.checked && extraInputs.get(prefix + 'account')?.value.trim();
    await saveConfig('world:socialmedia', { ...values, ...hours });
    if (hours && JSON.stringify(hourValues()) === JSON.stringify(hours)) hoursDirty = false;
    for (const [key, saved] of Object.entries(values)) {
      const input = extraInputs.get(key)!;
      const current = input instanceof HTMLInputElement && input.type === 'checkbox' ? input.checked : input.value;
      if (String(current) === String(saved)) dirtyExtras.delete(key);
    }
    refreshSaveHints();
    await refresh();
    if (checkFocus) {
      feedback.textContent = '设置已保存，正在检查关注账号与作品…';
      try {
        await ctx.invoke('focusRefresh', [scope]);
        feedback.textContent = '设置已保存，关注检查结果见本平台摘要。';
      } catch (e) {
        feedback.textContent =
          '设置已保存；关注检查未完成：' + (e instanceof Error ? e.message : '请稍后再检查');
      } finally {
        feedback.hidden = false;
        await refresh();
      }
    }
  };
  resourceSection.append(maintenance);
  function platformSave(id: Exclude<SaveScope, 'resources'>, title: string) {
    const bar = el('div', undefined, 'sm-platform-savebar');
    const hint = el('small', '无待保存修改', 'sm-save-scope');
    hint.setAttribute('role', 'status');
    const message = el('small', '', 'sm-save-result');
    message.setAttribute('role', 'status');
    const submit = el('button', '保存' + title + '设置');
    submit.type = 'button';
    submit.disabled = true;
    submit.addEventListener('click', async () => {
      if (savingSettings) return;
      savingSettings = true;
      for (const node of settings.querySelectorAll('.sm-save-result')) node.textContent = '';
      refreshSaveHints();
      try {
        await saveExtras(id);
        message.dataset.error = 'false';
        message.textContent = feedback.textContent;
      } catch (error) {
        message.dataset.error = 'true';
        message.textContent = error instanceof Error ? error.message : '保存失败，请检查设置。';
      } finally {
        savingSettings = false;
        refreshSaveHints();
      }
    }, { signal: ctx.signal });
    saveHints.set(id, { hint, submit, title });
    bar.append(hint, submit, message);
    return bar;
  }
  const saveBilibili = platformSave('bilibili', 'B站'),
    saveDouyin = platformSave('douyin', '抖音');
  const webLogin = el('div');
  const webLoginHelp = el('p', '', 'sm-muted');
  const webLoginButtons = el('div', undefined, 'sm-toolbar');
  webLogin.append(webLoginButtons, webLoginHelp);
  const loginActions = new Map<string, HTMLButtonElement>();
  for (const [label, method] of [
    ['打开B站网页登录', 'bilibiliLogin'],
    ['完成B站网页登录', 'bilibiliFinishLogin'],
    ['关闭B站登录窗口', 'bilibiliClose'],
    ['备用 Edge 登录', 'bilibiliOrdinaryEdge'],
  ] as const)
    loginActions.set(method, button(
      label,
      async () => {
        clearQr();
        const current = evidenceSnapshot?.platforms.find(p => p.id === 'bilibili')?.account;
        const expected = method === 'bilibiliFinishLogin' && qrButton.hidden && current?.id;
        const r = await ctx.invoke<{ detail: string }>(method, expected ? [expected] : []);
        feedback.textContent = r.detail;
        feedback.hidden = false;
        await refresh();
      },
      webLoginButtons,
    ));
  const ordinaryEdge = loginActions.get('bilibiliOrdinaryEdge')!;
  const openWeb = loginActions.get('bilibiliLogin')!;
  const finishWeb = loginActions.get('bilibiliFinishLogin')!;
  const closeWeb = loginActions.get('bilibiliClose')!;
  finishWeb.hidden = closeWeb.hidden = true;
  ordinaryEdge.hidden = true;
  ordinaryEdge.title = '常规登录打不开时使用。登录后先关闭独立 Edge，再点完成。';
  advanced.append(
    webLogin,
    browserDiagnostic,
    logoutButton,
    credentials,
  );
  advanced.append(loginGuide('bilibili'));
  douyinAdvanced.append(loginGuide('douyin'));
  dyControls.checks.append(usageChecks('douyin'));
  biliSocial.append(biliSocialAdvanced);
  accountSection.append(
    roamCards.get('bilibili')!,
    focusSection,
    ownerReplySection,
    biliSocial,
    extraSection,
    usageChecks('bilibili'), advanced,
    visualCards.get('bilibili')!, learningCards.get('bilibili')!,
    saveBilibili,
  );
  douyinSection.append(
    roamCards.get('douyin')!,
    douyinFocusSection,
    ownerChatSettings,
    douyinNotifications,
    groupSection,
    douyinLimits,
    dyControls.checks, douyinAdvanced, visualCards.get('douyin')!,
    learningCards.get('douyin')!,
    saveDouyin,
  );
  const experiments = settingsMode ? expressionSettings(ctx, refresh) : undefined;
  for (const [id, title, panel] of experiments?.publicPanels ?? []) {
    panel.insertBefore(roamCards.get(id)!, panel.querySelector('.sm-platform-focus'));
    const visualControl = panel.querySelector('.sm-platform-visual-control');
    if (visualControl) visualCards.get(id)!.append(visualControl);
    panel.append(visualCards.get(id)!, learningCards.get(id)!, platformSave(id, title));
  }
  const platformTabs = el('div', undefined, 'sm-platform-tabs');
  platformTabs.setAttribute('role', 'tablist');
  platformTabs.setAttribute('aria-label', '平台配置');
  const platformPanels = [
    ['bilibili', '哔哩哔哩', accountSection],
    ['douyin', '抖音', douyinSection],
    ...(experiments?.publicPanels ?? []),
  ] as const;
  const activityGroups = new Map<string, HTMLElement>();
  for (const [id] of platformPanels) {
    const platformActivity = roamCards.get(id)!;
    const group = el('section', undefined, 'sm-activity-settings');
    platformActivity.before(group);
    group.append(el('h3', '活跃安排'));
    if (id === 'tieba') {
      const forums = extraInputs.get('worlds.socialmedia.platforms.tieba.roaming.forums')?.closest('label');
      if (forums) group.append(forums);
    }
    group.append(platformActivity);
    activityGroups.set(id, group);
  }
  const visualPanes = new Map<string, HTMLElement>();
  const showCategory = new Map<string, (key: string) => void>();
  for (const [id, , panel] of platformPanels) {
    const heading = panel.querySelector('h3')!;
    const save = panel.querySelector('.sm-platform-savebar')!;
    const activity = activityGroups.get(id)!;
    const focus = panel.querySelector<HTMLDetailsElement>('.sm-platform-focus')!;
    const localVisual = visualCards.get(id)!;
    const connection = el('div');
    const navigation = el('div', undefined, 'sm-setting-choices');
    navigation.setAttribute('role', 'group');
    navigation.setAttribute('aria-label', '常用设置');
    const visual = el('div');
    visual.append(localVisual);
    visualPanes.set(id, visual);
    for (const node of [...panel.children]) {
      if (node !== heading && node !== save && node !== activity && node !== focus) connection.append(node);
    }
    const more = el('div', undefined, 'sm-setting-more');
    more.append(el('h4', '进阶设置'));
    if (id === 'bilibili') more.append(extraSection);
    if (id === 'douyin') more.append(douyinLimits);
    more.append(learningCards.get(id)!);
    connection.prepend(el('p', '平台开关和公开发言权限即时生效。其他修改请留意底部保存栏。', 'sm-setting-note'));
    const focusPane = el('div');
    focusPane.append(focus);
    if (id === 'bilibili') focusPane.append(ownerReplySection);
    const groups = [
      ['account', '账号与连接', '登录、权限与通知', connection],
      ['activity', '活跃度', '频率、时段与闲逛', activity],
      ['focus', '特别关注', '主人账号与回评', focusPane],
      ['visual', '画面设置', '本站与全局用量', visual],
      ['more', '进阶设置', id === 'bilibili' || id === 'douyin' ? '额度与语料' : '语料学习', more],
    ] as const;
    const controls = new Map<string, HTMLButtonElement>();
    const choose = (key: string) => {
      if (!groups.some(([name]) => name === key)) key = 'account';
      if (key === 'focus') focus.open = true;
      if (key === 'activity') roamCards.get(id)!.open = true;
      if (key === 'more' && more.children.length === 2) learningCards.get(id)!.open = true;
      for (const [name,,, pane] of groups) {
        pane.hidden = name !== key;
        controls.get(name)!.setAttribute('aria-pressed', String(name === key));
      }
      ctx.memo?.set('settings-category', key);
    };
    for (const [key, label, description, pane] of groups) {
      const choice = el('button');
      choice.type = 'button';
      choice.append(el('strong', label), el('small', description));
      choice.setAttribute('aria-label', label);
      pane.id = (settingsMode ? 'sm-' : 'sm-detached-') + id + '-' + key;
      pane.dataset.settingPane = key;
      choice.setAttribute('aria-controls', pane.id);
      choice.addEventListener('click', () => choose(key), { signal: ctx.signal });
      controls.set(key, choice);
      navigation.append(choice);
    }
    showCategory.set(id, choose);
    panel.append(navigation, ...groups.map(([, , , pane]) => pane), save);
  }
  const platformButtons = new Map<string, HTMLButtonElement>();
  const prefix = settingsMode ? 'sm-settings' : 'sm-detached';
  function selectPlatform(id: string) {
    for (const [key, , panel] of platformPanels) {
      const selected = key === id,
        tab = platformButtons.get(key)!;
      panel.hidden = !selected;
      tab.setAttribute(key === 'xiaohongshu' ? 'aria-pressed' : 'aria-selected', String(selected));
      tab.tabIndex = selected || (id === 'xiaohongshu' && key === 'bilibili') || key === 'xiaohongshu' ? 0 : -1;
    }
    // Move the shared controls, including any unsaved time edit, with the selected platform.
    activityGroups.get(id)!.insertBefore(roamSection, roamCards.get(id)!);
    activityGroups.get(id)!.insertBefore(hoursBox, roamCards.get(id)!);
    visualPanes.get(id)!.append(resourceSection);
    showCategory.get(id)!(ctx.memo?.get<string>('settings-category', 'account') ?? 'account');
    ctx.memo?.set('settings-platform', id);
  }
  for (const [id, title, panel] of platformPanels) {
    const tab = el('button');
    const badge = el('small', '正在读取状态', 'sm-channel-status');
    const name = el('strong', title);
    const experimental = id === 'tieba';
    if (experimental) name.append(el('span', '实验', 'sm-experimental'));
    if (id === 'xiaohongshu') name.append(el('span', '易风控', 'sm-risk-badge'));
    tab.append(name, badge);
    tab.setAttribute('aria-label', experimental ? title + '（实验）' : id === 'xiaohongshu' ? title + '（易风控）' : title);
    tab.type = 'button';
    tab.dataset.platform = id;
    tab.id = prefix + '-tab-' + id;
    if (id !== 'xiaohongshu') tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', prefix + '-panel-' + id);
    panel.id = prefix + '-panel-' + id;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', tab.id);
    tab.addEventListener('click', () => {
      selectPlatform(id);
      if (id === 'xiaohongshu') panel.focus();
    }, { signal: ctx.signal });
    tab.addEventListener(
      'keydown',
      (event) => {
        if (id === 'xiaohongshu') return;
        const keys = platformPanels.map(([key]) => key).filter(key => key !== 'xiaohongshu'),
          index = keys.indexOf(id);
        const next =
          event.key === 'ArrowRight'
            ? (index + 1) % keys.length
            : event.key === 'ArrowLeft'
              ? (index + keys.length - 1) % keys.length
              : event.key === 'Home'
                ? 0
                : event.key === 'End'
                  ? keys.length - 1
                  : -1;
        if (next < 0) return;
        event.preventDefault();
        selectPlatform(keys[next]);
        platformButtons.get(keys[next])!.focus();
      },
      { signal: ctx.signal },
    );
    platformButtons.set(id, tab);
    if (id === 'xiaohongshu' && experiments) {
      const lab = el('div', undefined, 'sm-lab-platform');
      const enable = panel.querySelector<HTMLElement>('.sm-lab-enable')!;
      lab.append(enable, tab, el('small', '每次启动默认关闭。只看笔记时可关闭公开发言。'));
      experiments.element.querySelector('.sm-experiment-body')!.prepend(lab);
    } else platformTabs.append(tab);
  }
  settings.addEventListener('input', () => {
    for (const node of settings.querySelectorAll('.sm-save-result')) node.textContent = '';
  }, { signal: ctx.signal });
  const remembered = ctx.memo?.get<string>('settings-platform', 'bilibili');
  selectPlatform(platformButtons.has(remembered ?? '') ? remembered! : 'bilibili');
  const layoutLinks = el('div', undefined, 'sm-layout-links');
  layoutLinks.append(el('h3', '平台'), el('small', '首次使用可先连接账号，再设置特别关注和活跃度。', 'sm-setting-note'));
  const platformColumn = el('div', undefined, 'sm-primary');
  platformColumn.append(layoutLinks, platformTabs, ...platformPanels.map(([, , panel]) => panel));
  settings.append(platformColumn);
  ctx.guardLeave?.(() => (dirtyExtras.size || hoursDirty ? '还有未保存的设置，离开将放弃这些修改。' : null));
  const overview = el('section', undefined, 'sm-pulse');
  const headline = el('div', undefined, 'sm-pulse-head');
  const pulseNote = el('span', '', 'sm-muted');
  const period = el('select');
  period.setAttribute('aria-label', '统计与记录时间范围');
  for (const [value, label] of [
    ['0', '已加载记录'],
    ['1', '近 24 小时'],
    ['7', '近 7 天'],
  ]) {
    const opt = el('option', label);
    opt.value = value;
    period.append(opt);
  }
  period.onchange = () => selectRoute(routeSelect.value);
  headline.append(el('h3', '互动概况'), pulseNote, period);
  const routes = el('div', undefined, 'sm-routes');
  const counters = el('div', undefined, 'sm-counters');
  const hints = el('div', undefined, 'sm-route-help');
  const hintText = el('span');
  const checkLimited = el('button', '查看记录');
  checkLimited.type = 'button';
  checkLimited.onclick = () => {
    search.value = appliedQuery = '';
    order.value = 'newest';
    period.value = '0';
    routeSelect.value = 'bilibili';
    applyFilter('private');
    focusSectionStart(feedHeading);
  };
  hints.append(hintText, checkLimited);
  const rateFold = fold('发送详情', 'sm-rate-fold');
  const ratePreview = el('span', undefined, 'sm-rate-preview');
  rateFold.querySelector('summary')!.append(ratePreview);
  const rates = el('div', undefined, 'sm-rates');
  const rateHelp = el('p', '只统计已加载的发言。受理率按发送结果计算，包含结果不明的尝试。公开率只统计已核验的发言，待核验不算失败。', 'sm-rate-help');
  rateFold.append(rates, rateHelp);
  const windows = [1, 7].map(days => {
    const box = el('div', undefined, 'sm-rate-window');
    const header = el('div'), scope = el('b'), pending = el('span');
    const receipt = el('strong'), attempts = el('span');
    const visibility = el('strong'), checked = el('span');
    header.append(scope, pending);
    const videoRows = el('section', undefined, 'sm-video-rates');
    box.append(header, receipt, attempts, visibility, checked, videoRows);
    rates.append(box);
    return { days, scope, pending, receipt, attempts, visibility, checked, videoRows };
  });
  const percent = (n: number, total: number) => Number((n * 100 / total).toFixed(1)) + '%';
  // Use the same minute boundary for the counters, the list and the delivery breakdown.
  const startOfWindow = (now: number, days: number) => Math.floor(now / 60000) * 60000 - days * 86400000;
  function showRates(state: Snapshot, platform: string, now: number) {
    const week = startOfWindow(now, 7);
    const recent = [];
    for (const r of state.outbox) {
      if (platform && r.platform !== platform) continue;
      const at = Date.parse(r.createdAt);
      if (at >= week && at <= now) recent.push({at, kind: deliveryGroup(r), record: r});
    }
    for (const { days, scope, pending, receipt, attempts, visibility, checked, videoRows } of windows) {
      const since = startOfWindow(now, days);
      let visible = 0, selfOnly = 0, awaiting = 0, rejected = 0, unknown = 0;
      const video = [0, 1].map(() => ({ total: 0, visible: 0, hidden: 0, pending: 0 }));
      const late = { visible: 0, absent: 0, inconclusive: 0 };
      for (const r of recent) {
        if (r.at < since) continue;
        const entry = r.record;
        if (platform === 'bilibili' && entry.target.type === 1 && entry.status === 'sent' && entry.receiptId) {
          const reply = entry.target.root !== '0';
          const count = video[reply ? 1 : 0];
          count.total++;
          if (r.kind === 'public') count.visible++;
          else if (r.kind === 'private') count.hidden++;
          else count.pending++;
          if (reply && entry.visibilityLateResult) late[entry.visibilityLateResult]++;
        }
        switch (r.kind) {
          case 'public': visible++; break;
          case 'private': selfOnly++; break;
          case 'verify': awaiting++; break;
          case 'failed': rejected++; break;
          case 'unknown': unknown++; break;
        }
      }
      const verified = visible + selfOnly;
      const sent = verified + awaiting;
      const total = sent + rejected + unknown;
      scope.textContent = (days === 1 ? '近 24 小时' : '近 7 天') + ' · ' + (names[platform] ?? '全部平台');
      pending.textContent = awaiting ? '公开待核验 ' + awaiting : '';
      receipt.textContent = total ? '受理率 ' + percent(sent, total) : '暂无发送';
      attempts.textContent = total ? '已受理 ' + sent + '/' + total + ' · 未发出 ' + rejected +
        (unknown ? ' · 结果不明 ' + unknown : '') : '';
      visibility.hidden = checked.hidden = !sent;
      visibility.textContent = '公开率 ' + (verified ? percent(visible, verified) : '—');
      visibility.classList.toggle('sm-limited', selfOnly > 0);
      checked.textContent = verified
        ? '已核验 ' + verified + ' · 访客可见 ' + visible + ' · 仅自己可见 ' + selfOnly
        : '尚无核验结果';
      videoRows.replaceChildren();
      if (video.some(row => row.total)) {
        const table = el('table');
        table.setAttribute('aria-label', scope.textContent + ' · 视频评论回执');
        const titles = table.createTHead().insertRow();
        for (const label of ['视频评论', '回执', '访客可见', '仅自己可见', '待核实']) {
          const title = el('th', label);
          title.scope = 'col';
          titles.append(title);
        }
        const body = table.createTBody();
        for (const [i, count] of video.entries()) {
          const row = body.insertRow();
          const name = el('th', i ? '楼中楼' : '主楼');
          name.scope = 'row';
          row.append(name);
          for (const value of [count.total, count.visible, count.hidden, count.pending])
            row.insertCell().textContent = String(value);
        }
        videoRows.append(table);
        if (late.visible + late.absent + late.inconclusive)
          videoRows.append(el('p', '楼中楼满 30 分钟后复查 · 访客可见 ' + late.visible +
            ' · 访客未见 ' + late.absent + (late.inconclusive ? ' · 未核实 ' + late.inconclusive : '')));
      }
      videoRows.hidden = !videoRows.childElementCount;
      if (days === (period.value === '7' ? 7 : 1)) {
        const windowLabel = days === 1 ? '近 24 小时' : '近 7 天';
        ratePreview.replaceChildren(
          el('span', windowLabel),
          el('span', total ? '已受理 ' + sent + '/' + total : '暂无发送'),
        );
        if (sent) {
          const publicCount = el('span', verified ? '已核验 ' + verified + ' 条，访客可见 ' + visible + ' 条' : '公开待核验');
          publicCount.classList.toggle('sm-limited', selfOnly > 0);
          ratePreview.append(publicCount);
        }
      }
    }
  }
  overview.append(headline, counters, routes, hints, rateFold);
  const names: Record<string, string> = {
    bilibili: '哔哩哔哩',
    douyin: '抖音',
    tieba: '百度贴吧',
    xiaohongshu: '小红书',
  };
  const routeSelect = el('select');
  routeSelect.setAttribute('aria-label', '筛选平台');
  for (const [id, name] of [['', '全部平台'], ...Object.entries(names)]) {
    const opt = el('option', name);
    opt.value = id;
    routeSelect.append(opt);
  }
  function selectRoute(id: string) {
    routeSelect.value = id;
    applyFilter(activeFilter);
  }
  routeSelect.onchange = () => selectRoute(routeSelect.value);
  const countsByFilter = new Map<InteractionFilter, HTMLElement>();
  const routeCards = new Map<string, HTMLButtonElement>();
  const diagnostics = fold('浏览器诊断', 'sm-diagnostics');
  const monitor = el('div', undefined, 'sm-monitor');
  diagnostics.append(monitor);
  diagnostics.ontoggle = () => {
    if (diagnostics.open && lastState) renderActivity(lastState);
  };
  monitor.setAttribute('aria-label', '浏览器运行状态');
  const meters = new Map<string, { box: HTMLElement; main: HTMLElement; info: HTMLElement;
    name: HTMLElement; history: HTMLElement; warning: HTMLElement; digest?: string }>();
  const drafts = fold('B 站 · 本地草稿', 'sm-bili-drafts');
  drafts.hidden = true;
  drafts.dataset.platform = 'bilibili';
  const draftList = el('div', undefined, 'sm-draft-list');
  drafts.append(
    el('p', '这些历史草稿尚未提交，不会自动补发。只展示当前账号最近 20 条。', 'sm-muted'),
    draftList,
  );
  const overviewTools = el('div', undefined, 'sm-overview-tools');
  overviewTools.append(rateFold, diagnostics);
  overview.append(drafts, overviewTools);
  let draftDigest = '';
  function showDrafts(state: Snapshot, selected: string) {
    const items = state.activity?.biliDrafts?.slice(0, 20) ?? [];
    drafts.hidden = !items.length || !!selected && selected !== 'bilibili';
    const digest = JSON.stringify(items);
    if (digest === draftDigest) return;
    draftDigest = digest;
    drafts.querySelector('summary')!.textContent = 'B 站 · 本地草稿 ' + items.length + ' 条 · 未提交';
    draftList.replaceChildren();
    for (const item of items) {
      const row = el('article');
      const head = el('div', undefined, 'sm-draft-head');
      head.append(el('strong', item.title || 'B 站作品'), el('time', prettyTime(item.createdAt)));
      row.append(head);
      if (item.original) row.append(el('blockquote', item.original));
      row.append(el('p', item.text, 'sm-body'));
      const actions = el('div', undefined, 'sm-event-actions');
      const result = el('small', '', 'sm-muted');
      result.setAttribute('role', 'status');
      button('复制草稿', async () => {
        try {
          await navigator.clipboard.writeText(item.text);
          result.textContent = '草稿已复制';
        } catch {
          result.textContent = '无法访问剪贴板，请选中上方草稿手动复制。';
        }
      }, actions);
      const original = commentLink(item.target);
      if (original) link('查看原楼层 ↗', original, actions);
      else if (item.target.type === 1 && /^[1-9]\d*$/.test(item.target.oid))
        link('查看原作品 ↗', 'https://www.bilibili.com/video/av' + item.target.oid + '/', actions);
      actions.append(result);
      row.append(actions);
      draftList.append(row);
    }
  }
  const seconds = (ms: number) => ms < 1000 ? Math.max(0, ms) + ' ms' : (ms / 1000).toFixed(1) + ' 秒';
  function renderActivity(state: Snapshot) {
    const stats = state.activity;
    const channels = ['bilibili', 'douyin'] as const;
    const enabled = channels.filter(id => stats?.[id] && state.platforms.some(p => p.id === id && p.enabled)
      && (!routeSelect.value || id === routeSelect.value));
    diagnostics.hidden = !enabled.length;
    if (!stats || !diagnostics.open || diagnostics.hidden) return;
    for (const id of channels) {
      const value = stats[id];
      let view = meters.get(id);
      if (!enabled.includes(id)) { if (view) view.box.hidden = true; continue; }
      if (!view) {
        const box = el('section', undefined, 'sm-meter');
        box.dataset.platform = id;
        const header = el('div', undefined, 'sm-meter-head'), name = el('b'), main = el('strong'), info = el('small');
        const history = el('div', undefined, 'sm-traces'), warning = el('p', '', 'sm-slowdown');
        header.append(name, main, info);
        box.append(header, warning, history);
        monitor.append(box);
        view = { box, main, info, name, history, warning };
        meters.set(id, view);
      }
      const { box, name, main, info, history, warning } = view;
      box.hidden = false;
      const active = value.active, latest = value.recent[0];
      const login = id === 'douyin' ? state.douyin?.loginOpen : state.publishing?.browser?.loginOpen;
      const verify = id === 'douyin' && state.douyin?.verification?.paused;
      const streak = id === 'bilibili' ? stats.streak ?? 0 : 0;
      box.dataset.state = verify ? 'warn' : active ? 'active' : 'idle';
      name.textContent = (id === 'bilibili' ? 'B 站' : '抖音') + ' · ' + value.mode;
      main.textContent = verify ? '等待人工验证' : login ? '登录窗口已打开' : active
        ? active.stage + ' · ' + seconds(Date.now() - active.since)
        : value.running ? '等待下一项操作' : '浏览器已释放';
      const last = latest && (latest.ok ? '' : '未完成 · ') + latest.label + ' ' +
        seconds(latest.wait + latest.startup + latest.navigation + latest.work);
      info.textContent = [
        value.concurrent && '同时处理 ' + value.concurrent.label + ' ' + seconds(Date.now() - value.concurrent.since),
        value.running && value.tabs + ' 页',
        value.heap && '页面 JS 堆 ' + Math.round(value.heap.bytes / 1048576) + ' MB',
        value.pending ? '排队 ' + value.pending + ' · 下一项 ' + value.next : active ?
          active.label + ' · 已排队 ' + seconds(active.wait) : last || '暂无网页任务',
      ].filter(Boolean).join('  ·  ');
      warning.hidden = streak < 3;
      warning.textContent = streak >= 3 ? '最近 ' + streak + ' 条仅自己可见，不影响新评论。' : '';
      const limits = state.roaming?.platforms?.[id]?.limits;
      const roamNote = !limits || !state.roaming?.enabled || !limits.enabled ? '' :
        '闲逛条件 · 空闲 ' + limits.idleMinutes + ' 分钟，间隔至少 ' + limits.minIntervalMinutes + ' 分钟。优先处理待回复消息。';
      const digest = JSON.stringify([value.recent, roamNote]);
      if (digest === view.digest) continue;
      view.digest = digest;
      history.replaceChildren();
      if (roamNote) history.append(el('small', roamNote));
      if (!latest) history.append(el('span', '本次启动后还没有完成的网页任务。'));
      for (const row of value.recent) {
        const trace = el('div', undefined, 'sm-trace');
        const parts = [row.wait, row.startup, row.navigation, row.work];
        const total = parts.reduce((a,b) => a + b, 0);
        const title = el('div');
        title.append(el('span', new Date(row.at).toLocaleTimeString() + '  ' + row.label +
          (row.reused ? ' · 复用' : '') + (row.ok ? '' : row.stage === row.label ? ' · 未完成' : ' · 未完成（' + row.stage + '）')), el('b', seconds(total)));
        const line = el('div', undefined, 'sm-duration');
        line.setAttribute('aria-hidden', 'true');
        for (const ms of parts) {
          const part = el('i');
          part.style.flexGrow = String(ms);
          line.append(part);
        }
        trace.append(title, line, el('small', ['排队','启动','页面','操作'].map((n,i) => n + ' ' + seconds(parts[i])).join('  ·  ')));
        history.append(trace);
      }
      history.append(el('small', '仅统计本次运行最近 8 次浏览器任务。页面 JS 堆不含视频、显存和浏览器进程，约 15 秒采样一次。'));
    }
  }
  function showOverview(state: Snapshot) {
    renderActivity(state);
    const selected = routeSelect.value;
    showDrafts(state, selected);
    const scoped = state.roaming?.platforms?.[selected];
    const active = !selected || state.roaming?.active?.platform === selected ? state.roaming?.active : undefined;
    const live =
      active?.status === 'active'
        ? (names[active.platform ?? ''] ?? '') +
          '闲逛中 · 已读 ' +
          (active.totalVideos ?? active.videos.length) +
          ' 个作品'
        : active?.status === 'offered'
          ? '等待选择闲逛内容'
          : '';
    pulseNote.textContent =
      (live ? live + ' · ' : '') +
      (state.activeHours?.open === false
        ? '休息时段'
        : !state.roaming?.enabled
          ? '闲逛已关闭'
          : scoped && !scoped.limits.enabled ? '本站闲逛已关闭'
            : '今日闲逛 ' + (scoped?.usedToday ?? state.roaming.usedToday) + ' 轮');
    const warnings: string[] = [];
    const streak = state.activity?.streak ?? 0;
    checkLimited.hidden = (!!selected && selected !== 'bilibili') || streak < 3;
    if (!checkLimited.hidden)
      warnings.push('B 站最近 ' + streak + ' 条回复仅自己可见。新评论仍按原设置处理。');
    for (const id of Object.keys(names)) {
      const p = state.platforms.find((x) => x.id === id);
      let card = routeCards.get(id);
      if (!p?.enabled) {
        if (card) card.hidden = true;
        continue;
      }
      if (!card) {
        card = el('button');
        card.type = 'button';
        card.dataset.platform = id;
        card.onclick = () => selectRoute(routeSelect.value === id ? '' : id);
        routeCards.set(id, card);
        routes.append(card);
      }
      card.hidden = false;
      const paused = id === 'douyin' && state.douyin?.verification?.paused;
      const focus = state.focusPlatforms?.[id];
      const focusError = focus?.enabled && focus.check?.error;
      const trouble = paused
        ? '需人工验证'
        : p.error
          ? '检查异常'
          : focusError
            ? '关注检查未完成'
            : '';
      if (selected && selected !== id) {
        // The platform switch still indicates trouble. Keep details in its own view.
      } else if (paused)
        warnings.push('抖音已暂停。到「配置 → 抖音 → 账号与连接」处理人工验证，再检查后台。');
      else if (p.error) warnings.push(names[id] + ' · ' + p.error);
      else if (focusError)
        warnings.push(
          names[id] + '特别关注 · 上次检查 ' + prettyTime(focus!.check!.at) + ' · ' + focusError,
        );
      const status = trouble || (p.account ? '账号已连接' : '账号待核对');
      card.dataset.warn = String(!!trouble);
      card.dataset.connected = String(!trouble && !!p.account);
      const lastPoll = p.lastPollAt ? '最近轮询 ' + prettyTime(p.lastPollAt) : '';
      card.title = ['筛选' + names[id] + '记录，再点一次取消', lastPoll].filter(Boolean).join(' · ');
      const parts = [
        p.account?.name,
        !p.posting ? '仅阅读' : '允许发言',
        id === 'douyin' && state.config?.douyinIntake?.ownerChat ? '主人私信已开启' : '',
      ].filter(Boolean);
      const label = [status, ...parts, lastPoll].join(' · ');
      if (card.dataset.label !== label) {
        card.dataset.label = label;
        const summary = el('small');
        for (const part of parts) summary.append(el('bdi', part));
        if (lastPoll) summary.append(el('time', ' · ' + lastPoll, 'sm-last-poll'));
        card.replaceChildren(el('strong', names[id]), el('span', status), summary);
      }
    }
    hints.hidden = !warnings.length;
    hintText.textContent = warnings.join('\n');
  }
  const feed = el('section', undefined, 'sm-feed');
  const feedHeading = el('div', undefined, 'sm-feed-heading');
  feedHeading.append(el('h3', '作品与对话'));
  const feedToolbar = el('div', undefined, 'sm-feed-toolbar'),
    filters = el('div', undefined, 'sm-filters');
  filters.setAttribute('aria-label', '互动筛选');
  let workPage = 0;
  let stableWorkKeys: string[] = [];
  const entryPages = new Map<string, number>();
  let activeFilter: InteractionFilter = 'all',
    lastState: Snapshot | undefined,
    lastDigest = '',
    latestIds = new Set<string>();
  const filterButtons = new Map<InteractionFilter, HTMLButtonElement>();
  const collapsedMatches = new Set<string>();
  function applyFilter(key: InteractionFilter) {
    activeFilter = key;
    workPage = 0;
    entryPages.clear();
    collapsedMatches.clear();
    if (lastState) renderTimeline(lastState, true);
  }
  const filterLabels: Record<InteractionFilter, string> = {
    all: '全部', pending: '待回应', sent: '已发出', roam: '闲逛',
    public: '访客可见', verify: '公开待核验', private: '仅自己可见',
    failed: '未发出', unknown: '结果不明',
  };
  for (const key of Object.keys(filterLabels) as InteractionFilter[]) {
    const label = filterLabels[key];
    const b = el('button', label);
    b.type = 'button';
    b.onclick = () => applyFilter(key === activeFilter ? 'all' : key);
    b.setAttribute('aria-pressed', String(key === 'all'));
    filterButtons.set(key, b);
    if (!['all', 'sent', 'roam'].includes(key)) {
      const n = el('strong', '—');
      countsByFilter.set(key, n);
      b.setAttribute('aria-label', label);
      b.dataset.kind = key;
      b.replaceChildren(el('span', label), n);
      counters.append(b);
    } else filters.append(b);
  }
  const search = el('input');
  search.type = 'search';
  search.placeholder = '搜索作品、作者或对话';
  search.setAttribute('aria-label', '搜索互动');
  // Polling during IME composition must keep the last committed query.
  let appliedQuery = '';
  const searchChanged = () => {
    if (appliedQuery === search.value) return;
    appliedQuery = search.value;
    applyFilter(activeFilter);
  };
  search.oninput = event => {
    if (!(event instanceof InputEvent && event.isComposing)) searchChanged();
  };
  search.addEventListener('compositionend', searchChanged, {signal: ctx.signal});
  const order = el('select');
  order.setAttribute('aria-label', '互动排序');
  for (const [v, label] of [
    ['newest', '最近互动在前'],
    ['oldest', '较早互动在前'],
  ]) {
    const o = el('option', label);
    o.value = v;
    order.append(o);
  }
  order.onchange = () => applyFilter(activeFilter);
  const newest = button(
    '有新动态 · 回到最新',
    async () => {
      order.value = 'newest';
      applyFilter(activeFilter);
      feed.scrollIntoView({ block: 'start', behavior: 'auto' });
    },
    feedToolbar,
  );
  newest.hidden = true;
  const filterNote = el('p', '', 'sm-filter-note');
  const resetFilter = el('button', '重置筛选');
  resetFilter.type = 'button';
  resetFilter.onclick = () => {
    search.value = appliedQuery = '';
    routeSelect.value = '';
    period.value = '0';
    order.value = 'newest';
    applyFilter('all');
  };
  feedHeading.append(resetFilter);
  feedToolbar.prepend(filters, routeSelect, search, order, filterNote);
  const timeline = el('div', undefined, 'sm-list sm-timeline');
  const loadingRecords = el('p', '正在读取互动记录…', 'sm-empty');
  loadingRecords.setAttribute('role', 'status');
  timeline.append(loadingRecords);
  timeline.setAttribute('aria-label', '互动时间线');
  function renderPager(
    nav: HTMLElement,
    current: number,
    total: number,
    info: string,
    change: (page: number) => void,
  ) {
    const controls = el('div', undefined, 'sm-page-controls');
    nav.replaceChildren(el('span', info, 'sm-pagination-status'), controls);
    const add = (label: string, page: number, disabled = false) => {
      const b = el('button', label);
      b.type = 'button';
      b.onclick = () => { if (page !== current && !ctx.signal.aborted) change(page); };
      b.disabled = disabled;
      controls.append(b);
      return b;
    };
    add('上一页', current - 1, current === 0);
    const pages = [
      ...new Set([0, total - 1, ...Array.from({ length: 5 }, (_, i) => current + i - 2)]),
    ]
      .filter((i) => i >= 0 && i < total)
      .sort((a, b) => a - b);
    let previous = -1;
    for (const page of pages) {
      if (page > previous + 1) controls.append(el('span', '…', 'sm-page-gap'));
      const b = add(String(page + 1), page);
      b.classList.add('sm-page-number');
      if (page === 0 || page === total - 1) b.classList.add('sm-page-edge');
      if (page === current) b.setAttribute('aria-current', 'page');
      previous = page;
    }
    add('下一页', current + 1, current >= total - 1);
  }
  const workPager = el('nav', undefined, 'sm-toolbar sm-pagination sm-work-pager');
  workPager.setAttribute('aria-label', '作品分页');
  if (!settingsMode) feed.append(feedHeading, feedToolbar, workPager, timeline);
  const groupRecords = fold('群聊记录', 'sm-focus-card sm-group-records');
  groupRecords.open = true;
  groupRecords.dataset.platform = 'douyin';
  const groupRecordBody = el('div');
  groupRecordBody.className = 'sm-focus-body';
  groupRecords.append(groupRecordBody);
  let groupDigest = '';
  function groupHealth(g: NonNullable<Snapshot['groupChat']>['groups'][number]) {
    return (
      ({
        disabled: '已关闭',
        unbound: '尚未绑定',
        online: '读取正常',
        retrying: '等待重连',
        verification: '等待登录或人工验证',
        stale: '最近读取已过期',
      }[g.connection] ?? '状态待检查') +
      (g.checkedAt ? ' · 最近检查 ' + prettyTime(g.checkedAt) : '') +
      (g.lastMessageAt ? ' · 最新消息 ' + prettyTime(g.lastMessageAt) : ' · 尚未读到消息') +
      (g.retryAt ? ' · 下次重试 ' + prettyTime(g.retryAt) : '') +
      (g.error ? ' · ' + g.error : '')
    );
  }
  function renderGroupSettings(state: Snapshot) {
    const chat = state.groupChat;
    groupBadge.textContent = !chat?.enabled ? '未开启' : chat.error ? '检查异常'
      : chat.groups.length + ' 个群 · ' + (chat.allowSend ? '允许接话' : '只读');
    renderBindingActions(chat?.groups ?? []);
    groupStatus.textContent = !chat?.enabled
      ? '群监听已关闭'
      : (chat.error ??
        (chat.groups.length
          ? '监听' +
            chat.groups.length +
            '个群 · ' +
            (chat.allowSend ? '允许接话' : '只读') +
            ' · ' +
            ({ quiet: '安静', balanced: '均衡', active: '活跃' }[chat.activity] ?? '均衡') +
            (chat.proactiveEnabled ? ' · 可主动开启话题' : ' · 有新消息时接话')
          : '请填写并保存群号与群名'));
  }
  function renderGroups(state: Snapshot) {
    const chat = state.groupChat;
    groupRecords.hidden = !chat?.groups.length;
    // A polling timestamp alone must never replace the conversation being read.
    for (const card of groupRecordBody.querySelectorAll<HTMLElement>('[data-group-id]')) {
      const g = chat?.groups.find((g) => g.id === card.dataset.groupId),
        health = card.querySelector('.sm-group-health');
      if (g && health) health.textContent = groupHealth(g);
    }
    const digest = JSON.stringify([
      chat?.enabled,
      chat?.allowSend,
      chat?.activity,
      chat?.proactiveEnabled,
      chat?.groups.map(({ checkedAt, ...g }) => g),
      chat?.outbox,
    ]);
    if (digest === groupDigest) return;
    groupDigest = digest;
    const scroller = scrollHost(),
      oldTop = scroller.scrollTop,
      top = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const visible = [...root.querySelectorAll<HTMLElement>('[data-anchor]')].find(
      (n) => n.getClientRects().length && n.getBoundingClientRect().bottom > top,
    );
    const anchor =
      visible && oldTop > 24
        ? { id: visible.dataset.anchor, offset: visible.getBoundingClientRect().top }
        : undefined;
    const opened = new Set(
      [...groupRecordBody.querySelectorAll<HTMLDetailsElement>('details[open][data-group-id]')].map(
        (d) => d.dataset.groupId,
      ),
    );
    groupRecordBody.replaceChildren();
    for (const g of chat?.groups ?? []) {
      const card = el('details', undefined, 'sm-video sm-group-card');
      card.dataset.platform = 'douyin';
      card.dataset.groupId = g.id;
      card.open = opened.has(g.id);
      const outgoing = chat!.outbox.filter((r) => r.groupId === g.id);
      const combined = [
        ...g.messages.map((m) => ({
          id: m.id,
          text: m.text,
          time: m.time,
          own: m.own,
          who: m.own ? '我' : m.sender || '群友',
          note: m.system ? '群提示' : m.own ? '已读回' : '群消息',
          detail: outgoing.find((r) => r.messageId === m.id)?.detail,
        })),
        ...outgoing
          .filter((r) => !r.messageId || !g.messages.some((m) => m.id === r.messageId))
          .map((r) => ({
            id: r.id,
            text: r.text,
            time: r.time,
            own: true,
            who: '我',
            note:
              r.status === 'sent' ? '已受理' : r.status === 'not_submitted' ? '未提交' : '待核实',
            detail: r.detail,
          })),
      ]
        .filter((m) => m.text)
        .sort((a, b) => b.time - a.time)
        .slice(0, 35);
      const head = el('summary', undefined, 'sm-video-header');
      head.dataset.anchor = 'group:' + g.id;
      const title = el('div');
      title.append(
        el(
          'span',
          '抖音群 · ' +
            g.messages.length +
            ' 条近期记录' +
            (g.pending ? ' · ' + g.pending + ' 条待接话' : ''),
          'sm-eyebrow sm-platform-label',
        ),
        el('h4', g.name),
        el('small', '群号 ' + g.id),
      );
      const side = el('span', undefined, 'sm-video-side');
      side.append(
        el(
          'span',
          g.connected ? '读取正常' : '待检查',
          'sm-tag ' + (g.connected ? 'sm-tag-good' : 'sm-tag-note'),
        ),
        el('span', '展开对话', 'sm-open-label'),
      );
      head.append(title, side);
      card.append(head, el('p', groupHealth(g), 'sm-group-health sm-muted'));
      const thread = el('div', undefined, 'sm-thread sm-group-thread');
      for (const r of combined) {
        const item = el('article', undefined, 'sm-event sm-' + (r.own ? 'outgoing' : 'incoming'));
        item.dataset.platform = 'douyin';
        item.dataset.anchor = 'group-message:' + g.id + ':' + r.id;
        const meta = el('div', undefined, 'sm-event-meta'),
          tags = el('div', undefined, 'sm-tags');
        tags.append(
          el('span', r.who, 'sm-speaker'),
          el(
            'span',
            r.note,
            'sm-tag ' + (['未提交', '待核实'].includes(r.note) ? 'sm-tag-note' : ''),
          ),
        );
        meta.append(tags, el('time', prettyTime(r.time)));
        item.append(meta, el('p', r.text, 'sm-body'));
        if (r.detail) {
          const detail = fold('发送结果', 'sm-group-receipt');
          detail.append(el('p', r.detail, 'sm-muted'));
          item.append(detail);
        }
        thread.append(item);
      }
      if (!combined.length)
        thread.append(el('p', '尚无群对话记录；先在配置中检查连接。', 'sm-muted'));
      else if (!g.pending)
        thread.append(
          el(
            'p',
            '当前没有新的待接话消息。活跃度决定接话意愿，主动开启话题需单独开启。',
            'sm-muted sm-group-note',
          ),
        );
      card.append(thread);
      groupRecordBody.append(card);
    }
    if (anchor) {
      const restored = [...root.querySelectorAll<HTMLElement>('[data-anchor]')].find(
        (n) => n.dataset.anchor === anchor.id,
      );
      if (restored)
        scroller.scrollTop = oldTop + restored.getBoundingClientRect().top - anchor.offset;
    }
  }
  const dynamicRecords = fold('最近读过的动态', 'sm-focus-card');
  dynamicRecords.dataset.platform = 'bilibili';
  const dynamicBody = el('div', undefined, 'sm-focus-body');
  const dynamicPosts = fold('动态发布记录', 'sm-focus-card');
  dynamicPosts.dataset.platform = 'bilibili';
  const dynamicPostBody = el('div', undefined, 'sm-focus-body');
  dynamicPosts.append(dynamicPostBody);
  dynamicRecords.append(dynamicBody);

  const mentionCard = fold('主动 @ 主人', 'sm-focus-card sm-mention-card');
  const mentionBody = el('div', undefined, 'sm-focus-body');
  mentionCard.append(mentionBody);
  let mentionDigest = '';
  function renderMentions(state: Snapshot, focus?: FocusSnapshot) {
    const data = state.biliMentions;
    const cfg = state.config;
    const enabled = !!cfg?.focus.allowMentions;
    const platform = state.platforms.find(p => p.id === 'bilibili');
    const transport = state.publishing?.transport ?? cfg?.platforms.bilibili.posting.transport;
    const dynamic = !!state.dynamics?.allowPublishing;
    const reason = !platform?.enabled ? '平台未开启' : !enabled ? '未开启'
      : !focus?.enabled ? '特别关注未开启' : !focus.binding ? '主人账号待核对' : '';
    const digest = JSON.stringify([data, reason, transport, platform?.posting, dynamic]);
    if (digest === mentionDigest) return;
    mentionDigest = digest;
    const quota = data?.usedToday == null ? '今日用量待核对' : '今日 ' + data.usedToday + ' / ' + data.limit + ' 次';
    mentionCard.querySelector('summary')!.textContent = '主动 @ 主人 · ' + (reason ? reason + ' · ' : '') + quota;
    const comment = !platform?.posting ? '评论发言已关闭'
      : transport === 'api' ? '接口评论支持主动 @' : '网页评论须在官网选中主人才能 @';
    mentionBody.replaceChildren(
      el('p', comment + '，' + (dynamic ? '文字动态支持主动 @。' : '动态发布已关闭。')),
      el('p', '评论和动态共用此额度。主人 @ 我时的回复另计。平台受理后，通知是否送达仍以对方账号为准。', 'sm-muted'),
    );
    if (data?.usedToday == null) mentionBody.append(el('p', '核对登录账号后可查看最近记录。', 'sm-muted'));
    else if (!data.recent.length) mentionBody.append(el('p', '当前账号暂无主动 @ 记录。', 'sm-muted'));
    else {
      const labels: Record<string, string> = { sent: '已受理', rejected: '未发出', unknown: '结果待核实', sending: '正在提交' };
      mentionBody.append(el('h5', '最近主动 @'));
      for (const r of data.recent.slice(0, 3)) {
        const item = el('article', undefined, 'sm-entry');
        item.append(
          el('small', [prettyTime(r.at), r.kind === 'dynamic' ? '动态' : '评论', labels[r.status] ?? '待核实'].join(' · ')),
          el('p', '@' + r.name + ' ' + r.text),
        );
        link('打开原文', r.url, item);
        mentionBody.append(item);
      }
    }
  }

  const ownerChatCard = fold('主人私信', 'sm-focus-card sm-owner-chat-card');
  ownerChatCard.dataset.platform = 'douyin';
  const ownerChatTitle = ownerChatCard.querySelector('summary')!;
  const ownerChatBadge = el('span', '', 'sm-owner-chat-badge');
  ownerChatTitle.append(ownerChatBadge);
  const ownerChatBody = el('div', undefined, 'sm-focus-body sm-owner-chat-body');
  const ownerChatHeadline = el('p', '', 'sm-owner-chat-status');
  const ownerChatTimes = el('dl', undefined, 'sm-owner-chat-times');
  const ownerChatMeta = [
    ['最近检查', el('dd')], ['最近收到', el('dd')], ['最近回复', el('dd')],
  ] as const;
  for (const [label, value] of ownerChatMeta) ownerChatTimes.append(el('dt', label), value);
  const ownerChatReceipt = el('p', '', 'sm-muted sm-owner-chat-receipt');
  ownerChatBody.append(ownerChatHeadline, ownerChatTimes, ownerChatReceipt);
  ownerChatCard.append(ownerChatBody);
  const railEmpty = el('div', undefined, 'sm-activity-empty');
  const railChoices = Object.entries(names).map(([id, name]) => {
    const choice = el('button');
    choice.type = 'button';
    choice.dataset.platform = id;
    choice.append(el('strong', name), el('span', id === 'bilibili' ? '特别关注、@ 主人和动态'
      : id === 'douyin' ? '主人私信、群聊和特别关注' : '查看特别关注'));
    choice.onclick = () => {
      selectRoute(id);
      const active = activityGroupsByPlatform.find(group => group.id === id);
      if (active) focusSectionStart(active.section);
    };
    railEmpty.append(choice);
    return choice;
  });
  const noActivity = el('p', '启用平台后，可在这里查看关注和对话。', 'sm-muted');
  railEmpty.append(noActivity);
  function renderOwnerChat(state: Snapshot) {
    const cfg = state.config?.douyinIntake;
    const live = state.douyinOwnerChat;
    const interval = live?.intervalSec ?? douyinOwnerChatInterval(cfg);
    const enabled = Boolean(cfg?.ownerChat && state.platforms.some(p => p.id === 'douyin' && p.enabled));
    const label = !enabled ? '未开启' : state.activeHours?.open === false ? '休息时段' : cfg?.ownerChatMode === 'fast' ? '快速监听' : '节能检查';
    const status = !enabled ? '在配置 → 抖音 → 账号与连接 → 主人私信监听中开启。'
      : state.activeHours?.open === false ? '活跃时段恢复后继续检查。'
      : live?.checking ? '正在检查已绑定的主人会话…'
      : state.douyinIntake?.ownerChat || '等待首次检查。';
    if (settingsMode) {
      ownerSettingsBadge.textContent = enabled ? label + ' · 重启后关闭' : label;
      ownerChatSettingStatus.textContent = enabled
        ? `${label} · 约 ${interval} 秒一轮 · ${status}` + (live?.emojiChoices?.length ? ` · 网页可用 ${live.emojiChoices.length} 枚原生表情` : '')
        : '只接收特别关注中已绑定主人的私聊，重启后关闭。';
      return;
    }
    ownerChatBadge.textContent = label;
    ownerChatBadge.dataset.active = String(enabled && state.activeHours?.open !== false);
    ownerChatHeadline.textContent = status;
    ownerChatMeta[0][1].textContent = live?.checkedAt ? prettyTime(live.checkedAt) : '—';
    ownerChatMeta[1][1].textContent = live?.lastIncoming ? prettyTime(live.lastIncoming.at) : '—';
    ownerChatMeta[2][1].textContent = live?.lastReply ? prettyTime(live.lastReply.at) + (live.lastReply.status === 'sent' ? ' · 已有回执' : ' · 待核实') +
      (live.lastReply.nativeEmoji ? ' · [' + live.lastReply.nativeEmoji + ']' : '') : '—';
    ownerChatTimes.hidden = !enabled;
    ownerChatReceipt.hidden = !enabled || !live?.lastReply?.id;
    ownerChatReceipt.textContent = live?.lastReply?.id ? '抖音消息编号 ' + live.lastReply.id : '';
  }

  // Keep details mounted across filtering and polling.
  const activityGroupsByPlatform = Object.entries(names).map(([id, name]) => {
    const section = el('section', undefined, 'sm-activity-group');
    section.dataset.platform = id;
    section.setAttribute('aria-label', name + '关注与动态');
    const focus = focusView(async () => {
      await perform(async () => {
        await ctx.invoke('focusRefresh', [id]);
        await refresh();
      });
    }, ctx.signal, '特别关注', id);
    const empty = el('p', '', 'sm-muted');
    section.append(el('h4', name));
    if (id === 'douyin') section.append(ownerChatCard);
    section.append(focus.element);
    if (id === 'bilibili') section.append(mentionCard, dynamicRecords, dynamicPosts);
    if (id === 'douyin') section.append(groupRecords);
    section.append(empty);
    return { id, section, focus, empty };
  });
  function filterActivity(state: Snapshot) {
    let visible = false;
    for (const choice of railChoices)
      choice.hidden = !state.platforms.some(p => p.id === choice.dataset.platform && p.enabled);
    noActivity.hidden = railChoices.some(choice => !choice.hidden);
    for (const { id, section, empty } of activityGroupsByPlatform) {
      const enabled = state.platforms.some(p => p.id === id && p.enabled);
      const hasRecords = !!section.querySelector(':scope > details:not([hidden])');
      empty.hidden = hasRecords;
      empty.textContent = enabled ? '暂无关注记录。' : '平台未启用，暂无关注记录。';
      section.hidden = routeSelect.value !== id;
      if (!section.hidden) visible = true;
    }
    railEmpty.hidden = visible;
  }
  function focusSectionStart(section: HTMLElement) {
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
    section.scrollIntoView?.({ block: 'nearest', behavior: 'auto' });
  }
  function jumpTo(label: string, target: HTMLElement) {
    const b = el('button', label, 'sm-jump');
    b.type = 'button';
    b.onclick = () => focusSectionStart(target);
    return b;
  }
  root.append(header, alert);
  if (settingsMode) {
    platformColumn.append(capabilities);
    root.append(feedback, settings, experiments!.element);
  } else {
    const layout = el('div', undefined, 'sm-record-layout');
    const side = el('aside', undefined, 'sm-rail sm-activity');
    const sideHeading = el('div', undefined, 'sm-feed-heading');
    const sideTitle = el('h3', '关注与动态');
    sideHeading.append(sideTitle, jumpTo('回到作品 ↑', feedHeading));
    feedHeading.append(jumpTo('关注与动态 ↓', sideTitle));
    side.append(
      sideHeading,
      ...activityGroupsByPlatform.map(group => group.section),
      railEmpty,
      capabilities,
    );
    layout.append(feed, side);
    root.append(overview,layout);
  }
  let archivedRecords: Snapshot['outbox'] = [],
    archiveOffset = 0;
  const archiveButton = button(
    '查看较早发言',
    async () => {
      const r = await ctx.invoke<{ items: Snapshot['outbox'] }>('history', [50, archiveOffset]);
      archiveOffset += r.items.length;
      archivedRecords = [
        ...new Map([...archivedRecords, ...r.items].map((x) => [x.id, x])).values(),
      ];
      await refresh();
    },
    feed,
  );
  archiveButton.hidden = true;
  function link(label: string, url: string | undefined, parent: HTMLElement) {
    const href = safeBiliLink(url);
    if (!href) return;
    const a = el('a', label);
    a.href = href;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    parent.append(a);
  }
  let grouped: ReturnType<typeof buildInteractions> = [];
  let groupedRevision: string | undefined;
  let groupedArchive = -1;
  let rateScope = '';
  type Preparation = { purpose: string; reason?: string; advice: string[]; observation?: string };
  // Filters rebuild the DOM but reuse these records. New snapshots bring new record
  // objects so their notes are read again. Never cache live visibility checks.
  const preparations = new WeakMap<SendRecord, Promise<Preparation | null>>();
  function preparationFor(record: SendRecord) {
    const prior = preparations.get(record);
    if (prior) return prior;
    const pending = ctx.invoke<Preparation | null>('preparation', [record.id]).catch(error => {
      preparations.delete(record);
      throw error;
    });
    preparations.set(record, pending);
    return pending;
  }
  function renderTimeline(state: Snapshot, reset = false) {
    const newSnapshot = lastState !== state;
    lastState = state;
    // The overview can gain a line when the first visibility result arrives.
    // Capture the reading position before updating anything above the list.
    const scroller = scrollHost(), nearEdge = scroller.scrollTop < 24;
    const top = scroller === document.scrollingElement ? 0 : scroller.getBoundingClientRect().top;
    const visible = reset || nearEdge ? undefined : [...timeline.querySelectorAll<HTMLElement>('[data-anchor]')].find(
      n => n.getClientRects().length > 0 && n.getBoundingClientRect().bottom > top,
    );
    const offset = visible?.getBoundingClientRect().top;
    function restorePosition() {
      if (!visible || offset === undefined) return;
      const restored = timeline.contains(visible) ? visible :
        [...timeline.querySelectorAll<HTMLElement>('[data-anchor]')].find(n => n.dataset.anchor === visible.dataset.anchor);
      if (restored) scroller.scrollTop += restored.getBoundingClientRect().top - offset;
    }
    const now = Date.now();
    const days = Number(period.value);
    const since = days ? startOfWindow(now, days) : 0;
    const scope = [routeSelect.value, period.value, Math.floor(now / 60000)].join(':');
    if (newSnapshot || scope !== rateScope) {
      showOverview(state);
      filterActivity(state);
      showRates(state, routeSelect.value, now);
      rateScope = scope;
    }
    for(const [id,card] of routeCards)card.setAttribute('aria-pressed',String(id===routeSelect.value));
    for (const [key, b] of filterButtons)
      b.setAttribute('aria-pressed', String(activeFilter === key));
    const digest = JSON.stringify([
      since,
      state.recordsRevision ?? [state.inbox, state.outbox, state.videos, state.comments],
      archiveOffset,routeSelect.value,
      activeFilter,
      appliedQuery,
      order.value,
      workPage,
      activeFilter === 'roam' ? state.roaming?.recent : undefined,
    ]);
    if (digest === lastDigest && !reset) return restorePosition();
    if (
      timeline.contains(document.activeElement) &&
      document.activeElement instanceof HTMLInputElement
    )
      return restorePosition();
    for (const n of timeline.querySelectorAll<HTMLDetailsElement>('.sm-video')) {
      if (n.dataset.autoExpansion === 'true') continue;
      if (n.open) expanded.add(n.dataset.groupKey!);
      else expanded.delete(n.dataset.groupKey!);
    }
    ctx.memo?.set('expanded-videos', [...expanded]);
    const opened = new Set(
      [...timeline.querySelectorAll<HTMLDetailsElement>('details[open]')].map(
        (n) => n.dataset.keepKey,
      ),
    );
    if ((!state.recordsRevision && newSnapshot) || groupedRevision !== state.recordsRevision || groupedArchive !== archiveOffset) {
      grouped = buildInteractions(state.inbox, state.outbox, state.videos, state.comments);
      groupedRevision = state.recordsRevision;
      groupedArchive = archiveOffset;
    }
    const selectedGroups = routeSelect.value
      ? grouped.filter((g) => g.platform === routeSelect.value)
      : grouped;
    const all = since
      ? selectedGroups.flatMap((g) => {
          const threads = g.threads
            .map((t) => ({ ...t, entries: t.entries.filter((e) => e.at >= since && e.at <= now) }))
            .filter((t) => t.entries.length);
          return threads.length ? [{ ...g, threads }] : [];
        })
      : selectedGroups;
    const totals = new Map<string, number>();
    for (const g of all)
      for (const t of g.threads)
        for (const e of t.entries) {
          const key = e.pending ? 'pending' : e.record && deliveryGroup(e.record);
          if (key) totals.set(key, (totals.get(key) ?? 0) + 1);
        }
    for (const [key, n] of countsByFilter) {
      n.textContent = String(totals.get(key) ?? 0);
      n.classList.toggle('sm-zero', n.textContent === '0');
      filterButtons.get(key)?.setAttribute('aria-description', n.textContent + ' 条，点击筛选');
    }
    const notes: Partial<Record<InteractionFilter, string>> = {
      pending: '待回应 · 等待小鱼判断是否接话',
      public: '访客可见 · 核验时能从访客视角看到这条发言。',
      verify: '公开待核验 · 已提交，尚未确认别人能看到。请勿重复发送。',
      private: '仅自己可见 · 平台已受理，核验时访客看不到。展开回执可复查。',
      failed: '未发出 · 展开查看当次原因，重试前请检查是否已有后续回复。',
      unknown: '结果不明 · 先核对原楼层，再登记结果。不会自动重发。',
      sent: '已发出包含公开待核验和仅自己可见的记录。',
    };
    filterNote.textContent = notes[activeFilter] ?? '';
    filterNote.hidden = !filterNote.textContent;
    resetFilter.hidden = activeFilter === 'all' && !routeSelect.value && !appliedQuery &&
      period.value === '0' && order.value === 'newest';
    const groups = filterInteractions(all, activeFilter, appliedQuery);
    if (order.value === 'oldest') groups.reverse();
    if (!reset && (workPage > 0 || !nearEdge) && stableWorkKeys.length) {
      const positions = new Map(stableWorkKeys.map((key, index) => [key, index]));
      groups.sort(
        (a, b) =>
          (positions.get(a.key) ?? positions.size) - (positions.get(b.key) ?? positions.size),
      );
    }
    stableWorkKeys = groups.map((g) => g.key);
    const currentIds = new Set(
      all.flatMap((g) => g.threads.flatMap((t) => t.entries.map((e) => e.id))),
    );
    if (
      !reset &&
      (workPage > 0 || !nearEdge) &&
      latestIds.size &&
      [...currentIds].some((id) => !latestIds.has(id))
    )
      newest.hidden = false;
    latestIds = currentIds;
    lastDigest = digest;
    timeline.replaceChildren();
    const workPages = Math.max(1, Math.ceil(groups.length / 20));
    workPage = Math.max(0, Math.min(workPage, workPages - 1));
    workPager.hidden = groups.length === 0;
    renderPager(
      workPager,
      workPage,
      workPages,
      '共' + groups.length + '个作品 · 第' + (workPage + 1) + ' / ' + workPages + '页 · 每页20个',
      (page) => {
        workPage = page;
        lastDigest = '';
        if (lastState) renderTimeline(lastState, true);
        workPager.scrollIntoView({ block: 'start', behavior: 'auto' });
        workPager
          .querySelector<HTMLButtonElement>('[aria-current=page]')
          ?.focus({ preventScroll: true });
      },
    );
    for (const group of groups.slice(workPage * 20, (workPage + 1) * 20)) {
      const section = el('details', undefined, 'sm-video');
      section.dataset.platform = group.platform;
      section.dataset.groupKey = group.key;
      section.dataset.keepKey = 'video:' + group.key;
      section.dataset.autoExpansion = String(
        Boolean(appliedQuery.trim()) || activeFilter === 'pending',
      );
      section.open = section.dataset.autoExpansion === 'true'
        ? !collapsedMatches.has(group.key) : expanded.has(group.key);
      section.addEventListener(
        'toggle',
        () => {
          if (ctx.signal.aborted || !section.isConnected) return;
          if (section.open) drawBody();
          else {
            for (const n of body?.querySelectorAll<HTMLDetailsElement>('details[open]') ?? [])
              opened.add(n.dataset.keepKey);
            body?.remove();
            body = undefined;
          }
          if (section.dataset.autoExpansion === 'true') {
            if (section.open) collapsedMatches.delete(group.key);
            else collapsedMatches.add(group.key);
          } else {
            if (section.open) expanded.add(group.key);
            else expanded.delete(group.key);
            ctx.memo?.set('expanded-videos', [...expanded]);
          }
        },
      );
      const head = el('summary', undefined, 'sm-video-header');
      head.dataset.anchor = 'video:' + group.key;
      const entries = group.threads.flatMap((t) => t.entries);
      const counts = { sent: 0, rejected: 0, unknown: 0, sending: 0 };
      for (const entry of entries) if (entry.record) counts[entry.record.status]++;
      const waiting = entries.filter(e => e.pending).length;
      const matchLabel = countsByFilter.has(activeFilter) ? filterLabels[activeFilter] : '';
      const summary = matchLabel ?
        entries.filter(e => matchesEntry(e, activeFilter)).length + ' 条' + matchLabel : [
        counts.sent + ' 条已发出',
        counts.rejected && counts.rejected + ' 条未发出',
        counts.unknown && counts.unknown + ' 条发送待核对',
        counts.sending && counts.sending + ' 条发送中',
        waiting && waiting + ' 条待回应',
      ].filter(Boolean).join(' · ');
      head.setAttribute(
        'aria-label',
        group.video.title + '，' + summary,
      );
      const title = el('div');
      title.append(
        el(
          'span',
          (names[group.platform] ?? group.platform) + ' · ' + summary,
          'sm-eyebrow sm-platform-label',
        ),
        el('h4', group.video.title),
      );
      const latest = entries.find(e => e.at === group.latestAt && matchesEntry(e, activeFilter));
      const byline = el('div', undefined, 'sm-work-byline');
      if (group.video.author) byline.append(el('small', group.video.author));
      if (latest?.record) {
        const k = deliveryGroup(latest.record);
        const note = el(
          'small',
          '最近 · ' +
            latest.status +
            (k === 'failed' && latest.record.detail ? ' · ' + latest.record.detail : ''),
          'sm-outcome',
        );
        note.dataset.kind = k ?? '';
        byline.append(note);
      }
      if (byline.childElementCount) title.append(byline);
      const side = el('span', undefined, 'sm-video-side');
      side.append(el('time', prettyTime(group.latestAt)), el('span', '展开对话', 'sm-open-label'));
      head.append(title, side);
      section.append(head);
      let body: HTMLDivElement | undefined;
      const drawBody = () => {
        if (body) return;
        body = el('div', undefined, 'sm-video-body');
        section.append(body);
        const totalEntryPages = Math.max(1, Math.ceil(entries.length / 40));
        const entryPage = Math.max(
          0,
          Math.min(entryPages.get(group.key) ?? 0, totalEntryPages - 1),
        );
        entryPages.set(group.key, entryPage);
        const selected = new Set(
          [...entries]
            .sort(
              (a, b) =>
                (Number(matchesEntry(b,activeFilter))-Number(matchesEntry(a,activeFilter))) ||
                (order.value === 'oldest' ? a.at - b.at : b.at - a.at),
            )
            .slice(entryPage * 40, (entryPage + 1) * 40)
            .map((e) => e.id),
        );
        const open = el('div', undefined, 'sm-video-tools');
        link(group.platform==='tieba'?'打开原帖 ↗':group.platform==='xiaohongshu'?'打开笔记 ↗':'打开作品 ↗', group.video.url, open);
        body.append(open);
        const threads = order.value === 'oldest' ? [...group.threads].reverse() : group.threads;
        for (const thread of threads) {
          const threadEl = el('div', undefined, 'sm-thread');
          for (const e of thread.entries) {
            if (!selected.has(e.id)) continue;
            const card = el('article', undefined, 'sm-event sm-' + e.direction);
            card.dataset.platform = group.platform;
            card.dataset.eventId = e.id;
            card.dataset.anchor = e.id;
            if (activeFilter !== 'all' && matchesEntry(e, activeFilter)) card.dataset.match = 'true';
            const meta = el('div', undefined, 'sm-event-meta');
            const tags = el('div', undefined, 'sm-tags');
            tags.append(el('span', e.kind, 'sm-tag'));
            tags.append(
              el(
                'span',
                e.status,
                'sm-tag ' +
                  (e.pending
                    ? 'sm-tag-wait'
                    : e.status === '访客可见'
                      ? 'sm-tag-good'
                      : ['仅自己可见', '未发出', '发送待核对'].includes(e.status)
                        ? 'sm-tag-note'
                        : ''),
              ),
            );
            if(e.record?.status==='unknown')tags.append(el('span','请核对原楼，勿重发','sm-tag sm-tag-note'));
            if (e.inbox?.retryAt && Date.parse(e.inbox.retryAt) > Date.now()) {
              const tag = el('span', '最早 '+prettyTime(e.inbox.retryAt)+' 再考虑', 'sm-tag sm-tag-quiet');
              tag.title = prettyTime(e.inbox.retryAt) + '后再考虑';
              tags.append(tag);
            }
            if (e.record?.roamId) tags.append(el('span', '闲逛', 'sm-tag sm-tag-quiet'));
            const when = el('time', prettyTime(e.at));
            when.dateTime = new Date(e.at).toISOString();
            meta.append(tags, when);
            card.append(
              meta,
              el('strong', e.direction === 'incoming' ? e.author : e.record?.status === 'rejected' ? '拟发内容' : '我的发言', 'sm-speaker'),
            );
            if (
              e.quote?.text &&
              !thread.entries.some(
                (i) =>
                  selected.has(i.id) &&
                  i.direction === 'incoming' &&
                  i.target.parent === e.quote?.target.parent,
              )
            ) {
              const quote = el('blockquote');
              quote.append(
                el('span', e.quote.author ? '回复 ' + e.quote.author : '回复原评论', 'sm-muted'),
                el('p', e.quote.text),
              );
              card.append(quote);
            }
            if (e.text.length > 260) {
              const body = el('details', undefined, 'sm-long-message');
              body.dataset.keepKey = 'body:' + e.id;
              body.open = opened.has(body.dataset.keepKey);
              const summary = el('summary');
              const preview = el('span', e.text.slice(0, 110) + '…', 'sm-preview'),
                more = el('span', body.open ? '收起正文' : '展开全文', 'sm-more');
              summary.append(preview, more);
              body.append(summary, el('p', e.text, 'sm-body'));
              body.addEventListener(
                'toggle',
                () => {
                  more.textContent = body.open ? '收起正文' : '展开全文';
                },
              );
              card.append(body);
            } else card.append(el('p', e.text, 'sm-body'));
            if (e.record?.status === 'rejected' && e.record.detail)
              card.append(el('p', '未发出原因：' + e.record.detail, 'sm-muted'));
            let receiptNote: HTMLElement | undefined;
            if (e.record?.platform === 'bilibili') {
              const r = e.record;
              if (r.platformNotice) card.append(el('p', 'B 站提示 · ' + r.platformNotice, 'sm-platform-notice'));
              if (r.status === 'sent' && r.receiptId) {
                const check = r.visibility?.guestCheck;
                const message = check === 'visible' ? '访客列表已查到该编号'
                  : check === 'absent' ? '访客列表未找到该编号'
                  : check === 'inconclusive' ? '访客核验未完成'
                  : r.visibility?.status === 'public' ? '核验时访客可见'
                  : '尚无访客可见的证据';
                receiptNote = el('p', '回执 ' + r.receiptId + ' · ' + message +
                  (r.visibilityInconclusiveAt ? '。最近复查未完成，保留上次结果。' : ''), 'sm-receipt-check');
                const checkpoints = replyCheckpoints(r);
                if (checkpoints) card.append(el('p', checkpoints, 'sm-checkpoints'));
              }
            }
            const actions = el('div', undefined, 'sm-event-actions');
            link(
              (group.platform === 'tieba' || (e.record && !e.record.receiptId)) ? '查看原楼层 ↗' : '定位这条评论 ↗',
              e.url,
              actions,
            );
            if (e.inbox?.status === 'pending')
              button(
                '标记已处理',
                async () => {
                  await ctx.invoke('handled', [e.inbox!.id]);
                  await refresh();
                },
                actions,
              );

            if (e.record?.status === 'unknown') {
              const receipt = el('input');
              receipt.placeholder = '核实后的评论编号';
              receipt.setAttribute('aria-label', '核实后的评论编号');
              actions.append(receipt);
              button(
                '已核实发布',
                async () => {
                  await ctx.invoke('resolve', [e.record!.id, 'sent', receipt.value]);
                  await refresh();
                },
                actions,
              );
              button(
                '已核实未发布',
                async () => {
                  await ctx.invoke('resolve', [e.record!.id, 'rejected']);
                  await refresh();
                },
                actions,
              );
            }
            if (e.inbox?.handling) {
              const reason = el('p', e.inbox.handling.reason, 'sm-muted');
              if (e.status === '后续已回复') {
                const earlier = fold('此前跳过的原因', 'sm-receipt');
                earlier.dataset.keepKey = 'earlier:' + e.id;
                earlier.open = opened.has(earlier.dataset.keepKey);
                earlier.append(reason);
                card.append(earlier);
              } else card.append(reason);
            }
            card.append(actions);
            if (e.record) {
              const r = e.record,
                detail = el('details', undefined, 'sm-receipt');
              detail.dataset.keepKey = e.id;
              detail.open = opened.has(e.id);
              const canVerify = r.platform === 'bilibili' && r.status === 'sent' && r.receiptId;
              detail.append(el('summary', canVerify ? '回执与发言前整理 · 复查公开状态' : '回执与发言前整理'));
              if (receiptNote) detail.append(receiptNote);
              if ('deferredPreparation' in r && r.deferredPreparation) {
                const body = el('div', undefined, 'sm-muted');
                detail.append(body);
                let loaded = false;
                const load = async () => {
                  if (!detail.open || loaded || ctx.signal.aborted) return;
                  loaded = true;
                  body.textContent = '正在读取整理记录…';
                  try {
                    const prep = await preparationFor(r);
                    if (ctx.signal.aborted) return;
                    body.replaceChildren(
                      ...(prep ? [prep.purpose, prep.reason, ...prep.advice, prep.observation] : ['暂无整理记录'])
                        .filter(Boolean)
                        .map((t) => el('p', t)),
                    );
                  } catch {
                    loaded = false;
                    body.textContent = '读取失败，收起后重新展开可重试。';
                  }
                };
                detail.ontoggle = () => void load();
                if (detail.open) void load();
              } else if (r.preparation) {
                detail.append(el('p', '发言目的：' + r.preparation.purpose));
                if (r.preparation.judgment) detail.append(el('p', r.preparation.judgment.reason, 'sm-muted'));
                for (const advice of r.preparation.advice) detail.append(el('p', advice, 'sm-muted'));
                if (r.preparation.video?.observation)
                  detail.append(el('p', r.preparation.video.observation, 'sm-muted'));
              }
              if (r.detail && r.status !== 'rejected') detail.append(el('p', r.detail, 'sm-muted'));
              if (r.visibility)
                detail.append(
                  el('p', r.visibility.detail, 'sm-muted'),
                  el('small', '核验于 ' + prettyTime(r.visibility.checkedAt)),
                );
              detail.append(
                el(
                  'small',
                  (r.transport === 'api'
                    ? '接口发送'
                    : r.transport === 'browser'
                      ? '网页发送'
                      : '发送记录') + (r.receiptId && !canVerify ? ' · 评论 ' + r.receiptId : ''),
                ),
              );
              if (canVerify) {
                if (r.platformState != null && r.visibility?.platformState != null &&
                    r.platformState !== r.visibility.platformState)
                  detail.append(el('p', '提交时平台状态 ' + r.platformState + '，核验时为 ' + r.visibility.platformState + '。'));
                if (r.visibilityInconclusiveAt)
                  detail.append(el('p', prettyTime(r.visibilityInconclusiveAt) + ' 复查未能确认，以上保留上次结果。', 'sm-muted'));
                detail.append(el('p', '只有访客列表查到对应评论编号，才确认当时公开。复查只查询原编号，不会重发。', 'sm-muted'));
                const row = el('div', undefined, 'sm-toolbar');
                const recheck = button('复查公开状态', async () => {
                  recheck.textContent = '正在核对访客列表…';
                  try {
                    const updated = await ctx.invoke<SendRecord>('verify', [r.id]);
                    if (updated.id === r.id && archivedRecords.some(item => item.id === r.id)) {
                      archivedRecords = archivedRecords.map(item => item.id === r.id ? updated : item);
                      groupedArchive = -1;
                      lastDigest = '';
                    }
                    await refresh();
                  } finally {
                    recheck.textContent = '复查公开状态';
                  }
                }, row);
                recheck.title = '只查询原评论编号，不会重新发送';
                detail.append(row);
              }
              card.append(detail);
            }
            threadEl.append(card);
          }
          if (threadEl.childElementCount) body.append(threadEl);
        }
        if (totalEntryPages > 1) {
          const pager = el('nav', undefined, 'sm-toolbar sm-pagination sm-entry-pager');
          pager.setAttribute('aria-label', '对话分页');
          renderPager(
            pager,
            entryPage,
            totalEntryPages,
            '共' +
              entries.length +
              '条 · 第' +
              (entryPage + 1) +
              ' / ' +
              totalEntryPages +
              '页 · 每页40条',
            (page) => {
              entryPages.set(group.key, page);
              body?.remove();
              body = undefined;
              drawBody();
              head.scrollIntoView({ block: 'start', behavior: 'auto' });
              section
                .querySelector<HTMLButtonElement>('.sm-entry-pager [aria-current=page]')
                ?.focus({ preventScroll: true });
            },
          );
          body.append(pager);
        }
      };
      if (section.open) drawBody();
      timeline.append(section);
    }
    if (activeFilter === 'roam' && state.roaming?.recent.length) {
      const journal = el('section', undefined, 'sm-reading-notes');
      journal.append(el('h4', '最近读到的东西'));
      for (const r of state.roaming.recent) {
        if((routeSelect.value && r.platform!==routeSelect.value)||Date.parse(r.createdAt)<since)continue;
        const entry = el('article');
        entry.append(
          el('small', prettyTime(r.createdAt)),
          el(
            'p',
            r.summary ||
              (r.status === 'active'
                ? '正在阅读，稍后留下心得。'
                : r.status === 'offered'
                  ? '闲逛机会，等待选择。'
                  : '这轮没有留下心得。'),
          ),
        );
        for (const v of r.videos) link(v.title, v.url, entry);
        journal.append(entry);
      }
      if(journal.childElementCount>1)timeline.append(journal);
    }
    if (!timeline.childElementCount)
      timeline.append(
        el(
          'p',
          appliedQuery
            ? '没有找到对应互动。'
            : activeFilter === 'pending'
              ? '暂时没有需要回应的评论。'
              : activeFilter === 'sent'
                ? '还没有已发出的评论。'
                : activeFilter === 'roam'
                  ? '有空闲逛后，见闻和发言会留在这里。'
                  : activeFilter==='all'?'收到的评论和发言会按作品与楼层显示。':'当前范围没有这类记录。',
          'sm-empty',
        ),
      );
    if (reset) newest.hidden = true;
    else restorePosition();
  }
  async function perform(action: () => Promise<void>, b?: HTMLButtonElement) {
    if (b) {
      b.disabled = true;
      b.setAttribute('aria-busy', 'true');
    }
    alert.hidden = true;
    try {
      await action();
    } catch (e) {
      if (!ctx.signal.aborted) {
        alert.textContent = e instanceof Error ? e.message : '操作失败';
        alert.hidden = false;
      }
    } finally {
      if (b) {
        b.disabled = false;
        b.removeAttribute('aria-busy');
      }
    }
  }
  function render(state: Snapshot) {
    const r = state.roaming;
    idleSample = typeof r?.idleSeconds === 'number' && typeof r.idle === 'boolean'
      ? { seconds: r.idleSeconds, idle: r.idle, at: Date.now() } : undefined;
    updateIdleClock();
    renderOwnerChat(state);
    if (settingsMode) renderSettings(state);
    else renderRecords(state);
    const error = state.lastError || (settingsMode && state.platforms.find(p => p.id === 'bilibili')?.error);
    if (error) {
      alert.textContent = error;
      alert.hidden = false;
    }
  }
  function renderRecords(state: Snapshot) {
    dynamicRecords.hidden = !state.dynamics?.items.length;
    dynamicBody.replaceChildren();
    for (const d of state.dynamics?.items ?? []) {
      const item = el('article', undefined, 'sm-entry');
      item.append(
        el('small', d.author + ' · ' + prettyTime(d.publishedAt * 1000)),
        el('p', (d.title ? d.title + '\n' : '') + d.text),
      );
      if (d.imageCount)
        item.append(el('small', d.imageCount + '张图片 · 本次只读取文字，未观察图片'));
      link('打开原动态', d.url, item);
      dynamicBody.append(item);
    }
    dynamicPosts.hidden = !state.dynamics?.posts?.length;
    dynamicPostBody.replaceChildren();
    for (const r of state.dynamics?.posts ?? []) {
      const item = el('article', undefined, 'sm-entry');
      const label = {
        prepared: '草稿待发布',
        sending: '正在提交',
        sent: '已受理',
        unknown: '结果待核实 · 不补发',
        rejected: '未提交 / 未获准',
      }[r.status];
      item.append(
        el(
          'small',
          prettyTime(r.attemptedAt ?? r.createdAt) +
            ' · ' +
            (r.autonomous ? '自主动态 · ' : '') +
            label,
        ),
        el('p', (r.mention ? '@' + r.mention.name + ' ' : '') + r.text),
      );
      if (r.detail) item.append(el('small', r.detail));
      link('打开这条动态', r.url, item);
      dynamicPostBody.append(item);
    }
    renderGroups(state);
    const biliFocus = state.focusPlatforms?.bilibili ?? state.focus;
    mentionCard.hidden = !state.platforms.some(p => p.id === 'bilibili' && p.enabled) && !state.biliMentions?.recent.length;
    renderMentions(state, biliFocus);
    for (const { id, focus } of activityGroupsByPlatform) {
      const platform = state.platforms.find(entry => entry.id === id);
      focus.render(id === 'bilibili' ? biliFocus : state.focusPlatforms?.[id],
        platform?.enabled ?? false, platform?.publishing?.ownerCommentsToday);
    }
    const historyCount = state.resources?.history.count ?? 0;
    archiveButton.hidden = historyCount === 0;
    archiveButton.disabled = archiveOffset >= historyCount;
    archiveButton.textContent = archiveButton.disabled
      ? '较早记录已全部加载'
      : '查看较早发言（已加载' + archiveOffset + '条）';
    renderTimeline(archivedRecords.length ? {
      ...state,
      outbox: [...new Map([...archivedRecords, ...state.outbox].map(r => [r.id, r])).values()]
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)),
    } : state);
  }
  function renderSettings(state: Snapshot) {
    renderEvidence(state);
    renderGroupSettings(state);
    readDynamicsButton.disabled = !state.dynamics?.enabled;
    const p = state.platforms.find((p) => p.id === 'bilibili');
    const dy = state.platforms.find((p) => p.id === 'douyin');
    for (const [id, tab] of platformButtons) {
      const platform = state.platforms.find((entry) => entry.id === id);
      const publicState = isPublicPostPlatform(id) ? state.publicPlatforms?.[id] : undefined;
      const badge = tab.querySelector('small')!;
      const status = !platform?.enabled ? '未启用'
        : id === 'douyin' && state.douyin?.verification?.paused ? '需人工验证'
        : platform.error || publicState?.paused ? '连接待检查'
        : platform.account && (publicState?.bound ?? true) ? '已连接' : '已启用 · 登录待核对';
      badge.textContent = status;
      badge.dataset.attention = String(status === '需人工验证' || status === '连接待检查');
      badge.dataset.connected = String(Boolean(platform?.enabled && status === '已连接'));
    }
    refreshSaveHints();
    dyControls.render(state);
    const incoming = state.config?.douyinIntake;
    intakeBadge.textContent = '@ ' + (incoming?.mentions ? '已开启' : '未开启') +
      ' · ' + (incoming?.ownerChat ? '分享随私聊接收' : incoming?.shares ? '分享已开启' : '分享未开启');
    douyinIntakeStatus.textContent = [
      incoming?.mentions ? '评论 @ · ' + (state.douyinIntake?.mentions || '等待检查') : '',
      incoming?.shares && !incoming.ownerChat ? '私信分享 · ' + (state.douyinIntake?.shares || '等待检查') : '',
    ].filter(Boolean).join('　');
    douyinIntakeStatus.hidden = !douyinIntakeStatus.textContent;
    experiments?.renderVoice(state.config);
    experiments?.renderPublic(
      state.publicPlatforms,
      state.platforms.find(platform => platform.id === 'xiaohongshu')?.publishing?.ownerCommentsToday,
    );
    const biliFocus = state.focusPlatforms?.bilibili ?? state.focus;
    const dyFocus = state.focusPlatforms?.douyin;
    const biliOwnerCount = p?.publishing?.ownerCommentsToday;
    const dyOwnerCount = dy?.publishing?.ownerCommentsToday;
    for (const [node, focus, platformEnabled, ownerCount] of [
      [biliFocusStatus, biliFocus, p?.enabled ?? true, biliOwnerCount],
      [douyinFocusStatus, dyFocus, dy?.enabled ?? true, dyOwnerCount],
    ] as const) {
      const view = focusStatus(focus, platformEnabled, ownerCount);
      node.textContent = view.label + '\n' + view.detail;
      node.dataset.state = view.tone;
      node.classList.add('sm-focus-status');
      node.setAttribute('role', 'status');
      const summary = node.parentElement?.querySelector('summary');
      if (summary) {
        const badge = summary.querySelector('.sm-fold-status') ?? el('span', '', 'sm-fold-status');
        badge.textContent = view.label;
        summary.append(badge);
      }
    }
    if (
      state.config &&
      ![...extraInputs.values()].includes(document.activeElement as HTMLInputElement)
    ) {
      for (const [path, input] of extraInputs) {
        if (dirtyExtras.has(path)) continue;
        const parts = path.slice('worlds.socialmedia.'.length).split('.');
        let value: unknown = state.config;
        for (const part of parts) value = (value as Record<string, unknown>)?.[part];
        if (parts[0] === 'platforms' && parts[2] === 'roaming') {
          const key = parts[3] as keyof RoamingConfig;
          value =
            key === 'enabled'
              ? (state.config.platforms[parts[1]].roaming?.enabled ?? true)
              : roamingConfig(state.config, parts[1])[key];
        }
        if (path.endsWith('.outsideReplyLimit')) value ??= 5;
        if (path.endsWith('.visualDaily')) value ??= 'inherit';
        if (path.endsWith('.corpusWeight')) value ??= state.config.experiments?.corpus ? 'medium' : 'off';
        if (input instanceof HTMLInputElement && input.type === 'checkbox')
          input.checked = Boolean(value);
        else input.value = String(value ?? '');
      }
    }
    syncVisualControls();
    for (const path of numberControls.keys()) syncNumberPreset(path);
    enabled.checked = p?.enabled ?? state.config?.platforms.bilibili?.enabled ?? false;
    notificationsToggle.checked = p?.monitor ?? state.config?.platforms.bilibili?.monitor.enabled ?? false;
    posting.checked = p?.posting ?? state.config?.platforms.bilibili?.posting.enabled ?? false;
    const r = state.roaming;
    for (const [id, card] of roamCards) {
      const policy =
        r?.platforms?.[id]?.limits ?? (state.config ? roamingConfig(state.config, id) : undefined);
      const used = r?.platforms?.[id]?.usedToday ?? 0;
      roamStatuses.get(id)!.textContent = policy
        ? (policy.enabled ? '已开启' : '总开关或平台闲逛未开启') +
          ' · ' +
          (policy.mode === 'free'
            ? '放养 · 今日已逛' + used + '轮'
            : '今日' + used + '/' + policy.maxDailySessions + '轮') +
          ' · 空闲' +
          policy.idleMinutes +
          '分钟后，间隔' +
          policy.minIntervalMinutes +
          '分钟'
        : '沿用统一默认';
      const summary = card.querySelector('summary')!;
      let badge = summary.querySelector<HTMLElement>('.sm-fold-status');
      if (!badge) { badge = el('span', '', 'sm-fold-status'); summary.append(badge); }
      badge.textContent = !policy ? '' : !policy.enabled ? '关闭' : '空闲 ' + policy.idleMinutes + ' 分钟 · 间隔 ' + policy.minIntervalMinutes + ' 分钟';
      for (const b of card.querySelectorAll<HTMLButtonElement>('[data-roam-preset]')) {
        const preset = ROAMING_PRESETS[b.dataset.roamPreset as keyof typeof ROAMING_PRESETS];
        b.setAttribute(
          'aria-pressed',
          String(
            Boolean(policy) &&
              Object.entries(preset).every(
                ([k, v]) =>
                  (k === 'mode'
                    ? (policy!.mode ?? 'bounded')
                    : policy![k as keyof RoamingConfig]) === v,
              ),
          ),
        );
      }
    }
    const hours = { ...DEFAULT_ACTIVE_HOURS, ...state.config?.activeHours };
    if (!hoursDirty) {
      hoursOn.checked = hours.enabled;
      startTime.value = hours.start;
      endTime.value = hours.end;
      hoursFields.hidden = !hours.enabled;

    }
    hoursBadge.textContent = hours.enabled && hours.start !== hours.end ? hours.start + '–' + hours.end : '全天';
    hoursStatus.textContent = (hours.enabled && hours.start !== hours.end
      ? (state.activeHours?.open === false ? '休息中' : '活跃时段') + ' · ' + hours.start + '–' + hours.end
      : '全天可活动') + (state.activeHours?.timezone ? ' · ' + state.activeHours.timezone : '');
    roamingEnabled.checked = r?.enabled ?? false;
    roamSummary.textContent = !r
      ? '正在读取闲逛状态…'
      : r.enabled
        ? '已开启 · 各平台独立计数，按各自等待轮流闲逛'
        : '已暂停发起新闲逛，各平台设置会保留。';
    roamPlatformStates.replaceChildren();
    for (const [id, title] of platformPanels) {
      const policy =
        r?.platforms?.[id]?.limits ?? (state.config ? roamingConfig(state.config, id) : undefined);
      const chip = el(
        'span',
        title +
          ' · ' +
          (policy?.enabled ? (policy.mode === 'free' ? '放养' : '按额度闲逛') : '暂停') +
          ' · 今日' +
          (r?.platforms?.[id]?.usedToday ?? 0) +
          '轮',
        'sm-platform-state',
      );
      chip.dataset.platform = id;
      roamPlatformStates.append(chip);
    }
    const officialWindow = state.publishing?.browser.officialWindow ?? state.config?.browser?.officialWindow ?? false;
    qrButton.hidden = credentials.hidden = officialWindow;
    if (officialWindow && webLogin.parentElement === advanced) {
      clearQr();
      secret.value = '';
      credentials.open = false;
      toolbar.before(webLogin);
    } else if (!officialWindow && webLogin.parentElement !== advanced) {
      advanced.insertBefore(webLogin, browserDiagnostic);
    }
    webLogin.classList.toggle('sm-login-desk', officialWindow);
    const ordinary = state.publishing?.browser.ordinaryLogin === true;
    const edge = officialWindow && state.publishing?.browser.ordinaryEdgeAvailable === true;
    const loginOpen = ordinary || !!state.publishing?.browser.loginOpen;
    ordinaryEdge.hidden = !edge || loginOpen;
    openWeb.hidden = ordinary;
    openWeb.textContent = loginOpen ? '切回登录窗口' : '打开B站网页登录';
    openWeb.classList.toggle('sm-next-step', !loginOpen && !p?.account);
    finishWeb.hidden = closeWeb.hidden = !loginOpen;
    finishWeb.classList.toggle('sm-next-step', loginOpen);
    closeWeb.textContent = ordinary ? '取消登录核对' : '关闭B站登录窗口';
    webLoginHelp.textContent = ordinary
      ? '请在刚打开的普通 Edge 里核对' + (p?.account ? '「' + p.account.name + '」' : 'B站账号') +
        '，关闭该独立窗口后点「完成B站网页登录」。'
      : loginOpen
      ? '在专用窗口完成登录，确认' + (p?.account ? '是「' + p.account.name + '」' : '账号正确') +
        '后，点「完成B站网页登录」。'
      : officialWindow
      ? (edge ? '普通 Edge 独立窗口' : '专用窗口') +
        (p?.account ? '使用「' + p.account.name + '」，空闲时可直接关闭。换号请先在「连接选项」退出登录。'
          : '与日常浏览器账号分开。首次使用请打开窗口，扫码核对账号。')
      : '扫码不便时可在专用窗口登录。仅支持 bilibili.com 账号，暂不支持 Bstation 或 bilibili.tv。';
    connectionSummary.textContent = p?.account
      ? '已登录 ' + p.account.name + (p.lastPollAt ? ' · 最近同步 ' + prettyTime(p.lastPollAt) : '')
      : p?.enabled
        ? '已启用 · 等待核对登录'
        : '未启用';
    const browserResult = diagnosticRows.get('检查网页发评')!;
    if (browserResult.hidden && state.publishing?.browser.detail) {
      browserResult.hidden = false;
      browserResult.dataset.state = state.publishing.browser.ready ? 'success' : 'error';
      browserResult.textContent =
        '最近网页状态 · ' +
        state.publishing.browser.detail +
        (state.publishing.browser.checkedAt
          ? ' · ' + prettyTime(state.publishing.browser.checkedAt)
          : '');
    }
    if (state.publishing)
      hint.textContent =
        state.publishing.transport === 'browser'
          ? (state.publishing.browser.available ? '' : '未找到浏览器，请在配置中填写程序路径。')
          : '当前使用接口直发（实验）。以访客核验为准，公开状态不明时不会重复发评。';
    hint.hidden = !hint.textContent;
    const rsrc = state.resources;
    if (rsrc) {
      const mb = (n: number) => (n / 1048576).toFixed(1) + 'MB';
      for (const [id, usage] of learningUsage) {
        const mode = state.config?.platforms[id]?.visualDaily ?? 'inherit';
        const unlimited = mode === 'inherit' ? rsrc.unlimitedDailyVisualCalls : mode === 'unlimited';
        usage.textContent = rsrc.maxDailyVisualCalls === 0 ? '全局画面已关闭' :
          '本站今日已看 ' + (rsrc.byPlatform?.[id] ?? 0) + ' 次 · ' +
          (unlimited ? '每日不限次数' : '本站上限 ' + rsrc.maxDailyVisualCalls + ' 次');
      }
      visualToday.textContent = rsrc.maxDailyVisualCalls === 0
        ? '画面已关闭 · 今日已看 ' + rsrc.todayCalls + ' 次'
        : '今天已看 ' + rsrc.todayCalls +
          (rsrc.byPlatform ? ' 次 · 各平台独立计数' :
            (rsrc.unlimitedDailyVisualCalls ? ' 次 · 每日次数不限' : ' / ' + rsrc.maxDailyVisualCalls + ' 次'));
      resourceStatus.textContent =
        '图片缓存 ' +
        mb(rsrc.cacheBytes) +
        ' · 累计图片交付 ' +
        mb(rsrc.publishedBytes) +
        ' / ' +
        mb(rsrc.maxPublishedBytes) +
        ' · 归档 ' +
        rsrc.history.count +
        ' 条 / ' +
        mb(rsrc.history.bytes);
    }
  }
  type Records = Pick<Snapshot, 'inbox' | 'outbox' | 'videos' | 'comments'>;
  let records: Records = { inbox: [], outbox: [] };
  let recordsRevision: string | undefined;
  async function refresh() {
    if (refreshing || ctx.signal.aborted) return;
    refreshing = true;
    try {
      const s = await ctx.invoke<Omit<Snapshot, keyof Records> & Partial<Records>>(
        'status', ['compact', recordsRevision ?? null, 'lazy'],
      );
      if (ctx.signal.aborted) return;
      if (s.inbox && s.outbox) {
        records = { inbox: s.inbox, outbox: s.outbox, videos: s.videos, comments: s.comments };
        recordsRevision = s.recordsRevision;
      }
      render({ ...s, ...records });
    } finally {
      refreshing = false;
    }
  }
  void perform(refresh);
  if (settingsMode) ctx.interval(() => {
    if (qrActive && !qrPolling) {
      qrPolling = true;
      const revision = qrRevision;
      void perform(async () => {
        try {
          const r = await ctx.invoke<{ status: string }>('loginPoll');
          if (ctx.signal.aborted || revision !== qrRevision) return;
          if (r.status === 'success' || r.status === 'superseded') {
            clearQr();
            await refresh();
          } else if (r.status === 'expired' || r.status === 'error') {
            qrActive = false;
            qrHint.textContent = '二维码已失效，请重新获取。';
          } else if (r.status === 'scanned') qrHint.textContent = '已扫码，请在手机上确认。';
        } finally {
          qrPolling = false;
        }
      });
    }
  }, 3000);
  let observing = false;
  if (!settingsMode) ctx.interval(async () => {
    const state = lastState;
    if (!state?.activity || observing || refreshing || ctx.signal.aborted ||
        document.hidden || !diagnostics.open || diagnostics.hidden || !monitor.getClientRects().length) return;
    observing = true;
    try {
      const info = await ctx.invoke<Activity>('activity', []);
      if (!ctx.signal.aborted && lastState === state && info?.bilibili && info.douyin) {
        state.activity = info;
        renderActivity(state);
      }
    } catch { /* The regular refresh reports disconnection. */ }
    finally { observing = false; }
  }, 3000);
  ctx.interval(() => void perform(refresh), 10000);
}
export const mountSettings = (ctx: WebUiPanelContext) => mount(ctx, true);
export default { panels: { desk: { mount }, settings: { mount: mountSettings } } };
