import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { BilibiliBrowserSender, findBrowserExecutable } from '../src/platforms/bilibili-browser.ts';

describe.skipIf(!findBrowserExecutable())('B站首页和播放页推荐', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: findBrowserExecutable(), headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  const a = 'BV1234567890',
    b = 'BV1234567891',
    c = 'BV1234567892';
  const card = (id: string) =>
    '<div class="feed-card"><a href="/video/' + id + '/?from=test">video</a></div>';
  async function fixture(html: string) {
    const sender = new BilibiliBrowserSender(
      'unused',
      () => 'DedeUserID=42',
      () => {},
      () => '',
      () => false,
    );
    const open = vi.spyOn(sender as any, 'open').mockImplementation(async () => {
      const context = await browser.newContext({ offline: true });
      const page = await context.newPage();
      await page.route('https://www.bilibili.com/**', (r) =>
        r.fulfill({ contentType: 'text/html; charset=utf-8', body: html }),
      );
      await page.goto('https://www.bilibili.com/');
      return { context, page, account: { id: '42' } };
    });
    return { sender, open };
  }
  it('filters unrelated links, hidden cards, repeats and recent views; reuses IDs without retaining a browser', async () => {
    const { sender, open } = await fixture(
      '<a href="/video/BV0000000001">nav</a><div hidden>' +
        card('BV0000000002') +
        '</div><div class="feed-card"><a href="https://example.org/video/BV0000000003">external</a></div>' +
        card(a) +
        card(b) +
        card(b) +
        card(c),
    );
    expect(await sender.nextRecommendation([a])).toBe(b);
    expect(browser.contexts()).toHaveLength(0);
    expect(await sender.nextRecommendation([])).toBe(c);
    expect(open).toHaveBeenCalledTimes(1);
    await expect(sender.nextRecommendation([], AbortSignal.abort())).rejects.toThrow();
    expect(open).toHaveBeenCalledTimes(1);
  });
  it('scrolls for new cards when the initial list was already seen', async () => {
    const { sender } = await fixture(
      card(a) +
        '<div style="height:3000px"></div><script>onscroll=()=>document.body.insertAdjacentHTML("beforeend",' +
        JSON.stringify(card(b)) +
        ')</script>',
    );
    expect(await sender.nextRecommendation([a])).toBe(b);
  });
  it('stops for verification even if cards exist and releases the window', async () => {
    const { sender } = await fixture('<title>安全验证</title>' + card(a));
    await expect(sender.nextRecommendation([])).rejects.toMatchObject({ kind: 'auth' });
    expect(browser.contexts()).toHaveLength(0);
  });

  const episode = (id: string) =>
    '<div class="pod-item" data-key="' +
    id +
    '"><div class="title">第 ' +
    id +
    ' 集</div><span class="duration">02:10</span></div>';
  const suggestion = (id: string) =>
    '<div class="video-page-card-small"><div class="info"><a href="/video/' +
    id +
    '/?track=1"><p class="title"> 推荐 ' +
    id +
    '</p></a><div class="upname"><span class="name">作者</span></div></div><span class="duration">12:03</span></div>';
  it('keeps following episodes separate and excludes duplicates, ads, hidden and external cards', async () => {
    const { sender } = await fixture(
      '<div class="video-pod__list">' +
        episode(c) +
        episode(a) +
        episode(b) +
        '</div><div class="video-pod__list">' +
        episode('BV1111111111') +
        '</div><div class="recommend-list-v1">' +
        suggestion(a) +
        suggestion(b) +
        suggestion(c) +
        suggestion(c) +
        '<div hidden>' +
        suggestion('BV2222222222') +
        '</div><div data-ad-id="42">' +
        suggestion('BV3333333333') +
        '</div>' +
        suggestion('BV4444444444').replace('/video/', 'https://example.org/video/') +
        suggestion('BV5555555555') +
        '</div>',
    );
    expect(await sender.videoSuggestions(a, ['BV5555555555'])).toEqual({
      collection: [{ id: b, title: '第 ' + b + ' 集', duration: '02:10' }],
      related: [{ id: c, title: '推荐 ' + c, author: '作者', duration: '12:03' }],
    });
    expect(browser.contexts()).toHaveLength(0);
  });
  it('bounds the list, never infers a collection without the current episode, and refuses invalid input before opening', async () => {
    const { sender, open } = await fixture(
      '<div class="video-pod__list">' +
        episode(c) +
        '</div><div class="recommend-list-v1">' +
        Array.from({ length: 9 }, (_, i) => suggestion('BV000000000' + i)).join('') +
        '</div>',
    );
    await expect(sender.videoSuggestions('../other', [])).rejects.toThrow();
    await expect(sender.videoSuggestions(a, [], AbortSignal.abort())).rejects.toThrow();
    expect(open).not.toHaveBeenCalled();
    const result = await sender.videoSuggestions(a, []);
    expect(result.collection).toEqual([]);
    expect(result.related).toHaveLength(5);
  });
  it('rejects a mismatched playback page and stops at verification', async () => {
    for (const [head, kind] of [
      ['<link rel="canonical" href="/video/' + c + '/">', 'network'],
      ['<title>安全验证</title>', 'auth'],
    ]) {
      const { sender } = await fixture(
        head + '<div class="recommend-list-v1">' + suggestion(b) + '</div>',
      );
      await expect(sender.videoSuggestions(a, [])).rejects.toMatchObject({ kind });
      expect(browser.contexts()).toHaveLength(0);
    }
  });
});
