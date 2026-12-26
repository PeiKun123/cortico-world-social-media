import { BrowserMeter } from '../browser-activity.ts';
import type { DynamicPost, DynamicPostResult } from '../dynamic-publishing.ts';
import { submitDynamicPage, matchesPostedDynamic } from './bilibili-dynamic-publish.ts';
import { browserCacheArgs, clearNetworkCache } from '../resources.ts';
import { readDynamicPage, dynamicId } from './bilibili-dynamics.ts';
import { readHomeRecommendations, readVideoSuggestions } from './bilibili-feed.ts';
import { existsSync, readFileSync } from 'node:fs';
import childProcess, { type ChildProcess } from 'node:child_process';
import { basename, join, resolve } from 'node:path';
import {
  chromium,
  type BrowserContext,
  type Locator,
  type Page,
  type Request,
  type Route,
} from 'playwright-core';
import { PlatformError, type CommentTarget, type FocusMention, type SendReceipt } from '../platform.ts';
import { bilibiliCommentReceipt, cleanCookie, normalizeTarget, numericId, parsePlatformJson } from './bilibili.ts';

const ORIGIN = 'https://www.bilibili.com';
const ADD = 'https://api.bilibili.com/x/v2/reply/add';
const EDITORS = 'bili-comment-box';
const INPUT = 'textarea:visible, [contenteditable="true"]:visible';
const blockEarlyComment = (route: Route) => route.abort();
const videoPagePaths = new Set([
  '/x/internal/gaia-gateway/ExClimbWuzhi',
  '/x/internal/gaia-gateway/ExClimbCongLing',
]);
type CommentVisit = {
  window: boolean;
  check: boolean;
  homeFirst: boolean;
  videoUrl?: string;
  directRoot?: CommentTarget;
  phase: 'loading' | 'editing' | 'submitting';
  startup: Promise<boolean>[];
  editing: Promise<boolean>[];
  later: number;
  checkOnly: number;
  checkAfterLoad: number;
  blockedKnown: Set<string>;
  blockedOther: number;
};

// The video page can use the same native requests before and after editing.
// Observe HTTP completion only. Never build, inspect or replay a body.
function videoRequestBlock(page: Page, request: Request, visit: CommentVisit) {
  if (!visit.window || !visit.videoUrl) return '非官网视频窗口';
  if (request.method() !== 'POST') return '请求方法不匹配';
  if (!['xhr', 'fetch'].includes(request.resourceType())) return '非页面数据请求';
  if (request.redirectedFrom()) return '请求发生跳转';
  if (request.headers().origin !== ORIGIN) return '请求来源不匹配';
  const current = new URL(page.url());
  if (current.origin !== ORIGIN) return '官网页面尚未就绪';
  if (current.pathname.replace(/\/$/, '') !== new URL(visit.videoUrl).pathname.replace(/\/$/, ''))
    return '视频地址尚未核实';
  try {
    const frame = request.frame();
    if (frame === page.mainFrame()) return;
    // The official player embeds its own session page. Only the two existing
    // native page operations can originate there, never the comment form.
    if (frame.isDetached() || frame.parentFrame() !== page.mainFrame()) return '来自子页面';
    const child = new URL(frame.url());
    if (child.origin !== ORIGIN || !child.pathname.startsWith('/correspond/')) return '来自子页面';
  } catch {
    return '无法核实所属页面';
  }
}

function visitSummary(visit: CommentVisit) {
  return (visit.editing.length ? '发布前已完成 ' + visit.editing.length + ' 个编辑阶段的官网请求。' : '') +
    (visit.later ? '进入发布阶段后，官网又发起了 ' + visit.later + ' 个请求。' : '') +
    (visit.checkOnly ? '只读检查，已阻止 ' + visit.checkOnly + ' 个原页请求。' +
      '其中 ' + visit.checkAfterLoad + ' 个在加载后发起。' : '') +
    (visit.blockedKnown.size ? '已拦截原页请求（' + [...visit.blockedKnown].join('、') + '）。' : '') +
    (visit.blockedOther ? '已阻止 ' + visit.blockedOther + ' 个未识别的网关请求。' : '');
}

// A second request may start while the first is settling. Use one deadline
// for the whole phase, and never wait on a request caused by the submit click.
async function settleVideoRequests(page: Page, pending: Promise<boolean>[], signal: AbortSignal, phase: string) {
  signal.throwIfAborted();
  if (!pending.length) return;
  const timeout = page.waitForTimeout(4000).then(() => false);
  let start = 0;
  while (start < pending.length) {
    const batch = pending.slice(start);
    start += batch.length;
    const ok = await Promise.race([Promise.all(batch).then(results => results.every(Boolean)), timeout]);
    signal.throwIfAborted();
    if (!ok)
      throw new PlatformError('B站官网' + phase + '未完成，尚未提交。请在专用窗口确认页面是否正常。', 'rejected');
  }
}

async function finishVideoStartup(page: Page, visit: CommentVisit, signal: AbortSignal) {
  // Finish the page's load phase without waiting for media/network idle.
  if (visit.videoUrl && !visit.check)
    await page.waitForLoadState('load', { timeout: 3000 }).catch(() => {});
  await settleVideoRequests(page, visit.startup, signal, '页面初始化');
  visit.phase = 'editing';
  await checkChallenge(page);
  signal.throwIfAborted();
}
// Saving a session and reusing it must agree on both www and the exact form URL.
async function matchesLogin(context: BrowserContext, login: {name: string; value: string}[]) {
  const jars = await Promise.all([context.cookies(ORIGIN), context.cookies(ADD)]);
  return jars.every(jar => login.every(({ name, value }) => {
    const entries = jar.filter(c => c.name === name);
    return !!value && entries.length === 1 && entries[0].value === value;
  }));
}
export function mergeBrowserDeviceCookies(
  source: string,
  cookies: Array<{ name: string; value: string }>,
) {
  const parts = new Map(
    cleanCookie(source)
      .split(';')
      .map((part) => {
        const index = part.trim().indexOf('=');
        return [part.trim().slice(0, index), part.trim().slice(index + 1)];
      }),
  );
  // A cookie query for www may omit API-scoped login fields. Never treat it as a full login replacement.
  for (const cookie of cookies)
    if (['buvid3', 'buvid4'].includes(cookie.name) && cookie.value)
      parts.set(cookie.name, cookie.value);
  return cleanCookie([...parts].map(([name, value]) => name + '=' + value).join('; '));
}
export function findBrowserExecutable(configured = ''): string | undefined {
  if (configured) return existsSync(configured) ? configured : undefined;
  const candidates =
    process.platform === 'win32'
      ? [
          join(
            process.env.PROGRAMFILES || 'C:/Program Files',
            'Google/Chrome/Application/chrome.exe',
          ),
          join(
            process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)',
            'Microsoft/Edge/Application/msedge.exe',
          ),
          join(process.env.LOCALAPPDATA || '', 'Google/Chrome/Application/chrome.exe'),
        ]
      : process.platform === 'darwin'
        ? [
            '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
            '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          ]
        : [
            '/usr/bin/google-chrome',
            '/usr/bin/google-chrome-stable',
            '/usr/bin/microsoft-edge',
            '/usr/bin/chromium',
            '/usr/bin/chromium-browser',
          ];
  return candidates.find((p) => existsSync(p));
}
// Only Bilibili changes its preference. An explicit executable must never silently fall back.
export function findBilibiliExecutable(configured = '') {
  if (configured || process.platform !== 'win32') return findBrowserExecutable(configured);
  for (const base of [process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)',
    process.env.PROGRAMFILES || 'C:/Program Files', process.env.LOCALAPPDATA]) {
    if (!base) continue;
    const edge = findBrowserExecutable(join(base, 'Microsoft/Edge/Application/msedge.exe'));
    if (edge) return edge;
  }
  return findBrowserExecutable();
}
// A new website window needs its own login. Don't route 0.6.x users with a
// working background session into an empty profile just because Edge is installed.
export function defaultBilibiliWindow(base: string, configured: string, hasLogin: boolean) {
  if (process.platform !== 'win32' ||
      !/[\\/]msedge\.exe$/i.test(findBilibiliExecutable(configured) ?? '')) return false;
  return existsSync(base + '-edge-bili') || existsSync(base + '-edge') ||
    (!hasLogin && !existsSync(base));
}
// Only compare a previous executable's name. Never launch a path taken from profile metadata.
function previousBrowser(base: string) {
  try {
    return basename(readFileSync(join(base, 'Last Browser'), 'utf16le').replace(/\0+$/, '')).toLowerCase();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}
export function legacyBilibiliExecutable(base: string) {
  if (process.platform !== 'win32' || !existsSync(base)) return;
  // v0.6.x preferred Chrome. Preserve the old choice only from trusted install locations.
  try {
    if (previousBrowser(base) === 'msedge.exe') return;
  } catch {
    // A locked profile must not prevent the whole World from loading.
    // bilibiliProfilePath still checks the owner before opening that directory.
    return;
  }
  return findBrowserExecutable();
}
export function bilibiliProfilePath(base: string, executable: string, official: boolean) {
  const name = basename(executable.replaceAll('\\', '/')).toLowerCase();
  const family = name.includes('edge') ? 'edge' : name.includes('chromium') ? 'chromium' : 'chrome';
  if (official) {
    const existing = base + '-' + family;
    if (family !== 'edge') return existing;
    // New installs start isolated. Never scan TEMP, the user's default Edge
    // profile, or a path supplied by a page. Retain an existing deployment.
    const isolated = existing + '-bili';
    return existsSync(existing) && !existsSync(isolated) ? existing : isolated;
  }
  if (process.platform === 'win32' && (name === 'msedge.exe' || name === 'chrome.exe')) {
    const previous = previousBrowser(base);
    if ((previous === 'msedge.exe' || previous === 'chrome.exe') && previous !== name)
      return base + '-legacy-' + family;
  }
  return base;
}
export function commentPageUrl(input: CommentTarget, dynamicUrl?: string, videoId?: string) {
  const t = normalizeTarget(input);
  if (t.type !== 1 && !dynamicUrl)
    throw new PlatformError('请先读取原动态，取得准确动态链接和评论目标；未提交。', 'rejected');
  // Only use a BV number resolved locally for this aid. Never navigate to a supplied video URL.
  const bv = videoId && /^BV[0-9A-Za-z]{10}$/.test(videoId) ? videoId : undefined;
  const url =
    t.type === 1
      ? new URL('/video/' + (bv ?? 'av' + t.oid) + '/', ORIGIN)
      : new URL('https://t.bilibili.com/' + dynamicId(dynamicUrl!));
  if (t.type === 1) url.searchParams.set('autoplay', '0');
  if (t.root !== '0') {
    url.searchParams.set('comment_root_id', t.root);
    if (t.parent !== t.root) url.searchParams.set('comment_secondary_id', t.parent);
    url.hash = 'reply' + t.parent;
  }
  return url.href;
}
// The official textarea can look identical for a real selection and typed @text.
// Only forward the original form when its sole mapped account matches the saved brief.
function matchesMention(form: URLSearchParams, mention: FocusMention) {
  if (form.getAll('at_name_to_mid').length !== 1 || form.getAll('message').length !== 1) return false;
  try {
    const raw = form.get('at_name_to_mid')!;
    // Reject duplicate keys too: JSON.parse alone would silently keep the last account.
    if (!/^\s*\{\s*"(?:[^"\\]|\\.)*"\s*:\s*(?:"[0-9]+"|[0-9]+)\s*\}\s*$/.test(raw)) return false;
    const map = parsePlatformJson(raw);
    return Object.keys(map).length === 1 && Object.hasOwn(map, mention.name) &&
      String(map[mention.name]) === mention.id;
  } catch {
    return false;
  }
}

function editorText(editor: Locator) {
  return editor.evaluate(el => {
    if (el instanceof HTMLTextAreaElement) return el.value;
    if (!el.querySelector('img')) return (el as HTMLElement).innerText;
    // Bilibili's picker inserts images. innerText alone would also treat an
    // existing emoji-only draft as empty. Read without changing the editor.
    const copy = el.cloneNode(true) as HTMLElement;
    copy.querySelectorAll('img').forEach(img => img.replaceWith(img.alt || '\uFFFC'));
    copy.querySelectorAll('br').forEach(br => br.replaceWith('\n'));
    return copy.textContent ?? '';
  });
}

async function enterComment(page: Page, box: Locator, editor: Locator, message: string, videoReply: boolean) {
  const trigger = box.locator('button.tool-btn.emoji:visible');
  const emoji = message.match(/\[[\p{L}\p{N}_-]{1,24}\]$/u)?.[0];
  if (!emoji || !await trigger.count()) {
    // Use the exact bound editor for plain video replies, as in 0.6.18.
    // Do not send text to whichever element gained keyboard focus.
    if (videoReply) await editor.fill(message);
    else await page.keyboard.insertText(message);
    return;
  }
  const prefix = message.slice(0, -emoji.length);
  if (prefix) await page.keyboard.insertText(prefix);
  await trigger.click({ timeout: 3000 });
  const picker = box.locator('#emoji-popover bili-emoji-picker');
  const choice = picker.getByAltText(emoji, { exact: true }).filter({ visible: true });
  await picker.locator('img[alt]').first().waitFor({ state: 'visible', timeout: 5000 });
  const count = await choice.count();
  if (count > 1 || (await editorText(editor)).replace(/\u00a0/g,' ') !== prefix)
    throw new PlatformError('官网表情面板未找到唯一匹配项或草稿已变化，未提交。', 'rejected');
  if (!count) {
    // A bracketed suffix can be ordinary text, e.g. a game item name.
    await trigger.click({ timeout: 3000 });
    await editor.press('End');
    await page.keyboard.insertText(emoji);
    return;
  }
  await choice.click({ timeout: 3000 });
  if (await editor.getByAltText(emoji, { exact: true }).count() !== 1)
    throw new PlatformError('输入框未保留所选的官网表情，未提交。', 'rejected');
}

async function enterMention(page: Page, box: Locator, editor: Locator, mention: FocusMention, text: string) {
  const prefix = '@' + mention.name;
  if ((await editorText(editor)).trim())
    throw new PlatformError('评论框已有草稿，未覆盖或提交。', 'rejected');
  await editor.click();
  await editor.pressSequentially(prefix, { delay: 65 });
  const named = box.getByText(mention.name, { exact: true })
    .or(page.locator('[role="listbox"], bili-comment-at-panel, .bili-at-popup')
      .getByText(mention.name, { exact: true })).filter({ visible: true });
  await named.first().waitFor({ state: 'visible', timeout: 5000 });
  if (await named.count() !== 1)
    throw new PlatformError('官网@候选不唯一，未提交。', 'rejected');
  const compatible = await named.evaluate((el, id) => {
    for (let node: Element | null = el; node; node = node.parentElement) {
      if (node.id === 'pub' || node.matches('[type="submit"]')) return false;
      const uid = node.getAttribute('data-mid') ?? node.getAttribute('data-uid');
      if (uid && uid !== id) return false;
      if (node instanceof HTMLAnchorElement) {
        const url = new URL(node.href);
        if (url.hostname !== 'space.bilibili.com' || url.pathname.split('/')[1] !== id) return false;
      }
    }
    return true;
  }, mention.id);
  if (!compatible) throw new PlatformError('官网@候选与绑定账号不符，未提交。', 'rejected');
  await named.click({ timeout: 3000 });
  const selected = (await editorText(editor)).replace(/\u00a0/g, ' ');
  if (selected !== prefix && selected !== prefix + ' ')
    throw new PlatformError('官网未保留预期@名称，未提交。', 'rejected');
  await editor.press('End');
  await page.keyboard.insertText((selected === prefix ? ' ' : '') + text);
  return prefix + ' ' + text;
}

export function matchesCommentRequest(form: URLSearchParams, t: CommentTarget, message: string) {
  // Never approve a form by checking just the first of two possible values.
  const syncKeys = ['is_sync', 'sync', 'sync_to_dynamic', 'sync_dynamic'];
  const fields = ['oid', 'type', 'root', 'parent', 'message', 'at_name_to_mid', ...syncKeys];
  if (fields.some(key => form.getAll(key).length > 1)) return false;
  return (
    !syncKeys.some((k) => {
      const v = form.get(k);
      return v !== null && !['', '0', 'false'].includes(v);
    }) &&
    form.get('oid') === t.oid &&
    form.get('type') === String(t.type) &&
    (form.get('root') || '0') === t.root &&
    (form.get('parent') || '0') === t.parent &&
    form.get('message') === message
  );
}

async function checkChallenge(page: Page) {
  if (await page.locator('.geetest_panel:visible, .geetest_box:visible, iframe[src*="captcha"]:visible').count())
    throw new PlatformError('B站官网要求人工验证，尚未提交。请在专用网页登录窗口处理后再检查。', 'auth');
}

export async function prepareCommentArea(page: Page, timeout = 25000) {
  // Either the component or its placeholder can mount after DOMContentLoaded.
  // A replacing shell or reflow may put the observer below the viewport again.
  const deadline = Date.now() + timeout;
  const shells = page.locator('bili-comments, #commentapp, .bili-comment-container, .comment-wrap');
  let sawShell = false, revisit = false;
  const revisitAt = Date.now() + Math.min(6000, timeout / 2);
  do {
    await checkChallenge(page);
    // The page can attach a scroll listener after our first scroll. Revisit
    // once, without reloading the page, touching an editor or resubmitting.
    const reposition = sawShell && !revisit && Date.now() >= revisitAt;
    const found = await shells.evaluateAll((nodes, reposition) => {
      const component = nodes.find(n => n.localName === 'bili-comments');
      const target = component ?? nodes.find(n => n.id === 'commentapp' && n.getClientRects().length)
        ?? nodes.find(n => n.getClientRects().length) ?? nodes[0];
      if (!target) return 'missing';
      const rect = target.getBoundingClientRect();
      // A tall thread can place its lazy-loading header far above a centered viewport.
      const tall = rect.height > innerHeight;
      if (reposition && !component)
        window.scrollBy({ top: -Math.round(innerHeight * 0.65), behavior: 'instant' });
      else if (component || Math.abs(tall ? rect.top : rect.top + rect.height / 2 - innerHeight / 2) > 45)
        target.scrollIntoView({ block: tall ? 'start' : 'center', behavior: 'instant' });
      return component ? 'ready' : 'placeholder';
    }, reposition);
    if (reposition) revisit = true;
    if (found === 'ready') return;
    if (found === 'placeholder') sawShell = true;
    await page.waitForTimeout(Math.max(0, Math.min(300, deadline - Date.now())));
  } while (Date.now() < deadline);
  throw new PlatformError(sawShell
    ? '评论区占位已出现，但评论组件未加载完成，尚未提交。'
    : '作品页未出现评论区入口，尚未提交。请检查原页是否可看、评论是否开放。', 'rejected');
}

// Only on the dedicated reply tab. A short video can advance to the next
// episode before the lazy comment area mounts, retaining the old reply hash.
function pauseCommentPlayback() {
  document.addEventListener('play', event => {
    if (event.target instanceof HTMLVideoElement) event.target.pause();
  }, true);
  document.querySelectorAll('video').forEach(video => video.pause());
}

async function pauseAndCheckVideo(page: Page, target: CommentTarget, visit: CommentVisit) {
  const params = await page.locator('bili-comments').first().evaluate(el => {
    document.querySelectorAll('video').forEach(video => video.pause());
    return el.getAttribute('data-params');
  });
  // Some versions omit data-params. The outgoing form is always checked independently.
  if (params && /^\d+,\d+$/.test(params) && params !== '1,' + target.oid)
    throw new PlatformError('视频评论区与目标作品不符，未提交。', 'rejected');
  // An av link can resolve to a BV link. Trust that alias only after the
  // official comment component has confirmed the exact numeric video ID.
  const actual = new URL(page.url());
  if (visit.videoUrl && actual.origin === ORIGIN && params === '1,' + target.oid &&
      new URL(visit.videoUrl).pathname === '/video/av' + target.oid + '/' &&
      /^\/video\/BV[0-9A-Za-z]{10}\/?$/.test(actual.pathname))
    visit.videoUrl = actual.href;
}

const commentRows = (page: Page) => page.locator('bili-comment-renderer, bili-comment-reply-renderer');
function rowIndex(page: Page, id: string) {
  return commentRows(page).evaluateAll((elements, id) => elements.findIndex(el => {
    const data = (el as HTMLElement & { data?: { rpid_str?: string; rpid?: string } }).data;
    return String(data?.rpid_str ?? data?.rpid ?? '') === id;
  }), id);
}
async function waitForRow(page: Page, id: string, ms: number) {
  const deadline = Date.now() + ms;
  do {
    if (await rowIndex(page, id) >= 0) return true;
    await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  return false;
}
// Verify the dedicated Edge session before navigating and again after the preview.
// These are two fixed GETs. Only the official page can submit the reply.
async function checkEdgeRoot(context: BrowserContext, target: CommentTarget, accountId: string) {
  const read = async (path: string, params?: Record<string, string | number>) => {
    const response = await context.request.get('https://api.bilibili.com' + path, {
      params, headers: { Referer: ORIGIN + '/' }, maxRedirects: 0, timeout: 10000,
    }).catch(() => undefined);
    let result;
    try {
      if (response?.ok()) result = parsePlatformJson(await response.text());
    } catch { /* No valid reply envelope. */ }
    finally { await response?.dispose(); }
    if (!result || result.code !== 0 || !result.data)
      throw new PlatformError('官网未能核实账号或原楼，尚未提交。', result?.code === -101 ? 'auth' : 'rejected');
    return result.data;
  };
  const account = await read('/x/web-interface/nav');
  if (!account.isLogin || String(account.mid) !== accountId)
    throw new PlatformError('Edge 当前账号与小鲸鱼绑定的账号不符，未提交。', 'auth');
  const { root, replies, page: pagination } = await read('/x/v2/reply/reply', {
    oid: target.oid, type: 1, root: target.root, pn: 1, ps: 20,
  });
  if (String(root?.rpid_str ?? root?.rpid) !== target.root || String(root?.oid_str ?? root?.oid) !== target.oid ||
      root.state !== 0 || !root.mid || typeof root.content?.message !== 'string' ||
      !Number.isSafeInteger(pagination?.count) || pagination.count < 0 ||
      (Array.isArray(replies) ? replies.length > pagination.count : !(replies === null && pagination.count === 0)))
    throw new PlatformError('原评论已变化或不可见，未提交。', 'rejected');
  if (replies?.some((r: { mid: unknown; parent: unknown }) =>
    String(r.mid) === accountId && String(r.parent) === target.parent))
    throw new PlatformError('官网已显示本账号在原楼的回复，不重复提交。', 'rejected');
  return { account, author: String(root.mid), message: root.content.message, count: pagination.count };
}

async function editorFor(page: Page, t: CommentTarget): Promise<Locator> {
  // The first row and the hidden editor can mount before the selected thread.
  const deadline = Date.now() + (t.parent === '0' ? 15000 : 20000);
  const waitForIndex = async (read: () => Promise<number>, error: string) => {
    do {
      const index = await read();
      if (index >= 0) return index;
      await page.waitForTimeout(200);
    } while (Date.now() < deadline);
    throw new PlatformError(error, 'rejected');
  };
  if (t.parent !== '0') {
    const rows = commentRows(page);
    const index = await waitForIndex(() => rowIndex(page, t.parent), '网页尚未展示目标评论，未提交。');
    const row = rows.nth(index);
    if (t.type === 1 && t.root === t.parent)
      await row.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    await row.locator('bili-comment-action-buttons-renderer #reply button').click();
  }
  // The page keeps an unused, hidden reply box even when no thread is being answered.
  const boxes =
    t.parent === '0'
      ? page.locator('bili-comments-header-renderer').locator(EDITORS)
      : page.locator(EDITORS);
  const index = await waitForIndex(() => boxes.evaluateAll((elements, target) =>
    elements.findIndex((el) => {
      const reply = (
        el as HTMLElement & {
          reply?: { rpid_str?: string; rpid?: string; root_str?: string; root?: string };
        }
      ).reply;
      const parent = String(reply?.rpid_str ?? reply?.rpid ?? '0');
      const root = String(reply?.root_str ?? reply?.root ?? '0');
      return parent === target.parent &&
        (parent === '0' || root === target.root || (root === '0' && parent === target.root));
    }),
    t), '网页回复框与目标楼层不符，未提交。');
  const box = boxes.nth(index);
  if (t.parent !== '0') {
    // The site scrolls to the thread again when it mounts the reply editor.
    // A field under the sticky video header still counts as visible.
    await box.locator(INPUT).first().evaluate(el => {
      const rect = el.getBoundingClientRect();
      if (rect.top < 100 || rect.bottom > innerHeight - 100)
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
    });
  }
  return box;
}

/** Click only the official page button. Never synthesize its risk tokens or replay a POST. */
export async function submitCommentPage(
  page: Page,
  input: CommentTarget,
  text: string,
  signal?: AbortSignal,
  timeout = 15000,
  sessionCurrent: () => boolean | Promise<boolean> = () => true,
  mention?: FocusMention,
  beforePublish?: () => Promise<void>,
  preview = false,
  accountId?: string,
): Promise<SendReceipt> {
  const t = normalizeTarget(input);
  const message = text.trim();
  if (!message || message.length > 1000) throw new PlatformError('评论应为 1–1000 字');
  const currentUrl = new URL(page.url());
  if (
    t.type === 1
      ? currentUrl.origin !== ORIGIN
      : !['https://t.bilibili.com', ORIGIN].includes(currentUrl.origin)
  )
    throw new PlatformError('当前不是B站官方作品页，未提交。', 'rejected');
  if (t.type !== 1) {
    dynamicId(page.url());
    const params = await page.locator('bili-comments').first().getAttribute('data-params');
    if (params !== t.type + ',' + t.oid)
      throw new PlatformError('动态评论区与目标编号不符，未提交。', 'rejected');
  }
  let stage = '定位评论输入框';
  let clicked = false,
    claimed = false,
    finished = false;
  let resolveAttempt!: (value: Request | PlatformError) => void;
  const attempt = new Promise<Request | PlatformError>((resolve) => {
    resolveAttempt = resolve;
  });
  let expectedMessage = message;
  let responseTimer: ReturnType<typeof setTimeout> | undefined;
  const guard = async (route: Route, request: Request) => {
    // An embedded frame cannot submit a comment or consume the main page's turn.
    try {
      if (request.frame() !== page.mainFrame() || request.redirectedFrom()) {
        await route.abort().catch(() => {});
        return;
      }
    } catch {
      await route.abort().catch(() => {});
      return;
    }
    // Reserve before the asynchronous account check. Two near-simultaneous requests
    // must never both pass, even if the first one is refused or the page times out.
    if (!clicked || claimed || finished) {
      await route.abort().catch(() => {});
      return;
    }
    claimed = true;
    const form = new URLSearchParams(request.postData() || '');
    const verified = !mention || matchesMention(form, mention);
    const valid = request.url().split('?')[0] === ADD && request.method() === 'POST' && verified &&
      matchesCommentRequest(form, t, expectedMessage);
    const permitted = valid && !signal?.aborted &&
      await Promise.resolve().then(sessionCurrent).catch(() => false);
    if (!permitted || finished || signal?.aborted) {
      resolveAttempt(new PlatformError(valid
        ? '发评前账号或权限未能核实，已停止，尚未提交。'
        : !verified ? '官网未提供唯一且匹配的@账号编号，已拦下，未改发普通文字。'
        : '网页请求与预期正文或楼层不符，已拦下，尚未提交。', 'rejected'));
      await route.abort().catch(() => {});
      return;
    }
    resolveAttempt(request);
    await route.fallback();
  };
  await page.route(ADD + '**', guard);
  await page.unroute(ADD + '**', blockEarlyComment);
  try {
    signal?.throwIfAborted();
    const box = await editorFor(page, t);
    const sync = box.locator('bili-checkbox[value="sync"]');
    if (await sync.count()) {
      const checked = () =>
        sync.evaluate(
          (el) =>
            Boolean((el as HTMLElement & { checked?: boolean }).checked) ||
            el.getAttribute('checked') === 'true',
        );
      if (await checked()) await sync.click();
      if (await checked())
        throw new PlatformError('未能关闭同时转发到动态，本次未提交。', 'rejected');
    }
    const editor = box.locator(INPUT).first();
    stage = '填写评论输入框';
    if (mention) {
      stage = '选择官网@候选';
      expectedMessage = await enterMention(page, box, editor, mention, message);
    } else {
      // Let the official editor initialize its active reply before writing text.
      await editor.click({ timeout });
      if ((await editorText(editor)).trim())
        throw new PlatformError('评论框已有草稿，未覆盖或提交。', 'rejected');
      await enterComment(page, box, editor, message, t.type === 1 && t.root !== '0');
      if ((await editorText(editor)).replace(/\u00a0/g, ' ').trim() !== message.replace(/\u00a0/g, ' '))
        throw new PlatformError('官网输入框内容与准备的评论不一致，未提交。', 'rejected');
    }
    if (preview || beforePublish) {
      const before = await editorText(editor);
      if (preview) {
        await editor.scrollIntoViewIfNeeded({ timeout });
        await page.waitForTimeout(6000);
        signal?.throwIfAborted();
      }
      stage = '核对官网编辑状态';
      await beforePublish?.();
      if (!await editor.isVisible() || before !== await editorText(editor))
        throw new PlatformError('等待期间输入框发生变化，未提交。', 'rejected');
    }
    // The official component prepends its visible reply placeholder for a nested reply.
    const binding = await box.evaluate((el) => {
      const box = el as HTMLElement & { reply?: { root_str?: string; root?: string | number; rpid_str?: string; rpid?: string | number }; placeholder?: string };
      const root = String(box.reply?.root_str ?? box.reply?.root ?? '0');
      const parent = String(box.reply?.rpid_str ?? box.reply?.rpid ?? '0');
      return { parent, root: root === '0' ? parent : root, prefix: root !== '0' ? String(box.placeholder || '') : '' };
    });
    if (binding.parent !== t.parent || binding.root !== t.root)
      throw new PlatformError('官网回复框已切换楼层，未点击发布。', 'rejected');
    expectedMessage = binding.prefix + expectedMessage;
    signal?.throwIfAborted();
    if (!(await sessionCurrent()))
      throw new PlatformError('发评前登录或发布开关已变化，尚未提交。', 'rejected');
    await checkChallenge(page);
    signal?.throwIfAborted();
    // The guard captures even a request that finishes before click() returns.
    // Button readiness and the one accepted request each get their own budget.
    clicked = true;
    try {
      await box.locator('#pub button').click({ timeout });
    } catch (error) {
      // The browser can finish dispatching a click before its UI settles.
      // Once the guard has a request, keep its outcome even if click() timed out.
      if (!claimed) throw error;
    }
    const { body, ok } = await Promise.race([
      attempt.then(async request => {
        if (request instanceof PlatformError) throw request;
        const response = await request.response();
        if (!response) throw Error('No valid server receipt');
        return { body: await response.text(), ok: response.ok() };
      }),
      new Promise<never>((_, reject) => {
        responseTimer = setTimeout(() => reject(Error('Comment response timed out')), timeout);
      }),
    ]);
    const data = parsePlatformJson(body);
    if (!Number.isInteger(data?.code)) throw Error('Missing reply result code');
    if (data.code !== 0)
      throw new PlatformError(
        'B站网页返回 ' +
          data.code +
          '：' +
          String(data.message || '未获准')
            .replace(/<[^>]*>/g, '')
            .slice(0, 160),
        [-101, -111].includes(data.code) || /请完成验证|人机验证|安全验证/.test(data.message ?? '') ? 'auth' : 'rejected',
        typeof data.code === 'number' ? data.code : undefined,
      );
    if (!ok) throw Error('No valid server receipt');
    return bilibiliCommentReceipt(data, 'browser', accountId
      ? { target: t, accountId, message: expectedMessage } : undefined);
  } catch (e) {
    if (e instanceof PlatformError) throw e;
    throw new PlatformError(
      clicked
        ? '网页已触发发布，但未取得可确认的回执；请核实评论，禁止自动重发。'
        : stage + '未完成（页面未就绪或等待超时），尚未提交；这不是平台审核回执。',
      clicked ? 'network' : 'rejected',
    );
  } finally {
    // This page is single-use. Keep denying further POSTs until its owner closes it.
    finished = true;
    clearTimeout(responseTimer);
  }
}

export class BilibiliBrowserSender {
  private meter = new BrowserMeter();
  private step = '';
  activity(sample = false) {
    return this.meter.snapshot(this.context, this.step, [], '短时复用', sample);
  }
  private context?: BrowserContext;
  private parkedPage?: Page;
  private refreshUntil = 0;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private reuseKey?: string;
  private visible = false;
  private closing?: Promise<void>;
  private busy = false;
  private lastCacheClear = 0;
  private clearCachePending = false;
  private controller = new AbortController();
  private loginOpen = false;
  private ordinaryLogin?: { child: ChildProcess; executable: string; accountId?: string };
  private loginAccountId?: string;
  private loginVersion = 0;
  private lastResult?: { ready: boolean; detail: string; checkedAt: string };
  private checkedProfile?: string;
  constructor(
    private profileDir: string,
    private cookie: () => string,
    private saveCookie: (cookie: string) => void,
    private executable: () => string,
    private canPublish: () => boolean = () => true,
    private background: () => boolean = () => true,
    private cacheMB: () => number = () => 128,
    private officialWindow: () => boolean = () => false,
    private videoId: (aid: string) => string | undefined = () => undefined,
  ) {}
  private profile(executablePath: string) {
    return bilibiliProfilePath(this.profileDir, executablePath, this.officialWindow());
  }
  reset() {
    if (this.controller.signal.aborted) this.controller = new AbortController();
  }
  private cancelIdle() {
    clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
  }
  // Wait for the old browser to drop the profile lock, even when its idle
  // timer fired just before a new operation arrived.
  private async release() {
    this.cancelIdle();
    this.parkedPage = undefined;
    this.reuseKey = undefined;
    const context = this.context;
    this.context = undefined;
    this.loginOpen = false;
    this.ordinaryLogin = undefined;
    this.loginAccountId = undefined;
    if (context) this.closing = context.close().catch(() => {});
    await this.closing;
  }
  async invalidate() {
    this.loginVersion++;
    this.lastResult = undefined;
    this.feed = undefined;
    this.reuseKey = undefined;
    if (!this.busy || this.loginOpen) await this.release();
  }
  private begin(label: string) {
    this.busy = true;
    this.cancelIdle();
    this.meter.start(label, 0, false);
  }
  // After a receipt the site owns its refresh. Release the task immediately;
  // keep the guarded page until idle expiry or the next task, never reuse its editor.
  private async finishWork(ok: boolean, signal: AbortSignal, page?: Page, hasReceipt = false) {
    const context = this.context;
    let parked = false;
    try {
      if (!ok || !context || !page || signal.aborted || !this.reuseKey ||
          this.clearCachePending || page.isClosed() || context.pages().length !== 1) return;
      const visible = this.visible;
      let idle = page;
      if (!hasReceipt) {
        idle = await context.newPage();
        await page.close();
        if (visible) await idle.setContent(
          '<meta charset="utf-8"><title>小鲸鱼爱冲浪 · 检查结束</title>' +
          '<main style="font:18px system-ui;text-align:center;margin:25vh auto;color:#527388">' +
          '本次仅检查页面，未发评论。可以直接关闭窗口，空闲 30 秒后也会自动关闭。</main>',
          { timeout: 2000 });
      }
      if (signal.aborted || !this.reuseKey || this.context !== context ||
          idle.isClosed() || context.pages().length !== 1) return;
      this.parkedPage = idle;
      // A local echo can precede the site's actual thread refresh. Protect the
      // first few seconds from an immediately queued job, never delay the receipt.
      this.refreshUntil = visible && hasReceipt ? Date.now() + 3000 : 0;
      this.idleTimer = setTimeout(() => {
        if (!this.busy && this.context === context) void this.release();
      }, visible || hasReceipt ? 30000 : 90000);
      this.idleTimer.unref?.();
      parked = true;
    } catch {
      // An optional warm session must never change a confirmed submission.
    } finally {
      if (!parked) await this.release();
      this.busy = false;
      this.meter.finish(ok, this.step);
    }
  }
  status() {
    const executable = findBilibiliExecutable(this.executable());
    return {
      available: Boolean(executable),
      background: this.background(),
      officialWindow: this.officialWindow(),
      running: this.busy || Boolean(this.context) || this.loginOpen,
      ordinaryEdgeAvailable: this.canOpenOrdinaryEdge(executable),
      ordinaryLogin: Boolean(this.ordinaryLogin),
      busy: this.busy,
      loginOpen: this.loginOpen,
      ...(this.checkedProfile === executable + ':' + this.officialWindow() ? this.lastResult : undefined),
    };
  }
  private canOpenOrdinaryEdge(executable?: string) {
    return process.platform === 'win32' && this.officialWindow() && !!executable &&
      basename(executable).toLowerCase() === 'msedge.exe';
  }
  // Use Edge's own window settings. Keep the control channel local to this
  // process and bind both login and video replies to the deployment profile.
  private edgeStartup(profile: string) {
    // Apply the same isolation policy to login, replies and background reads.
    return profile === this.profileDir + '-edge-bili' ? ['--no-first-run', '--disable-sync'] : [];
  }
  private launchEdge(profile: string, executablePath: string) {
    return chromium.launchPersistentContext(profile, {
      executablePath, headless: false, viewport: null, chromiumSandbox: true,
      timeout: 25000, ignoreDefaultArgs: true,
      args: ['--user-data-dir=' + resolve(profile), ...this.edgeStartup(profile), '--new-window', '--remote-debugging-pipe', 'about:blank'],
    });
  }
  async openOrdinaryEdge() {
    const executable = findBilibiliExecutable(this.executable());
    if (!executable || !this.canOpenOrdinaryEdge(executable))
      throw new PlatformError('请在 Windows 选择 Edge 并开启 B站官网窗口模式。', 'rejected');
    if (this.busy || this.loginOpen)
      throw new PlatformError('B站窗口正在使用，请先完成当前操作。', 'rejected');
    const version = this.loginVersion;
    this.busy = true;
    try {
      await this.release();
      this.controller.signal.throwIfAborted();
      if (version !== this.loginVersion) throw new PlatformError('登录操作已取消。', 'auth');
      const accountId = /(?:^|;\s*)DedeUserID=(\d+)(?:;|$)/.exec(this.cookie())?.[1];
      // Never take a profile, switches or a destination from the web panel.
      const profile = this.profile(executable);
      const child = childProcess.spawn(executable, [
        '--user-data-dir=' + resolve(profile), ...this.edgeStartup(profile), '--new-window', ORIGIN + '/',
      ], { shell: false, stdio: 'ignore', windowsHide: false });
      await new Promise<void>((ok, fail) => {
        child.once('spawn', ok);
        child.once('error', () => fail(new PlatformError('普通 Edge 未能启动，原登录未改动。', 'rejected')));
      });
      child.unref();
      this.controller.signal.throwIfAborted();
      if (version !== this.loginVersion) throw new PlatformError('登录操作已取消，请手动关闭独立窗口。', 'auth');
      this.ordinaryLogin = {child, executable, accountId};
      this.loginOpen = true;
      return { detail: '只登录 B 站，不要导入浏览器数据或开启同步。核对账号后关闭该独立窗口，再点「完成B站网页登录」。' };
    } finally { this.busy = false; }
  }
  async openLogin() {
    if (this.busy) throw new PlatformError('B站正在处理操作，请完成后再登录。', 'rejected');
    if (this.loginOpen) {
      if (this.ordinaryLogin) return { detail: '请先关闭普通 Edge 独立窗口，再点「完成B站网页登录」。' };
      const page = this.context?.pages().at(-1);
      if (page) await page.bringToFront();
      return { detail: 'B站官网登录窗口已打开，请在该窗口完成登录。' };
    }
    const executablePath = findBilibiliExecutable(this.executable());
    if (!executablePath) throw new PlatformError('未找到Chrome或Edge，请在配置中填写浏览器程序。');
    const version = this.loginVersion;
    this.busy = true;
    try {
      await this.release();
      this.controller.signal.throwIfAborted();
      const profile = this.profile(executablePath);
      const context = this.canOpenOrdinaryEdge(executablePath)
        ? await this.launchEdge(profile, executablePath)
        : await chromium.launchPersistentContext(profile, {
            executablePath,
            chromiumSandbox: process.platform === 'win32',
            headless: false,
            viewport: null,
            timeout: 20000,
            args: browserCacheArgs(this.cacheMB()),
          });
      this.context = context;
      if (this.controller.signal.aborted || version !== this.loginVersion) {
        await this.release();
        throw new PlatformError('登录操作已取消，未保存账号。', 'auth');
      }
      this.loginOpen = true;
      context.once('close', () => {
        if (this.context === context) {
          this.context = undefined;
          this.loginOpen = false;
        }
      });
      try {
        const p = context.pages()[0] ?? (await context.newPage());
        await p.goto(ORIGIN, { waitUntil: 'domcontentloaded', timeout: 25000 });
      } catch {
        await context.close().catch(() => {});
        this.context = undefined;
        this.loginOpen = false;
        throw new PlatformError('B站官网登录窗口未就绪；可稍后重试。', 'network');
      }
      return {
        detail:
          '请只在独立窗口登录 B 站，不要导入浏览器数据或开启同步。核对头像后点「完成B站网页登录」，下次自动沿用。仅支持 bilibili.com 账号。',
      };
    } finally {
      this.busy = false;
    }
  }
  async finishLogin(expectedAccountId?: string) {
    if (this.busy) throw new PlatformError('B站官网窗口仍在加载，请稍后再核对。', 'rejected');
    const ordinary = this.ordinaryLogin;
    if (ordinary) {
      if (ordinary.child.exitCode === null && !ordinary.child.signalCode)
        throw new PlatformError('请先关闭刚打开的普通 Edge 独立窗口，等它退出后再点完成。', 'rejected');
      if (!this.officialWindow() || ordinary.executable !== findBilibiliExecutable(this.executable()) ||
          (expectedAccountId && ordinary.accountId && expectedAccountId !== ordinary.accountId))
        throw new PlatformError('B站账号或浏览器已变化，本次未保存。', 'auth');
      expectedAccountId = ordinary.accountId ?? expectedAccountId;
      this.ordinaryLogin = undefined;
      this.loginOpen = false;
      await this.openLogin();
    }
    const context = this.context;
    if (!context || !this.loginOpen) throw new PlatformError('请先打开B站官网登录窗口。', 'auth');
    // A failed check keeps the window open. A subsequent click must still
    // verify the original account even if the panel lost its cached status.
    if (expectedAccountId && this.loginAccountId && expectedAccountId !== this.loginAccountId)
      throw new PlatformError('核对的账号已变化，请重新打开登录窗口。', 'auth');
    this.loginAccountId ??= expectedAccountId;
    expectedAccountId = this.loginAccountId;
    const before = this.cookie();
    const response = await context.request.get('https://api.bilibili.com/x/web-interface/nav', {
      headers: { Referer: ORIGIN },
      timeout: 15000,
      maxRedirects: 0,
    });
    if (!response.ok())
      throw new PlatformError('网页登录尚未核实，请在官网完成验证后再点完成。', 'auth');
    const d = parsePlatformJson(await response.text()).data;
    if (!d?.isLogin) throw new PlatformError('官网尚未确认登录，窗口已保留，请完成登录。', 'auth');
    const account = { id: numericId(d.mid), name: String(d.uname ?? '').slice(0, 80) };
    if (expectedAccountId && expectedAccountId !== account.id)
      throw new PlatformError('官网账号与本次要求核对的账号不同，未保存。请在保留的窗口切换账号。', 'auth');
    const cookies = await context.cookies([ORIGIN, 'https://api.bilibili.com']);
    const allowed = new Map(
      cookies
        .filter((c) => ['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3', 'buvid4'].includes(c.name))
        .map((c) => [c.name, c.value]),
    );
    if (allowed.get('DedeUserID') !== account.id)
      throw new PlatformError('官网账号与登录资料不一致，未保存，请核对登录。', 'auth');
    const login = ['DedeUserID', 'SESSDATA', 'bili_jct'].map(name => ({ name, value: allowed.get(name) ?? '' }));
    if (!await matchesLogin(context, login))
      throw new PlatformError('官网和评论接口尚未同时登录同一账号。窗口已保留，原登录资料未更改。', 'auth');
    const cookie = cleanCookie([...allowed].map(([k, v]) => k + '=' + v).join(';'));
    if (this.controller.signal.aborted || this.context !== context || !this.loginOpen || this.cookie() !== before)
      throw new PlatformError('核对期间登录已变化，本次未保存。', 'auth');
    this.saveCookie(cookie);
    await this.invalidate();
    return { account, detail: '已核对并保存B站网页登录；不代表支持Bstation账号。' };
  }
  async closeLogin() {
    if (this.busy && !this.loginOpen) throw new PlatformError('B站正在处理操作，请稍后再关闭。', 'rejected');
    if (this.ordinaryLogin) {
      await this.release();
      return { detail: '已取消核对，没有修改保存的登录。普通 Edge 窗口请手动关闭。' };
    }
    await this.release();
    return { detail: 'B站登录窗口已关闭；原已保存登录资料保留。' };
  }
  private async open(signal: AbortSignal, requiredAccountId?: string,
    comment?: CommentVisit, readOnly = false) {
    const executablePath = findBilibiliExecutable(this.executable());
    if (!executablePath)
      throw new PlatformError(
        '未找到Chrome或Edge；请在设置中填写浏览器程序路径。尚未提交。',
        'rejected',
      );
    const version = this.loginVersion;
    const source = this.cookie();
    const allowed = cleanCookie(source)
      .split(';')
      .map((s) => {
        const index = s.trim().indexOf('=');
        const part = s.trim();
        return { name: part.slice(0, index), value: part.slice(index + 1) };
      });
    const expectedId = allowed.find((c) => c.name === 'DedeUserID')?.value;
    if (!expectedId) throw new PlatformError('登录缺少账号编号，请重新扫码。尚未提交。', 'auth');
    if (requiredAccountId && requiredAccountId !== expectedId)
      throw new PlatformError('发评期间登录账号发生变化，尚未提交。', 'auth');
    signal.throwIfAborted();
    const remaining = this.refreshUntil - Date.now();
    if (remaining > 0 && this.parkedPage && !this.parkedPage.isClosed()) {
      await this.parkedPage.waitForTimeout(Math.min(remaining, 3000)).catch(() => {});
      signal.throwIfAborted();
      if (version !== this.loginVersion || source !== this.cookie())
        throw new PlatformError('官网刷新期间登录已变化，未启动新任务。', 'auth');
    }
    const commentWindow = comment?.window === true;
    const videoUrl = comment?.videoUrl;
    const profile = this.profile(executablePath);
    const headless = !commentWindow && this.background();
    const cache = this.cacheMB();
    // Context-level network policy is immutable. Never mix a GET-only
    // reader, a normal player, a lightweight page or a dynamic publisher.
    const key = comment || readOnly ? JSON.stringify([
      expectedId, profile, executablePath, headless, commentWindow, cache,
      readOnly ? 'read' : videoUrl ? 'player' : 'light',
    ]) : undefined;
    const parked = this.context?.pages();
    const reusable = !comment?.directRoot && key && key === this.reuseKey && parked?.length === 1 &&
      parked[0] === this.parkedPage && !parked[0].isClosed();
    this.parkedPage = undefined;
    if (!reusable) await this.release();
    signal.throwIfAborted();
    if (this.loginVersion !== version || this.cookie() !== source)
      throw new PlatformError('登录已变化，未启动任务。', 'auth');
    // Never boot the persistent website login with a background reader's
    // settings. An empty userDataDir belongs to Playwright and is removed on close.
    const isolatedRead = readOnly && this.officialWindow();
    const context = this.context ??
      (videoUrl && commentWindow && this.canOpenOrdinaryEdge(executablePath)
        ? await this.launchEdge(profile, executablePath)
        : await chromium.launchPersistentContext(isolatedRead ? '' : profile, {
            executablePath,
            ...(isolatedRead ? { serviceWorkers: 'block' as const } : {}),
            chromiumSandbox: process.platform === 'win32',
            headless,
            viewport: commentWindow ? null : { width: 1280, height: 900 },
            timeout: 20000,
            args: [
              ...this.edgeStartup(profile),
              ...browserCacheArgs(cache),
              '--mute-audio',
              '--disable-notifications',
              ...(!commentWindow && !this.background() ? ['--start-minimized'] : []),
            ],
          }));
    this.context = context;
    this.visible = !headless;
    this.reuseKey = key;
    signal.throwIfAborted();
    if (reusable) this.meter.markReused();
    else context.once('close', () => {
      if (this.context === context) {
        this.context = undefined;
        this.parkedPage = undefined;
        this.reuseKey = undefined;
        this.cancelIdle();
      }
    });
    if (!isolatedRead && (this.clearCachePending || (!this.officialWindow() && Date.now() - this.lastCacheClear > 86400000))) {
      try {
        await clearNetworkCache(context);
        this.lastCacheClear = Date.now();
        this.clearCachePending = false;
      } catch {}
    }
    // Let the visible video page load its own player. Keep background reads lightweight.
    if (!videoUrl && !reusable) await context.route('**/*', (route) => {
      const request = route.request();
      // Home recommendations are read from this very first navigation.
      if (readOnly && request.method() !== 'GET') return route.abort();
      const host = new URL(request.url()).hostname;
      return request.resourceType() === 'media' || /(^|\.)bilivideo\.(com|cn)$/.test(host)
        ? route.abort()
        : route.fallback();
    });
    // Preserve the official login's expiry and attributes only if both hosts
    // already use the approved session. Only a disposable reader can receive
    // the saved Bilibili device values. Never merge its changes into the writer.
    const login = allowed.filter(c => !c.name.startsWith('buvid'));
    const loginMatches = () => matchesLogin(context, login);
    const matches = await loginMatches();
    if (!matches) {
      if ((this.officialWindow() && !isolatedRead) || reusable)
        throw new PlatformError('B站专用窗口尚未登录或与保存的会话不一致。请在官网窗口确认账号，未提交。', 'auth');
      await context.addCookies((isolatedRead ? allowed : login).map(c => ({
        ...c,
        domain: '.bilibili.com',
        path: '/',
        secure: true,
        httpOnly: c.name === 'SESSDATA',
        sameSite: 'Lax' as const,
      })));
      if (isolatedRead && !await loginMatches())
        throw new PlatformError('只读窗口未能核对 B站登录，已停止读取。', 'auth');
    }
    const page = reusable ? await context.newPage() : context.pages()[0] ?? (await context.newPage());
    if (reusable) await parked[0].close();
    page.setDefaultTimeout(15000);
    let session = source;
    const isCurrent = () => !signal.aborted && this.context === context &&
      this.loginVersion === version && this.cookie() === session;
    if (comment) {
      // A diagnostic is read-only from the first navigation, including inline
      // scripts. Keep this page-scoped so it cannot block a later publish page.
      if (comment.check) await page.route('**/*', r =>
        ['GET','HEAD','OPTIONS'].includes(r.request().method()) ? r.fallback() : r.abort());
      // No comment may leave the page until the one-shot form guard is installed.
      await page.route(ADD + '**', blockEarlyComment);
      await page.route('https://api.bilibili.com/x/dynamic/feed/create/**', r => r.abort());
      await page.route('https://api.bilibili.com/x/internal/gaia-gateway/**', route => {
        const request = route.request();
        if (['GET', 'HEAD', 'OPTIONS'].includes(request.method())) return route.fallback();
        if (!videoPagePaths.has(new URL(request.url()).pathname)) {
          comment.blockedOther++;
          return route.abort();
        }
        const reason = !matches || !isCurrent() ? '会话不匹配' :
          !this.canPublish() ? '公开发言已关闭' : !this.officialWindow() ? '非官网窗口' :
          videoRequestBlock(page, request, comment);
        if (reason) {
          comment.blockedKnown.add(reason);
          return route.abort();
        }
        // Diagnose the same conditions without forwarding writes or logging payloads.
        if (comment.check) {
          comment.checkOnly++;
          if (comment.phase !== 'loading') comment.checkAfterLoad++;
          return route.abort();
        }
        if (comment.phase !== 'submitting') {
          const batch = comment.phase === 'loading' ? comment.startup : comment.editing;
          batch.push(request.response().then(async res =>
            !!res?.ok() && !(await res.finished())).catch(() => false));
        } else {
          comment.later++;
        }
        return route.fallback();
      });
    }
    // Video scripts may delay DOMContentLoaded long after the document and
    // login endpoint are usable. Readiness is checked on the actual editor.
    signal.throwIfAborted();
    const initial = comment?.directRoot ? await checkEdgeRoot(context, comment.directRoot, expectedId) : undefined;
    if (initial && (!isCurrent() || !await loginMatches()))
      throw new PlatformError('核对原楼期间登录已变化，未打开视频，尚未提交。', 'auth');
    if (videoUrl) await page.addInitScript(pauseCommentPlayback);
    const directVideo = !comment?.homeFirst && videoUrl;
    const readHome = (r: Route) =>
      ['GET', 'HEAD', 'OPTIONS'].includes(r.request().method()) ? r.fallback() : r.abort();
    if (comment?.homeFirst) await page.route('**/*', readHome);
    await page.goto(directVideo || ORIGIN + '/', { waitUntil: directVideo ? 'commit' : 'domcontentloaded', timeout: 25000 });
    if (new URL(page.url()).origin !== ORIGIN)
      throw new PlatformError('B站页面已跳转，请在官网核实登录和验证状态，尚未提交。', 'auth');
    if (directVideo && !initial) {
      await page.waitForFunction(() => document.readyState !== 'loading' ||
        !!document.querySelector('bili-comments, #commentapp'), undefined, { timeout: 25000 });
    }
    if (videoUrl) await checkChallenge(page);
    const account = initial?.account ?? parsePlatformJson(await page.evaluate(async () =>
      (
        await fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' })
      ).text(),
    )).data;
    if (!account?.isLogin || String(account.mid) !== expectedId || this.cookie() !== source)
      throw new PlatformError('网页登录账号与World当前账号不符，尚未提交；请重新扫码。', 'auth');
    if (comment?.homeFirst) {
      if (!await loginMatches() || !isCurrent())
        throw new PlatformError('首页检查期间登录已变化，未进入视频页。', 'auth');
      await page.unroute('**/*', readHome);
    }
    // No values leave the secret store; public state contains only readiness and account name.
    const keepLogin = isolatedRead || comment?.check;
    const current = keepLogin ? [] : await context.cookies(ORIGIN);
    signal.throwIfAborted();
    if (this.context !== context || this.loginVersion !== version || this.cookie() !== source)
      throw new PlatformError('核对期间登录已变化，本次未保存或提交。', 'auth');
    const merged = keepLogin ? source : mergeBrowserDeviceCookies(source, current);
    if (merged !== source) this.saveCookie(merged);
    session = this.cookie();
    const sessionInfo = (reusable ? '已复用浏览器，重新核对了登录账号。' :
      matches ? '沿用专用浏览器的官网登录。' : '已用本机绑定的登录资料恢复会话。') +
      (comment?.homeFirst ? '已在首页核对账号，再从 AV 地址进入原楼。' : videoUrl ? '已直达原视频评论区。' : '');
    return { context, page, initial, sessionInfo, isCurrent, loginMatches, reused: !!reusable,
      isolatedEdge: profile === this.profileDir + '-edge-bili',
      account: { id: expectedId, name: String(account.uname || '') } };
  }
  async publishDynamic(
    draft: DynamicPost,
    signal?: AbortSignal,
    permission: () => boolean = this.canPublish,
  ): Promise<DynamicPostResult> {
    if (this.loginOpen || this.busy)
      return { status: 'rejected', detail: 'B站正在登录或处理其他操作，本次未提交。' };
    if (!permission()) return { status: 'rejected', detail: '动态发布已关闭，尚未提交。' };
    this.begin('发布动态');
    const combined = AbortSignal.any([
      this.controller.signal,
      ...(signal ? [signal] : []),
      AbortSignal.timeout(90000),
    ]);
    const abort = () => {
      void this.context?.close().catch(() => {});
    };
    combined.addEventListener('abort', abort, { once: true });
    let ok = false;
    let stage = this.step = '浏览器与登录核验';
    let submitted = false;
    let isolated: BrowserContext | undefined;
    try {
      const opened = await this.open(combined, draft.accountId);
      this.meter.ready();
      const account = opened.account;
      // A fresh in-memory context keeps the user's native pending draft untouched.
      stage = '建立独立发布环境';
      isolated = await opened.context
        .browser()!
        .newContext({ viewport: { width: 1280, height: 900 } });
      await isolated.addCookies(
        await opened.context.cookies([
          ORIGIN,
          'https://t.bilibili.com',
          'https://api.bilibili.com',
        ]),
      );
      const context = isolated,
        page = await context.newPage();
      await context.route('**/*', (r) =>
        r.request().method() === 'GET' ? r.fallback() : r.abort(),
      );
      stage = '读取本人动态基线';
      const before = await readDynamicPage(page, { ownerId: account.id, limit: 5 }, combined);
      const oldIds = new Set(before.items.map((x) => x.id));
      stage = this.step = '加载动态发布页';
      await readDynamicPage(page, { limit: 5 }, combined);
      const current = async () =>
        (await context.cookies(ORIGIN)).find((c) => c.name === 'DedeUserID')?.value === account.id &&
        opened.isCurrent() && permission();
      this.meter.navigated();
      stage = this.step = '官网正文与提交检查';
      const result = await submitDynamicPage(page, draft, combined, current);
      submitted = result.forwarded;
      if (result.rejected && !submitted) return { status: 'rejected', detail: result.rejected };
      if (!submitted)
        return {
          status: 'rejected',
          detail: result.rejected ?? '官网内容检查或提交未完成，未发出动态。',
        };
      // Once forwarded, deny every further write before attempting a read-back. Never click again.
      await page.route('**/*', (r) => (r.request().method() === 'GET' ? r.fallback() : r.abort()));
      let found;
      try {
        const read = await readDynamicPage(page, { ownerId: account.id, limit: 5 }, combined);
        found = read.items.find(
          (x) =>
            !oldIds.has(x.id) &&
            matchesPostedDynamic(x, draft) &&
            x.publishedAt >=
              Math.floor(Date.parse(draft.attemptedAt ?? draft.createdAt) / 1000) - 5,
        );
      } catch {}
      if (!(await current()))
        return { status: 'unknown', detail: '提交后账号或权限发生变化，结果待核实，不补发。' };
      ok = Boolean(found || result.id);
      if (found)
        return {
          status: 'sent',
          dynamicId: found.id,
          url: found.url,
          detail: '官网提交后已从本人动态列表读到准确编号和正文；访客可见性及@通知送达另行核验。',
        };
      if (result.id)
        return {
          status: 'sent',
          dynamicId: result.id,
          url: 'https://t.bilibili.com/' + result.id,
          detail: '官网返回动态编号；列表回读、公开可见性与@通知尚未核实，不补发。',
        };
      return {
        status: 'unknown',
        detail: result.rejected ?? '官网已触发提交，尚未核实编号；保留记录，禁止自动重发。',
      };
    } catch (e) {
      return {
        status: submitted ? 'unknown' : 'rejected',
        detail: submitted
          ? '提交后核验未完成，结果待核实，不补发。'
          : e instanceof PlatformError
            ? e.message
            : stage + '未完成（' + (e instanceof Error ? e.name : 'Error') + '），尚未提交。',
      };
    } finally {
      combined.removeEventListener('abort', abort);
      await isolated?.close().catch(() => {});
      await this.finishWork(ok, combined);
    }
  }
  private feed?: { account: string; until: number; ids: string[]; used: string[] };

  async nextRecommendation(seen: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.loginOpen || this.busy) throw new PlatformError('B站窗口正在使用，请稍后再看推荐。');
    const account = /(?:^|;\s*)DedeUserID=(\d+)(?:;|$)/.exec(this.cookie())?.[1];
    if (!account) throw new PlatformError('请先登录B站。', 'auth');
    const recent = this.feed?.account === account ? this.feed.used : [];
    const exclude = new Set([...seen, ...recent]);
    let ids = this.feed?.account === account && this.feed.until > Date.now()
      ? this.feed.ids.filter(id => !exclude.has(id)) : [];
    if (!ids.length) {
      ids = await this.readPage('推荐', signal, account, (page, current) =>
        readHomeRecommendations(page, exclude, current));
      this.feed = { account, until: Date.now() + 600000, ids, used: recent };
    }
    signal?.throwIfAborted();
    const id = ids.shift()!;
    this.feed = { account, until: this.feed!.until, ids, used: [...recent, id].slice(-80) };
    return id;
  }

  async videoSuggestions(bvid: string, seen: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!/^BV[A-Za-z0-9]{10}$/.test(bvid))
      throw new PlatformError('请提供准确的 B 站作品 BV 号。', 'rejected');
    return this.readPage('播放页推荐', signal, undefined, (page, current) =>
      readVideoSuggestions(page, bvid, seen, current));
  }

  async readDynamics(
    options: { ownerId?: string; id?: string; limit?: number },
    signal?: AbortSignal,
    expectedAccountId?: string,
  ) {
    return this.readPage('动态', signal, expectedAccountId, async (page, current, accountId) => ({
      ...(await readDynamicPage(page, options, current)), accountId,
    }));
  }

  private async readPage<T>(
    label: string, signal: AbortSignal | undefined, expectedAccountId: string | undefined,
    read: (page: Page, current: AbortSignal, accountId: string) => Promise<T>,
  ) {
    if (this.loginOpen)
      throw new PlatformError('B站官网登录窗口尚待确认，请先完成或关闭登录。', 'auth');
    if (this.busy) throw new PlatformError('B站网页正在处理其他操作，本次未读取。', 'rejected');
    this.begin('读取' + label);
    const combined = AbortSignal.any([
      this.controller.signal,
      ...(signal ? [signal] : []),
      AbortSignal.timeout(45000),
    ]);
    const abort = () => {
      void this.context?.close().catch(() => {});
    };
    combined.addEventListener('abort', abort, { once: true });
    this.step = '核对登录';
    let ok = false;
    let workPage: Page | undefined;
    try {
      const version = this.loginVersion;
      const { context, page, account } = await this.open(combined, expectedAccountId, undefined, true);
      this.context = context;
      workPage = page;
      combined.throwIfAborted();
      const session = this.cookie();
      this.meter.ready(false);
      this.step = '读取' + label;
      const result = await read(page, combined, account.id);
      if (combined.aborted || this.loginVersion !== version || this.cookie() !== session)
        throw new PlatformError('读取期间账号发生变化，本次内容未交付。', 'auth');
      ok = true;
      return result;
    } catch (e) {
      if (e instanceof PlatformError) throw e;
      throw new PlatformError(
        '官网' + label + '读取未完成，请检查登录或验证提示；未进行发布。',
        'network',
      );
    } finally {
      combined.removeEventListener('abort', abort);
      await this.finishWork(ok, combined, workPage);
    }
  }
  async check(target: CommentTarget, signal?: AbortSignal, dynamicUrl?: string) {
    return this.run(target, undefined, signal, undefined, dynamicUrl);
  }
  async send(
    target: CommentTarget,
    text: string,
    signal?: AbortSignal,
    expectedAccountId?: string,
    dynamicUrl?: string,
    mention?: FocusMention,
    stillAllowed?: () => boolean,
  ): Promise<SendReceipt> {
    return (await this.run(target, text, signal, expectedAccountId, dynamicUrl, mention, stillAllowed)) as SendReceipt;
  }
  private async run(
    target: CommentTarget,
    text?: string,
    signal?: AbortSignal,
    expectedAccountId?: string,
    dynamicUrl?: string,
    mention?: FocusMention,
    stillAllowed: () => boolean = () => true,
  ) {
    if (this.loginOpen)
      throw new PlatformError('B站官网登录窗口尚待确认，请先完成或关闭登录。', 'auth');
    if (this.busy)
      throw new PlatformError('网页正在处理另一项操作，请稍后继续；本次未提交。', 'rejected');
    this.begin(text === undefined ? '检查评论框' : '发表评论');
    const budget = this.officialWindow() && target.type === 1 ? 90000 : 60000;
    const deadline = Date.now() + budget;
    const combined = AbortSignal.any([
      this.controller.signal,
      ...(signal ? [signal] : []),
      AbortSignal.timeout(budget),
    ]);
    const abort = () => {
      void this.context?.close().catch(() => {});
    };
    combined.addEventListener('abort', abort, { once: true });
    let workPage: Page | undefined;
    let ok = false;
    let stage = this.step = '浏览器启动与网页登录核验';
    try {
      this.lastResult = undefined;
      const executable = findBilibiliExecutable(this.executable());
      this.checkedProfile = executable + ':' + this.officialWindow();
      const windowMode = this.officialWindow();
      const homeFirst = windowMode && target.type === 1 && target.root !== '0' &&
        !this.canOpenOrdinaryEdge(executable);
      const videoId = windowMode && target.type === 1 && !homeFirst ? this.videoId(target.oid) : undefined;
      const address = new URL(commentPageUrl(target, dynamicUrl, videoId));
      // The 0.6.18 thread links carried both IDs even when replying to a root.
      if (homeFirst) address.searchParams.set('comment_secondary_id', target.parent);
      const url = address.href;
      if (text !== undefined && !this.canPublish())
        throw new PlatformError('公开发布已关闭，尚未提交。', 'rejected');
      // Keep the dedicated login and video checks on both navigation paths.
      const videoUrl = windowMode && target.type === 1 ? url : undefined;
      const directRoot = videoUrl && !homeFirst && target.root !== '0' &&
        target.parent === target.root && !mention ? target : undefined;
      const options: CommentVisit = {
        window: windowMode, check: text === undefined, homeFirst, videoUrl, directRoot, phase: 'loading',
        checkOnly: 0, checkAfterLoad: 0, blockedKnown: new Set(), blockedOther: 0, later: 0, startup: [], editing: [],
      };
      const { context, page, initial, account, sessionInfo, isCurrent, loginMatches, isolatedEdge } =
        await this.open(combined, expectedAccountId, options);
      workPage = page;
      this.meter.ready();
      stage = this.step = '目标作品页面加载';
      if (!videoUrl || homeFirst) await page.goto(url, { waitUntil: 'commit', timeout: 25000 });
      const origin = new URL(page.url()).origin;
      if (origin !== ORIGIN && !(target.type !== 1 && origin === 'https://t.bilibili.com'))
        throw new PlatformError('B站作品页跳转，请在官网核实登录和验证状态，尚未提交。', 'auth');
      this.meter.navigated();
      stage = this.step = '评论区加载';
      if (homeFirst) await checkChallenge(page);
      await prepareCommentArea(page, videoUrl ? Math.min(55000, deadline - Date.now() - 20000) : 35000);
      if (videoUrl) await pauseAndCheckVideo(page, target, options);
      stage = this.step = '核对官网页面就绪状态';
      await finishVideoStartup(page, options, combined);
      const onTarget = () => !directRoot || (new URL(page.url()).origin === ORIGIN &&
        new URL(page.url()).pathname.replace(/\/$/, '') === new URL(options.videoUrl!).pathname.replace(/\/$/, ''));
      const recheckRoot = async () => {
        if (!directRoot || !initial) return;
        await checkChallenge(page);
        if (!isCurrent() || !onTarget() || !await loginMatches())
          throw new PlatformError('核对期间页面或登录已变化，未提交。', 'auth');
        const latest = await checkEdgeRoot(context, directRoot, account.id);
        if (!onTarget() || latest.author !== initial.author || latest.message !== initial.message ||
            (initial.count === 0 && latest.count !== 0))
          throw new PlatformError('编辑期间原楼或回复发生变化，未提交。', 'rejected');
      };
      if (text === undefined) {
        // A diagnostic never types or clicks the publish button.
        stage = this.step = '评论输入框检查';
        const box = await editorFor(page, target);
        await box
          .locator(INPUT)
          .first()
          .waitFor({ state: 'visible', timeout: 15000 });
        await box.locator('#pub button').waitFor({ state: 'attached', timeout: 15000 });
        await recheckRoot();
        if (!await loginMatches() || !isCurrent())
          throw new PlatformError('检查期间登录已变化，请重新核对账号。', 'auth');
        this.lastResult = {
          ready: true,
          detail: sessionInfo + (initial ? '已在打开视频前和展开回复框后核对账号与原楼。' : '') +
            '官方评论组件已就绪，此检查没有发评论。' + visitSummary(options),
          checkedAt: new Date().toISOString(),
        };
        ok = true;
        return { ...this.lastResult, account };
      }
      stage = this.step = '核对目标与发送回执';
      const receipt = await submitCommentPage(
        page,
        target,
        text,
        combined,
        15000,
        async () => await loginMatches() && isCurrent() && this.canPublish() && stillAllowed() && onTarget(),
        mention,
        videoUrl ? async () => {
          this.step = '核对官网编辑状态';
          await recheckRoot();
          await settleVideoRequests(page, options.editing, combined, '编辑阶段请求');
          if (deadline - Date.now() < 17000)
            throw new PlatformError('评论区加载过慢，剩余时间不足以确认回执，尚未提交。', 'rejected');
          options.phase = 'submitting';
          this.step = '核对目标与发送回执';
        } : undefined,
        !!directRoot,
        account.id,
      );
      // Return the receipt for storage and guest verification now. A local echo
      // is diagnostic only, even if the user closes this page immediately.
      this.step = '已收到发评回执';
      if (initial) receipt.edgeReview = {
        entry: address.pathname.startsWith('/video/BV') ? 'BV' : 'AV',
        empty: initial.count === 0,
        isolated: isolatedEdge,
      };
      let echoed = false;
      if (windowMode) void waitForRow(page, receipt.receiptId, 8000)
        .then(found => { echoed = found; }).catch(() => {});
      this.lastResult = {
        ready: true,
        get detail() {
          return sessionInfo + (directRoot ? '已在 Edge 预览并复核原楼。' : '') +
            (options.startup.length ? '官网初始化请求已完成。' : '') +
            (echoed ? '发送账号在原楼已显示本条回复。' : '') + visitSummary(options) +
            '官方网页已返回发布回执，是否公开请查看该条评论的核验状态。';
        },
        checkedAt: new Date().toISOString(),
      };
      ok = true;
      return receipt;
    } catch (e) {
      this.lastResult = {
        ready: false,
        detail:
          e instanceof PlatformError
            ? e.message
            : stage + '未完成（页面未就绪或等待超时），尚未提交；这不是平台审核回执。',
        checkedAt: new Date().toISOString(),
      };
      if (e instanceof PlatformError) throw e;
      throw new PlatformError(this.lastResult.detail, 'rejected');
    } finally {
      combined.removeEventListener('abort', abort);
      await this.finishWork(ok, combined, workPage, ok && text !== undefined);
    }
  }
  async clearCache() {
    if (this.busy || !this.context) {
      this.clearCachePending = true;
      return { detail: 'B站网络缓存将在下次浏览器访问时清理；登录资料保留。' };
    }
    await clearNetworkCache(this.context);
    this.lastCacheClear = Date.now();
    return { detail: 'B站网络缓存已清理；登录资料保留。' };
  }
  async stop() {
    this.loginVersion++;
    this.feed = undefined;
    this.controller.abort();
    await this.release();
  }
}
