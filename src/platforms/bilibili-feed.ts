import type { Page } from 'playwright-core';
import { PlatformError } from '../platform.ts';

// Stay on the verified home page. Ignore banners, navigation and third-party links.
export async function readHomeRecommendations(page: Page, seen: Set<string>, signal: AbortSignal) {
  const cards = page.locator(
    '.recommended-container a[href*="/video/"], .feed-card a[href*="/video/"], .bili-feed4-layout .bili-video-card a[href*="/video/"]',
  );
  for (let scroll = 0; scroll <= 3; scroll++) {
    signal.throwIfAborted();
    if (!scroll)
      await cards
        .first()
        .waitFor({ state: 'attached', timeout: 5000 })
        .catch(() => {});
    signal.throwIfAborted();
    if (
      new URL(page.url()).origin !== 'https://www.bilibili.com' ||
      (await page
        .locator('.geetest_panel:visible, .bili-mini-login:visible, iframe[src*="captcha"]:visible')
        .count()) ||
      /安全验证|验证码|访问受限/.test(await page.title())
    )
      throw new PlatformError('B站首页需要登录或验证，请先检查官网窗口。', 'auth');
    const links = await cards.evaluateAll((nodes) =>
      nodes
        .filter(
          (node) =>
            node.getClientRects().length &&
            !node.closest('.bili-video-card__info--ad, .ad-report, [data-ad-id]'),
        )
        .map((node) => (node as HTMLAnchorElement).href),
    );
    const ids = new Set<string>();
    for (const link of links) {
      const id = /^https:\/\/www\.bilibili\.com\/video\/(BV[A-Za-z0-9]{10})(?:[/?#]|$)/.exec(
        link,
      )?.[1];
      if (id && !seen.has(id)) ids.add(id);
    }
    if (ids.size) return [...ids].slice(0, 24);
    if (scroll < 3) {
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      await page.waitForTimeout(850);
    }
  }
  throw new PlatformError('B站首页本次没有读到新的推荐视频。可以结束本轮，有明确话题时再搜索。');
}

export async function readVideoSuggestions(
  page: Page,
  bvid: string,
  seen: string[],
  signal: AbortSignal,
) {
  const url = 'https://www.bilibili.com/video/' + bvid + '/';
  signal.throwIfAborted();
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 18000 });
  await page
    .locator(
      '.recommend-list-v1 .video-page-card-small, .video-pod__list .pod-item, .geetest_panel:visible',
    )
    .first()
    .waitFor({ state: 'attached', timeout: 5000 })
    .catch(() => {});
  signal.throwIfAborted();
  if (
    [403, 412, 429].includes(response?.status() ?? 0) ||
    (await page
      .locator('.geetest_panel:visible, .bili-mini-login:visible, iframe[src*="captcha"]:visible')
      .count()) ||
    /安全验证|验证码|访问受限/.test(await page.title())
  )
    throw new PlatformError('B站播放页需要验证或访问受限，请先检查官网。', 'auth');
  if (!response?.ok()) throw new PlatformError('B站作品暂不可访问。', 'network');
  // Titles are often server-rendered before durations and collection entries mount.
  await page
    .locator('.recommend-list-v1 .video-page-card-small .duration')
    .first()
    .waitFor({ state: 'attached', timeout: 1800 })
    .catch(() => {});
  signal.throwIfAborted();
  const raw = await page.evaluate((bvid) => {
    const canonical = document.querySelector<HTMLLinkElement>('link[rel="canonical"]')?.href;
    const episodes = Array.from(
      document.querySelectorAll<HTMLElement>('.video-pod__list .pod-item[data-key]'),
    );
    const current = episodes.find((e) => e.dataset.key === bvid && e.getClientRects().length);
    const group = current?.closest('.video-pod__list');
    // Only the current collection's following episodes are candidates; parts are not independent works.
    const following = current
      ? episodes
          .slice(episodes.indexOf(current) + 1)
          .filter((e) => e.closest('.video-pod__list') === group)
      : [];
    const related = Array.from(
      document.querySelectorAll<HTMLElement>('.recommend-list-v1 .video-page-card-small'),
    );
    const cards = [...following.slice(0, 80), ...related.slice(0, 80)].flatMap((card) => {
      if (
        !card.getClientRects().length ||
        getComputedStyle(card).visibility !== 'visible' ||
        card.closest('.ad-report, [data-ad-id], .ad-card') ||
        card.querySelector('.ad-report, [data-ad-id], .ad-tag, .bili-video-card__info--ad')
      )
        return [];
      const heading = card.querySelector('.title');
      const collection = card.matches('.pod-item');
      return [
        {
          collection,
          value: collection
            ? card.dataset.key
            : card.querySelector<HTMLAnchorElement>('.info a[href*="/video/"]')?.href,
          title: heading?.getAttribute('title') || heading?.textContent,
          author: card.querySelector('.upname .name')?.textContent,
          duration: (card.querySelector('.duration') ?? card.querySelector('.pic-box'))
            ?.textContent,
        },
      ];
    });
    return { url: location.href, canonical, cards };
  }, bvid);
  signal.throwIfAborted();
  const idOf = (href: string) =>
    /^https:\/\/www\.bilibili\.com\/video\/(BV[A-Za-z0-9]{10})\/?(?:[?#].*)?$/.exec(href)?.[1];
  if (idOf(raw.url) !== bvid || (raw.canonical && idOf(raw.canonical) !== bvid))
    throw new PlatformError('B站页面与指定作品不一致，未采用推荐。', 'network');
  type Candidate = { id: string; title: string; author?: string; duration?: string };
  const related: Candidate[] = [],
    collection: Candidate[] = [];
  const used = new Set([bvid, ...seen]);
  const clean = (s: string | null | undefined) => s?.replace(/\s+/g, ' ').trim() || '';
  for (const card of raw.cards) {
    const list = card.collection ? collection : related;
    const id = card.collection ? card.value : idOf(card.value ?? '');
    const title = clean(card.title).slice(0, 120);
    if (!id || !/^BV[A-Za-z0-9]{10}$/.test(id) || used.has(id) || !title || list.length >= 5)
      continue;
    const author = clean(card.author).slice(0, 48);
    const duration = clean(card.duration);
    used.add(id);
    list.push({
      id,
      title,
      ...(author ? { author } : {}),
      ...(/^(?:\d{1,4}:)?\d{1,3}:\d{2}$/.test(duration) ? { duration } : {}),
    });
  }
  return { related, collection };
}
