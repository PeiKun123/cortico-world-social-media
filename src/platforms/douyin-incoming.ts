import type { Page } from 'playwright-core';
import { openDouyinMessagePanel } from './douyin-chat.ts';

const id = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,23}$/.test(value);
export const RECEIPT_WINDOW_SEC = 30 * 60;
const origin = 'https://www.douyin.com';
export const DOUYIN_CHAT_EMOJI = [
  '灵机一动', '比心', '偷笑', '捂脸', '耶', '机智', '吃瓜', '惊讶', '害羞', '尬笑',
  '大笑', '抱抱你', '赞', '鼓掌', '一起加油', '疑问', '哭哭', '感谢', '爱心', '贴贴',
] as const;
const emojiPanel = '[class*="emojiPanel"]';
const emojiItem = '[class*="emojiEmojiItememojiItem"]';
const emojiNamesByPage = new WeakMap<Page, Map<string, string>>();
const emojiProbeAt = new WeakMap<Page, number>();
const emojiName = (s: string) => s.trim().replace(/^\[([^\[\]]+)\]$/u, '$1').trim();
const emojiAsset = (src: string) => {
  if (!src || /^(data|blob):/i.test(src)) return '';
  try {
    const path = new URL(src, origin).pathname;
    return (path.split('/obj/')[1] ?? path).split('~tplv-')[0];
  } catch { return ''; }
};
export const douyinEmojiHints = (text: string) =>
  [...new Set([...text.matchAll(/\[([^\[\]]{1,20})\]/gu)]
    .map(match => match[1]).filter(name => DOUYIN_CHAT_EMOJI.some(n => n === name)))];

async function openEmojiPicker(page: Page) {
  const picker = page.locator(emojiPanel).filter({ visible: true });
  if (!(await picker.count())) {
    const button = page.locator('svg[class*="messageMsgInputiconAction"]').filter({ visible: true }).first();
    await button.evaluate(el => el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })), undefined, { timeout: 4000 });
    await picker.first().waitFor({ state: 'visible', timeout: 5500 });
  }
  if (await picker.count() !== 1) throw Error('抖音未显示唯一的表情面板。');
  const items = picker.locator(emojiItem).filter({ visible: true });
  await items.first().waitFor({ state: 'visible', timeout: 5500 });
  const candidates = await items.evaluateAll(nodes => nodes.map(el => ({
    name: (el as HTMLElement).innerText || el.getAttribute('title') || el.querySelector('img')?.alt || '',
    src: el.querySelector('img')?.getAttribute('src') ?? '',
  })));
  const known = new Map<string, string>();
  for (const item of candidates) {
    const name = emojiName(item.name), asset = emojiAsset(item.src);
    if (name && name.length <= 20 && asset) known.set(asset, name);
  }
  emojiNamesByPage.set(page, known);
  return { items, candidates };
}

export interface DouyinMention {
  id: string;
  oid: string;
  cid: string;
  sender: string;
  at: number;
}
export interface DouyinShare {
  id: string;
  oid: string;
  at: number;
}

export function parseDouyinMention(row: {
  id?: unknown; video?: unknown; link?: unknown; sender?: unknown; time?: unknown;
}): DouyinMention | undefined {
  // The web thumbnail only opens the video. The rendered platform notice contains
  // the exact comment in the native app URI. Never navigate to that URI.
  if (!id(row.id) || !id(row.video) || typeof row.link !== 'string' ||
      typeof row.sender !== 'string' || !/^MS4wLjAB[A-Za-z0-9_-]+$/.test(row.sender) ||
      typeof row.time !== 'number' || !Number.isSafeInteger(row.time) || row.time <= 0) return;
  const match = /^aweme:\/\/aweme\/detail\/([1-9]\d{0,23})\?cid=([1-9]\d{0,23})$/.exec(row.link);
  if (!match || match[1] !== row.video) return;
  return { id: row.id, oid: row.video, cid: match[2], sender: row.sender, at: row.time };
}

export function newDouyinReceipts<T extends { at: number; id: string }>(
  rows: readonly T[], cursor: { time: number; id: string }, now: number,
): T[] {
  const byId = new Map<string, T>();
  for (const row of rows)
    if (id(row.id) && row.at >= now - RECEIPT_WINDOW_SEC && row.at <= now + 30 &&
        (row.at > cursor.time || (row.at === cursor.time && BigInt(row.id) > BigInt(cursor.id))))
      byId.set(row.id, row);
  return [...byId.values()].sort((a, b) => a.at - b.at || (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
}

export async function readDouyinMentionNotices(page: Page): Promise<DouyinMention[]> {
  const notice = page.getByText('通知', { exact: true }).filter({ visible: true }).first();
  const main = page.locator('[data-e2e="something-button"]').filter({
    has: page.getByText('消息', { exact: true }),
  }).filter({ visible: true }).first();
  const panel = page.getByText('互动消息', { exact: true }).filter({ visible: true }).first();
  await main.hover({ timeout: 7000 });
  await notice.hover({ timeout: 4000 });
  if (!(await panel.isVisible())) {
    await panel.waitFor({ timeout: 1500 }).catch(() => {});
    if (!(await panel.isVisible())) await notice.evaluate((el) => (el as HTMLElement).click());
  }
  await panel.waitFor({ timeout: 9000 });
  const labels = page.getByText('在评论中提到了你', { exact: true }).filter({ visible: true });
  await labels.first().waitFor({ timeout: 3500 }).catch(() => {});
  const rows = await labels.evaluateAll(nodes => nodes.slice(0, 20).flatMap(node => {
    for (let el: Element | null = node, depth = 0; el && depth < 6; el = el.parentElement, depth++) {
      const fiberKey = Object.keys(el).find(k => k.startsWith('__reactFiber'));
      if (!fiberKey) continue;
      type Fiber = {
        memoizedProps?: { notice?: {
          nid_str?: unknown; aweme_id?: unknown; create_time?: unknown;
          at?: { schema_url?: unknown; user_info?: { sec_uid?: unknown } };
        } }; return?: Fiber
      };
      let fiber = (el as unknown as Record<string, Fiber>)[fiberKey];
      for (let hop = 0; fiber && hop < 5; hop++, fiber = fiber.return!) {
        const notice = fiber.memoizedProps?.notice;
        if (notice?.at) return [{
          id: notice.nid_str, video: notice.aweme_id, link: notice.at.schema_url,
          sender: notice.at.user_info?.sec_uid, time: notice.create_time,
        }];
      }
    }
    return [];
  }));
  return rows.map(parseDouyinMention).filter((x): x is DouyinMention => !!x);
}

async function openDouyinOwnerConversation(page: Page, peer: string) {
  const { rows, search } = await openDouyinMessagePanel(page);
  if (!(await rows.count()) && await search.count() === 1 && await search.inputValue()) await search.clear();
  await rows.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
  const conversation = await rows.evaluateAll((nodes, account) => {
    const matches = nodes.flatMap(el => {
      el.removeAttribute('data-cortico-share-target');
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber'));
      type Fiber = { memoizedProps?: { conversation?: { id?: string; toParticipantSecUserId?: string } }; return?: Fiber };
      if (!key) return [];
      let f = (el as unknown as Record<string, Fiber>)[key];
      for (let i = 0; f && i < 7; i++, f = f.return!) {
        const c = f.memoizedProps?.conversation;
        if (c?.id) return c.toParticipantSecUserId === account && /^0:1:\d+:\d+$/.test(c.id)
          ? [{ el, id: c.id }] : [];
      }
      return [];
    });
    if (matches.length !== 1) return null;
    matches[0].el.setAttribute('data-cortico-share-target', 'verified');
    return matches[0].id;
  }, peer);
  if (!conversation) throw Error('没有定位到唯一的已绑定主人私信会话。');
  const row = page.locator('[data-cortico-share-target="verified"]');
  if (!(await ownerMessages(page, conversation, peer, '', true)).length)
    await row.click({ timeout: 6000 }).catch(() => row.evaluate((node) => (node as HTMLElement).click(), undefined, { timeout: 6500 }));
  if (new URL(page.url()).origin !== origin) throw Error('抖音私信页跳转到未知地址。');
  return conversation;
}

type Incoming = { id: string; at: number; oid?: string; text?: string; emoji?: string };
type OwnerMessage = Incoming & { sender: string; status?: number; emojiAsset?: string };

async function ownerMessages(
  page: Page, conversation: string, peer: string, own = '', textAllowed = false, replyTo?: string,
): Promise<OwnerMessage[]> {
  const rendered = page.locator('[class*="messageMessageBoxmessageBox"]').filter({ visible: true });
  const rows = await rendered.evaluateAll((nodes, wanted) => {
    if (wanted.replyTo) for (const node of nodes) node.removeAttribute('data-cortico-owner-reply-anchor');
    return nodes.slice(-100).flatMap(el => {
      const key = Object.keys(el).find(k => k.startsWith('__reactFiber'));
      if (!key) return [];
      type Fiber = {
        memoizedProps?: { message?: {
          conversationType?: number; conversationId?: string; secSender?: string; serverId?: string;
          createdAt?: Date; content?: string; serverStatus?: number;
          _parsedContent?: { itemId?: unknown; text?: unknown };
        } }; return?: Fiber
      };
      let f = (el as unknown as Record<string, Fiber>)[key];
      for (let i = 0; f && i < 8; i++, f = f.return!) {
        const message = f.memoizedProps?.message;
        if (!message) continue;
        if (message.conversationType !== 1 || message.conversationId !== wanted.conversation ||
            !message.secSender || ![wanted.peer, wanted.own].includes(message.secSender)) return [];
        const cardNode = el.querySelector('[class~="MessageItemShareAwemeawemeContainer"]');
        if (!cardNode && !wanted.textAllowed) return [];
        let data = message._parsedContent;
        if (!data && message.content) try { data = JSON.parse(message.content); } catch {}
        const sticker = wanted.textAllowed && el.querySelector('[class*="MessageItemEmojiemojiBox"]');
        const stickerImage = sticker ? sticker.querySelector('img') : null;
        const at = message.createdAt instanceof Date ? Math.floor(message.createdAt.getTime() / 1000) : 0;
        if (cardNode || sticker || (wanted.textAllowed && typeof data?.text === 'string')) {
          if (wanted.replyTo && message.secSender === wanted.peer && message.serverId === wanted.replyTo)
            el.setAttribute('data-cortico-owner-reply-anchor', '');
          return [{
            id: message.serverId, at, sender: message.secSender, status: message.serverStatus,
            oid: cardNode ? data?.itemId : undefined,
            text: !cardNode && typeof data?.text === 'string' ? data.text.slice(0, 1200) : undefined,
            emojiSrc: stickerImage?.getAttribute('src') ?? '',
            sticker: Boolean(sticker),
          }];
        }
        return [];
      }
      return [];
    });
  }, { conversation, own, peer, textAllowed, replyTo });
  return rows.flatMap(m => {
    if (!id(m.id) || !Number.isSafeInteger(m.at) || (!id(m.oid) && !m.text?.trim() && !m.sticker)) return [];
    const asset = m.sticker ? emojiAsset(m.emojiSrc) : '';
    return [{ id: m.id, at: m.at, sender: m.sender, status: m.status, oid: id(m.oid) ? m.oid : undefined,
      text: m.text, emojiAsset: asset, emoji: m.sticker ? emojiNamesByPage.get(page)?.get(asset) || '表情' : undefined }];
  });
}

export async function readDouyinSharedCards(page: Page, peer: string): Promise<DouyinShare[]> {
  const conversation = await openDouyinOwnerConversation(page, peer);
  return (await ownerMessages(page, conversation, peer)).flatMap(m => m.oid
    ? [{ id: m.id, oid: m.oid, at: m.at }] : []);
}

export async function readDouyinOwnerMessages(page: Page, peer: string, discoverEmoji = false) {
  const conversation = await openDouyinOwnerConversation(page, peer);
  // The previous conversation can remain visible briefly while the selected one loads.
  let messages = await ownerMessages(page, conversation, peer, '', true);
  const until = Date.now() + 6500;
  while (!messages.length && Date.now() < until) {
    await page.waitForTimeout(200);
    messages = await ownerMessages(page, conversation, peer, '', true);
  }
  const latest = messages.at(-1);
  let emojiCatalog: string[] | undefined;
  const unknownEmoji = latest?.emoji === '表情' && latest.emojiAsset && Date.now() - (emojiProbeAt.get(page) ?? 0) > 300000;
  if ((discoverEmoji && messages.length) || unknownEmoji) {
    emojiProbeAt.set(page, Date.now());
    try {
      const { candidates } = await openEmojiPicker(page);
      const names = candidates.filter(item => emojiAsset(item.src)).map(item => emojiName(item.name));
      emojiCatalog = [...new Set(names)].filter(name => /^[\p{L}\p{N}]{1,20}$/u.test(name) &&
        names.filter(other => other === name).length === 1);
      if (unknownEmoji) messages = await ownerMessages(page, conversation, peer, '', true);
    } catch {} finally {
      if (await page.locator(emojiPanel).filter({ visible: true }).count().catch(() => 0))
        await page.keyboard.press('Escape').catch(() => {});
    }
  }
  const messagesRead = messages.map(({ id, at, oid, text, emoji }) => {
    const name = text && /^\[([^\[\]]{1,20})\]$/u.exec(text)?.[1];
    return { id, at, oid, text, emoji: emoji ?? (name && DOUYIN_CHAT_EMOJI.some(item => item === name) ? name : undefined) };
  });
  if (messagesRead.length) return { conversation, messages: messagesRead, emojiCatalog };
  const dom = await page.locator('[class*="messageMessageBoxmessageBox"]').evaluateAll((nodes, expected) => {
    let chat = 0, sender = 0, direct = 0;
    for (const node of nodes) {
      const key = Object.keys(node).find(k => k.startsWith('__reactFiber'));
      if (!key) continue;
      type Fiber = { memoizedProps?: { message?: { conversationId?: string; secSender?: string; conversationType?: number } }; return?: Fiber };
      let fiber = (node as unknown as Record<string, Fiber>)[key];
      for (let hop = 0; fiber && hop < 8; hop++, fiber = fiber.return!) {
        const message = fiber.memoizedProps?.message;
        if (!message) continue;
        if (message.conversationId === expected.conversation) {
          chat++;
          if (message.secSender === expected.peer) sender++;
          if (message.conversationType === 1) direct++;
        }
        break;
      }
    }
    return { rows: nodes.length, chat, sender, direct };
  }, { conversation, peer });
  return { conversation, messages: messagesRead, dom, emojiCatalog };
}

export async function replyDouyinOwner(
  page: Page, binding: { account: string; peer: string; conversation: string; messageId: string },
  text: string, reserve: () => void, availableEmoji: readonly string[] = DOUYIN_CHAT_EMOJI,
) {
  const { account, peer, messageId } = binding;
  const conversation = await openDouyinOwnerConversation(page, peer);
  if (conversation !== binding.conversation) throw Error('抖音私信会话与来信不符，未发送。');
  const scope = () => ownerMessages(page, conversation, peer, account, true, messageId);
  const original = (m: OwnerMessage) => m.sender === peer && m.id === messageId;
  let before = await scope();
  const until = Date.now() + 4500;
  while (!before.some(original) && Date.now() < until) {
    await page.waitForTimeout(200);
    before = await scope();
  }
  if (!before.some(original))
    throw Error('未读到要回复的主人消息，未发送。');
  const editor = page.locator('[contenteditable="true"]').filter({ visible: true });
  if (await editor.count() !== 1 || !(await editor.isEditable())) throw Error('没找到唯一的私信输入框，未发送。');
  const anchor = page.locator('[data-cortico-owner-reply-anchor]').filter({ visible: true });
  const editorInConversation = async () => await anchor.count() === 1 && editor.evaluate(input => {
    for (let parent = input.parentElement; parent && parent !== document.body && parent.id !== 'im-entry-vmok-popup-portal'; parent = parent.parentElement) {
      if (parent.querySelector('[class*="StackChatHeadertitle"]') &&
          parent.querySelectorAll('[contenteditable="true"]').length === 1 &&
          parent.querySelector('[data-cortico-owner-reply-anchor]')) return true;
    }
    return false;
  });
  if (!(await editorInConversation())) throw Error('私信输入框的会话范围未核实，未发送。');
  const contents = async () => (await editor.innerText()).replace(/[\u200b-\u200d\ufeff]/g, '').trim();
  if (await contents()) throw Error('私信输入框已有草稿，已保留。');
  const requestedName = /^\[([^\[\]]{1,20})\]$/u.exec(text)?.[1];
  const native = requestedName && (availableEmoji.includes(requestedName) || DOUYIN_CHAT_EMOJI.some(name => name === requestedName) ||
    [...(emojiNamesByPage.get(page)?.values() ?? [])].includes(requestedName)) ? requestedName : undefined;
  let selectedAsset = '';
  let submitted = false;
  try {
    let submit = () => editor.press('Enter');
    if (native) {
      const { items, candidates } = await openEmojiPicker(page);
      const exact = candidates.flatMap((item, index) => emojiName(item.name) === native ? [{ item, index }] : []);
      if (exact.length !== 1 || !emojiAsset(exact[0].item.src))
        throw Error('抖音的 ' + candidates.length + ' 个表情选项中，未核对到唯一的 [' + native + ']。');
      const choice = items.nth(exact[0].index);
      selectedAsset = emojiAsset(exact[0].item.src);
      const label = await choice.evaluate(el => (el as HTMLElement).innerText || el.getAttribute('title') || el.querySelector('img')?.alt || '');
      if (emojiName(label) !== native) throw Error('抖音表情选项已经变化，未发送。');
      submit = () => choice.evaluate(el => { (el as HTMLElement).click(); });
    } else {
      await editor.fill(text);
    }
    if (await contents() !== (native ? '' : text) || !(await scope()).some(original) ||
        !(await editorInConversation()))
      throw Error('私信内容或来信已变化，未发送。');
    // Persist an unknown receipt before the only submit action, including across restarts.
    reserve();
    submitted = true;
    await submit();
    const old = new Set(before.map(x => x.id));
    const receiptUntil = Date.now() + (native ? 12000 : 6000);
    while (Date.now() < receiptUntil) {
      const row = (await scope()).find(x => x.sender === account && !old.has(x.id) && x.status === 0 &&
        (native ? x.emojiAsset === selectedAsset : x.text === text));
      if (row) return { status: 'sent' as const, messageId: row.id, ...(native ? { nativeEmoji: native } : {}) };
      await page.waitForTimeout(400);
    }
  } catch (error) {
    if (!submitted) {
      try {
        if (native && await page.locator(emojiPanel).filter({ visible: true }).count()) await page.keyboard.press('Escape');
        if (!native && await editorInConversation() && await contents() === text) await editor.fill('');
      } catch {}
      throw error;
    }
  }
  return { status: 'unknown' as const, detail: '未取得私信发送回执，不重复提交，也不改走其他渠道。' };
}
