import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { DouyinPlatform, type DouyinVerificationCheckpoint } from '../src/platforms/douyin.ts';
import * as windowVisibility from '../src/platforms/windows-browser.ts';
import { findBrowserExecutable } from '../src/platforms/bilibili-browser.ts';
const id = '7697799441646256819';
const target = { oid: id, type: 2, root: '0', parent: '0' };
// Every request is intercepted and the context is offline: no real account or public comment.
vi.setConfig({ testTimeout: 45000 });
describe.skipIf(!findBrowserExecutable())('Douyin real-browser offline boundaries', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: findBrowserExecutable(), headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  async function fixture(
    options: {
      mixedComments?: boolean;
      unscopedComments?: boolean;
      compatibilityWindow?: boolean;
      hideCompatibilityWindow?: boolean;
      coldFeed?: boolean;
      verification?: boolean;
      checkpoint?: { load(): DouyinVerificationCheckpoint | undefined; save(value?: DouyinVerificationCheckpoint): void };
      userSearch?: boolean;
      videoSearch?: 'loading' | 'ready';
      needsRefresh?: boolean;
      movingIcon?: boolean;
      delayedCommentIcon?: boolean;
      autoCollapse?: boolean;
      hiddenList?: boolean;
      thread?: boolean;
      commentPictures?: boolean;
      slowPanel?: boolean;
      navigationFailure?: boolean;
      laterThread?: boolean;
      laterCursor?: boolean;
      wrongReply?: boolean;
      delayedSelf?: boolean;
      noSlash?: boolean;
      collapsed?: boolean;
      searchPlaceholder?: boolean;
      textareaComposer?: boolean;
      images?: boolean;
      gallery?: boolean;
      embeddedGallery?: boolean;
      feed?: boolean;
      owner?: boolean;
      ownerNote?: boolean;
      emptyPanel?: 'api' | 'first';
      wrongVideo?: boolean;
      wrongText?: boolean;
      twice?: boolean;
      httpFailure?: boolean;
      uid?: string;
      ssr?: boolean;
      ssrSelf?: boolean;
      slowTargetPlayer?: boolean;
      releaseAfterTask?: boolean;
      groupListening?: boolean;
    } = {},
  ) {
    let accepted = 0;
    const navigations: string[] = [];
    let launchedHeadless: boolean | undefined;
    let launchArgs: string[] = [];
    let pageLoads = 0;
    let submitted: Record<string, string> | undefined;
    const threadHTML =
      '<div data-e2e="comment-item"><a href="https://www.douyin.com/user/MS4wLjABAAAAtest_person">路人</a><span id="tooltip_88">...</span><div class="FduGc_lz">好可爱<span class="comment-item-tag">作者赞过</span></div><span id="reply-root">回复</span><button id="expand">展开1条回复</button><div class="replyContainer" id="children"></div></div>';
    const childHTML =
      '<div data-e2e="comment-item"><a href="https://www.douyin.com/user/MS4wLjABAAAAtest_person2">路人</a><span id="tooltip_99">...</span><div class="FduGc_lz">好可爱</div><span id="reply-child">回复</span></div>';

    const adapter = new DouyinPlatform(
      'unused-profile',
      () => findBrowserExecutable()!,
      () => true,
      () => true,
      () => true,
      () => 128,
      () => options.groupListening ?? false,
      () => options.releaseAfterTask ?? false,
      () => options.compatibilityWindow ?? false,
      () => 15,
      () => options.hideCompatibilityWindow ?? false,
      options.checkpoint,
    );
    const launch = vi
      .spyOn(chromium, 'launchPersistentContext')
      .mockImplementation(async (_profile, launchOptions) => {
        launchedHeadless = launchOptions?.headless;
        launchArgs = launchOptions?.args ?? [];
        const context = await browser.newContext();
        await context.setOffline(true);
        await context.route('**/*', async (route) => {
          const path = new URL(route.request().url()).pathname;
          if (route.request().isNavigationRequest()) navigations.push(route.request().url());
          if (options.navigationFailure && route.request().isNavigationRequest())
            return route.abort('connectionreset');
          if (options.verification)
            return route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body: '<title>验证码中间页</title><body></body>',
            });
          if (
            options.coldFeed &&
            path === '/jingxuan' &&
            !new URL(route.request().url()).searchParams.has('modal_id')
          )
            return route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body: '<a href="/?recommend=1&from_nav=1">推荐</a>',
            });
          if (options.userSearch && path === '/aweme/v1/web/discover/search/')
            return route.fulfill({
              contentType: 'application/json',
              body: JSON.stringify({
                status_code: 0,
                user_list: [
                  {
                    user_info: {
                      sec_uid: 'MS4wLjABAAAAtest_owner_identity',
                      unique_id: '1234567890',
                      short_id: '1234567890',
                      nickname: '主人',
                    },
                  },
                  {
                    user_info: {
                      sec_uid: 'MS4wLjABAAAAdifferent_owner',
                      unique_id: '12345678900',
                      nickname: '同名',
                    },
                  },
                ],
              }),
            });
          if (options.videoSearch && path.startsWith('/search/')) return route.fulfill({
            contentType: 'text/html', body: options.videoSearch === 'loading' ? '<main>加载中</main>' :
              '<script>fetch("/aweme/v1/web/general/search/single/?keyword=fixture")</script>',
          });
          if (options.videoSearch && path === '/aweme/v1/web/general/search/single/') return route.fulfill({
            json: { status_code: 0, data: [{ aweme_info: { aweme_id: id, desc: 'fixture', author: { nickname: '作者' } } }] },
          });
          if (options.userSearch && path.startsWith('/search/'))
            return route.fulfill({
              contentType: 'text/html',
              body: '<p>抖音号: 12345678906.6万获赞</p><script>fetch("/aweme/v1/web/discover/search/?keyword=1234567890")</script>',
            });
          if (path === '/aweme/v1/web/user/profile/self/')
            return route.fulfill({
              contentType: 'application/json',
              body: JSON.stringify({
                status_code: 0,
                user: { uid: options.uid || '42', nickname: '测试账号' },
              }),
            });
          if (path === '/aweme/v1/web/aweme/detail/')
            return route.fulfill({
              contentType: 'application/json',
              body: JSON.stringify({
                status_code: 0,
                aweme_detail: {
                  aweme_id: id,
                  desc: '游戏创作',
                  author: { nickname: '作者' },
                  video: { duration: 10000 },
                  ...(options.gallery ? { images: [1, 2, 3].map(i => ({url_list: ['https://p3-sign.douyinpic.com/fixture-'+i+'.jpg']})) } : {}),
                },
              }),
            });
          if (path === '/aweme/v1/web/comment/list/' && options.emptyPanel === 'api')
            return route.fulfill({ json: { status_code: 0, has_more: 0, total: 0, comments: [] } });
          if (path === '/aweme/v1/web/comment/list/')
            return route.fulfill({
              contentType: 'application/json',
              body: JSON.stringify({
                status_code: 0,
                cursor: route.request().url().includes('aweme_id=123') ? 987 : 20,
                has_more: options.mixedComments ? 1 : 0,
                comments: [
                  ...(options.mixedComments ? [{ cid: '66', aweme_id: '123', text: '其他作品', user: { uid:'6', nickname:'其他' } }] : []),
                  {
                    cid: route.request().url().includes('aweme_id=123') ? '77' : '88',
                    text: '好可爱',
                    ...(options.commentPictures ? { image_list: [{ origin_url: { url_list: ['https://p3-sign.douyinpic.com/root.jpg'] } }] } : {}),
                    ...(options.thread
                      ? {
                          reply_comment: [
                            {
                              cid: '99',
                              text: '好可爱',
                              ...(options.commentPictures ? { image_list: [{ origin_url: { url_list: ['https://p3-sign.douyinpic.com/child.jpg'] } }] } : {}),
                              reply_id: '88',
                              user: {
                                uid: '9',
                                nickname: '路人',
                                sec_uid: 'MS4wLjABAAAAtest_person2',
                              },
                            },
                          ],
                        }
                      : {}),
                    user: { uid: '8', nickname: '路人', sec_uid: 'MS4wLjABAAAAtest_person' },
                  },
                ],
              }),
            });
          if (path.replace(/\/$/, '') === '/aweme/v1/web/comment/publish') {
            accepted++;
            submitted = Object.fromEntries(new URLSearchParams(route.request().postData() || ''));
            return route.fulfill({
              status: options.httpFailure ? 500 : 200,
              contentType: 'application/json',
              body: '{"status_code":0,"comment":{"cid":7697799441646256820}}',
            });
          }
          if (options.emptyPanel && path === '/jingxuan')
            return route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body: '<section data-e2e-vid="' + id + '"><button data-e2e="feed-comment-icon" onclick="this.remove()">' +
                (options.emptyPanel === 'first' ? '抢首评' : '评论') + '</button></section>' +
                (options.emptyPanel === 'api' ? '<script>fetch("/aweme/v1/web/comment/list/?aweme_id=' + id + '")</script>' : ''),
            });
          if (options.ownerNote && path.startsWith('/user/MS4w'))
            return route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body: '<link rel="canonical" href="https://www.douyin.com' + path + '"><h1>主人</h1>' +
                '<a data-e2e="user-post-item" href="/note/' + id + '?from=post" title="主人图文">主人图文</a>' +
                '<aside><a href="/note/123" title="其他推荐">其他推荐</a></aside>',
            });
          if (options.needsRefresh && path === '/jingxuan' && ++pageLoads === 1)
            return route.fulfill({
              contentType: 'text/html; charset=utf-8',
              body:
                '<section><div data-e2e="video-desc">游戏创作 <a href="https://www.douyin.com/search/game?aweme_id=' +
                id +
                '">#游戏</a></div></section><script>fetch("/aweme/v1/web/aweme/detail/")</script>',
            });
          return route.fulfill({
            contentType: 'text/html; charset=utf-8',
            body:
              options.owner && path.startsWith('/user/MS4w')
                ? '<link rel="canonical" href="https://www.douyin.com' +
                  path +
                  '"><h1>主人</h1><section data-e2e="user-post-list"><a href="/video/' +
                  id +
                  '" title="主人创作">主人创作</a></section><aside><a href="/video/123" title="其他人的推荐">其他人的推荐</a></aside>'
                : path === '/user/self'
                  ? options.delayedSelf
                    ? '<script>fetch("/aweme/v1/web/user/profile/self/");setTimeout(()=>{document.body.innerHTML="<h1>测试账号</h1><link rel=canonical href=https://www.douyin.com/user/MS4wLjABAAAAtest_owner_identity>"},250)</script>'
                    : options.ssrSelf
                      ? '<h1>测试账号</h1><link rel=canonical href=https://www.douyin.com/user/MS4wLjABAAAAtest_owner_identity>'
                      : '<script>fetch("/aweme/v1/web/user/profile/self/")</script>'
                  : (options.embeddedGallery
                      ? '<script id="RENDER_DATA" type="application/json">' +
                        encodeURIComponent(JSON.stringify({ app: { videoDetail: {
                          awemeId: id, desc: '真实页面结构', authorInfo: { nickname: '作者' },
                          images: [1, 2, 3].map(i => ({ urlList: ['https://p3-sign.douyinpic.com/fixture-' + i + '.jpg'] })),
                        } } })) + '</script>'
                      : '') + '<html><body><section><video id=placeholder style="width:10px;height:10px"></video><video id=real style="width:320px;height:180px;background:linear-gradient(red,blue)"></video><p>@作者 · 今天</p><div data-e2e="video-desc">游戏创作 <a href="https://www.douyin.com/search/game?aweme_id=' +
                    id +
                    '">#游戏</a></div></section><div data-e2e="feed-comment-icon">评论</div><div id="rows"' + (options.ssr && !options.unscopedComments ? ' data-e2e-vid="' + id + '"' : '') + '></div><section><div contenteditable="true"></div><button id="send">发送</button></section><script>' +
                    'for(const v of document.querySelectorAll("video")){let time=0;Object.defineProperties(v,{duration:{get:()=>v.id==="real"?10:2.6},readyState:{get:()=>4},seeking:{get:()=>false},currentTime:{get:()=>time,set:x=>time=x}});v.pause=()=>{};}' +
                    (options.slowTargetPlayer ? `const real=document.getElementById('real'), region=real.closest('section');
                      region.setAttribute('data-e2e-vid','${id}');
                      region.style.display='none';setTimeout(()=>region.style.display='',7400);
                      const next=document.createElement('section');next.setAttribute('data-e2e-vid','1111111111111111111');
                      next.innerHTML='<video style="width:320px;height:180px"></video>';document.body.append(next);
                      Object.defineProperty(next.firstChild,'duration',{get:()=>10});` : '') +
                    (options.images
                      ? 'document.querySelector("#real").remove();document.querySelector("#placeholder").remove();const image=document.createElement("img");image.style="width:320px;height:180px";Object.defineProperty(image,"naturalWidth",{get:()=>1080});document.querySelector("section").prepend(image);document.querySelector("section").append("图文");'
                      : '') +
                    (options.ssr || options.images || options.embeddedGallery ? '' : 'fetch("/aweme/v1/web/aweme/detail/");') +
                    'document.querySelector("[data-e2e=feed-comment-icon]").onclick=async()=>{' +
                    (options.ssr
                      ? ''
                      : 'await fetch("/aweme/v1/web/comment/list/?aweme_id=' + id + '");') +
                    'document.querySelector("#rows").innerHTML="<div data-e2e=comment-item><div class=comment-item-info-wrap><a href=https://www.douyin.com/user/MS4wLjABAAAAtest_person>路人</a><span id=tooltip_88>...</span></div><div class=FduGc_lz>好可爱</div><span>回复</span><span>展开32条回复</span></div>"};' +
                    (options.thread
                      ? 'const oldComment=document.querySelector("[data-e2e=feed-comment-icon]").onclick;document.querySelector("[data-e2e=feed-comment-icon]").onclick=async()=>{await oldComment();document.querySelector("#rows").innerHTML=' +
                        JSON.stringify(threadHTML) +
                        ';document.querySelector("#reply-root").onclick=()=>{window.replyRoot="88";window.replyParent="0";};document.querySelector("#expand").onclick=()=>{document.querySelector("#children").innerHTML=' +
                        JSON.stringify(childHTML) +
                        ';document.querySelector("#expand").remove();document.querySelector("#reply-child").onclick=()=>{window.replyRoot="88";window.replyParent="99";};};};'
                      : '') +
                    (options.mixedComments
                      ? 'const show=document.querySelector("[data-e2e=feed-comment-icon]").onclick;document.querySelector("[data-e2e=feed-comment-icon]").onclick=async()=>{await show();await fetch("/aweme/v1/web/comment/list/?aweme_id=123");for(const cid of ["77","55","44"]){const row=document.querySelector("[data-e2e=comment-item]").cloneNode(true);row.querySelector("[id^=tooltip_]").id="tooltip_"+cid;if(cid==="44")row.setAttribute("data-e2e-vid","123");document.body.append(row)}};const wanted=document.querySelector("[data-e2e=feed-comment-icon]");wanted.setAttribute("data-e2e-vid","' + id + '");const other=wanted.cloneNode(true);other.setAttribute("data-e2e-vid","123");wanted.before(other);'
                      : '') +
                    (options.slowPanel
                      ? 'const openPanel=document.querySelector("[data-e2e=feed-comment-icon]").onclick;let panelTimer;document.querySelector("[data-e2e=feed-comment-icon]").onclick=()=>{if(panelTimer){clearTimeout(panelTimer);panelTimer=undefined;return;}panelTimer=setTimeout(openPanel,4200);};'
                      : '') +
                    (options.laterThread || options.laterCursor
                      ? 'const openFirst=document.querySelector("[data-e2e=feed-comment-icon]").onclick;document.querySelector("[data-e2e=feed-comment-icon]").onclick=async()=>{await openFirst();document.querySelector("#rows").innerHTML="<div data-e2e=comment-item><a href=/user/MS4wLjABAAAAtest_person>前排</a><span id=tooltip_77></span><div class=FduGc_lz>第一页</div></div>";};window.addEventListener("wheel",()=>{document.querySelector("#rows").innerHTML=' +
                        JSON.stringify(threadHTML) +
                        ';document.querySelector("#expand").onclick=()=>{document.querySelector("#children").innerHTML=' +
                        JSON.stringify(childHTML) +
                        ';document.querySelector("#expand").remove();document.querySelector("#reply-child").onclick=()=>{window.replyRoot="88";window.replyParent="99";};};fetch("/aweme/v1/web/comment/list/?aweme_id=' +
                        id +
                        '&cursor=10");},{once:true});'
                      : '') +
                    (options.hiddenList
                      ? 'document.querySelector("#rows").innerHTML=' +
                        JSON.stringify(threadHTML) +
                        ';document.querySelector("#rows").style.display="none";const showComments=document.querySelector("[data-e2e=feed-comment-icon]").onclick;document.querySelector("[data-e2e=feed-comment-icon]").onclick=async()=>{document.querySelector("#rows").style.display="block";await showComments();};fetch("/aweme/v1/web/comment/list/?aweme_id=' +
                        id +
                        '");'
                      : '') +
                    (options.autoCollapse
                      ? 'let clicks=0;const togglePanel=document.querySelector("[data-e2e=feed-comment-icon]").onclick;document.querySelector("[data-e2e=feed-comment-icon]").onclick=async()=>{await togglePanel();document.querySelector("#rows").style.display=(++clicks===1?"none":"block");};'
                      : '') +
                    (options.movingIcon
                      ? 'const moving=document.querySelector("[data-e2e=feed-comment-icon]");moving.style.display="inline-block";let shift=0;moving.onmouseenter=()=>{moving.style.transform="translateX("+(shift+=200)+"px)";};'
                      : '') +
                    (options.collapsed
                      ? 'document.querySelector("[contenteditable]").outerHTML="<span id=activate>' +
                         (options.textareaComposer ? '说点什么…' : options.searchPlaceholder ? '留下你的评论吧' : '留下你的精彩评论吧') +
                         '</span>";document.querySelector("#activate").onclick=()=>{document.querySelector("#activate").outerHTML="' + (options.textareaComposer ? '<textarea></textarea>' : '<div contenteditable=true></div>') + '";document.querySelector("textarea,[contenteditable]").onkeydown=e=>{if(e.key==="Enter"){e.preventDefault();document.querySelector("#send").click();}};};document.querySelector("#send").parentElement.classList.add("comment-input-inner-container");document.querySelector("#send").outerHTML="<div class=commentInput-right-ct><span id=send><svg width=32 height=32><path fill=#FE2C55 d=M0,0L32,32></path></svg></span></div>";'
                      : '') +
                    (options.textareaComposer
                      ? 'const box=document.querySelector(".comment-input-inner-container");box.hidden=true;const toggle=document.querySelector("[data-e2e=feed-comment-icon]");toggle.style.cssText="position:fixed;top:20px;left:20px;z-index:2";const behind=toggle.cloneNode(true);behind.style.zIndex="1";toggle.before(behind);toggle.onclick=()=>{box.hidden=false};'
                      : '') +
                    (options.delayedCommentIcon
                      ? 'const icon=document.querySelector("[data-e2e=feed-comment-icon]");const slot=document.createComment("mount");icon.replaceWith(slot);setTimeout(()=>slot.replaceWith(icon),3500);'
                      : '') +
                    (options.feed
                      ? 'document.addEventListener("keydown",()=>{document.querySelector("[data-e2e=video-desc] a").href="https://www.douyin.com/search/game?aweme_id=7697799441646256821";document.querySelector("[data-e2e=video-desc] a").textContent="#新游戏";});'
                      : '') +
                    'document.querySelector("#send").onclick=()=>{const send=()=>fetch("/aweme/v1/web/comment/publish' +
                    (options.noSlash ? '' : '/') +
                    '",{method:"POST",body:new URLSearchParams({aweme_id:"' +
                    (options.wrongVideo ? '123' : id) +
                    '",text:(document.querySelector("textarea")?.value ?? document.querySelector("[contenteditable]").textContent)' +
                     (options.wrongText ? '+"改动"' : '') +
                     ',reply_id:(window.replyRoot||"0"),reply_to_reply_id:' +
                    (options.wrongReply ? '"100"' : '(window.replyParent||"0")') +
                    '})}).catch(()=>{});send();' +
                    (options.twice ? 'send();' : '') +
                    '};</script></body></html>',
          });
        });
        return context;
      });
    return {
      adapter,
      navigations,
      headless: () => launchedHeadless,
      launchArgs: () => launchArgs,
      accepted: () => accepted,
      submitted: () => submitted,
      current: () =>
        (adapter as any).context as import('playwright-core').BrowserContext | undefined,
      cleanup: async () => {
        await adapter.stop();
        launch.mockRestore();
      },
    };
  }
  it('wakes a bound chat once on a new row and ignores unrelated mutations', async () => {
    const page = await browser.newPage({ offline: true });
    const f = await fixture();
    try {
      await page.setContent('<div><section><div class="messageMessageBoxmessageBox">1</div></section></div>');
      const wake = vi.fn();
      Object.assign(f.adapter, { chatPage: page, keepOwnerChatWarm: () => true, onOwnerChange: wake });
      (f.adapter as any).watchOwner(page);
      await page.evaluate(() => document.querySelector('section')!.append(document.createElement('b')));
      await page.waitForTimeout(100);
      expect(wake).not.toHaveBeenCalled();
      await page.evaluate(() => document.querySelector('section')!.append(document.querySelector('section > div')!.cloneNode(true)));
      await vi.waitFor(() => expect(wake).toHaveBeenCalledTimes(1));
      expect(wake).toHaveBeenCalledWith();
    } finally { await page.close(); await f.cleanup(); }
  });
  it.each([true, false])('keeps chat responsive when a slow comment tab times out (release=%s)', async releaseAfterTask => {
    const f = await fixture({ releaseAfterTask, thread: true });
    const cancel = new AbortController();
    const adapter = f.adapter as any;
    let main: import('playwright-core').Page | undefined;
    let release!: () => void;
    const hold = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(adapter, 'commentArea').mockImplementation(async (...args: unknown[]) => {
      main = args[0] as import('playwright-core').Page;
      await main.waitForEvent('close');
    });
    const read = f.adapter.comments(target, 1, cancel.signal).catch(error => error.message);
    const chat = adapter.visit('主人私信', 4, 'https://www.douyin.com/jingxuan',
      async (tab: import('playwright-core').Page) => {
        await hold;
        return !tab.isClosed() && tab !== main && tab.context() === main?.context();
      }, undefined, false, 8000, 'chat').catch((err: Error) => err.message);
    try {
      await vi.waitFor(() => {
        expect(main).toBeTruthy();
        expect(f.adapter.activity().concurrent?.label).toBe('主人私信');
        expect((adapter.chatPage as import('playwright-core').Page)?.url()).toContain('/jingxuan');
      }, { timeout: 4000 });
      expect(chromium.launchPersistentContext).toHaveBeenCalledTimes(1);
      cancel.abort(new DOMException('deadline', 'TimeoutError'));
      expect(await read).toContain('上游等待上限');
      release();
      expect(await chat).toBe(true);
      expect(f.adapter.activity().recent.map(x => x.ok).sort()).toEqual([false, true]);
      expect(!!f.current()).toBe(!releaseAfterTask);
      expect(f.accepted()).toBe(0);
    } finally { cancel.abort(); release(); await Promise.allSettled([chat, read]); await f.cleanup(); }
  });
  it('reuses one browser for consecutive reads and keeps only timings', async () => {
    const f = await fixture({ releaseAfterTask: false, thread: true });
    try {
      await f.adapter.comments(target);
      const ctx = f.current();
      expect(ctx).toBeTruthy();
      await f.adapter.comments(target);
      expect(f.current()).toBe(ctx);
      expect(ctx!.pages()).toHaveLength(1);
      const status = f.adapter.activity();
      expect(status.recent.map(r => r.reused)).toEqual([true, false]);
      expect(status.recent.every(r => r.ok && r.label === '读取评论')).toBe(true);
      expect(JSON.stringify(status)).not.toContain(id);
      expect(f.accepted()).toBe(0);
    } finally { await f.cleanup(); }
  });
  it('never relabels another feed panel, response or cursor as comments on the requested gallery', async () => {
    const f = await fixture({ mixedComments: true, gallery: true });
    try {
      const result = await f.adapter.comments(target);
      expect(result.items.map(row => row.id)).toEqual(['88']);
      expect(result.nextCursor).toBe('20');
      await expect(f.adapter.send(
        { ...target, root: '77', parent: '77' }, '不应发出', undefined, '42',
      )).rejects.toThrow('属于其他作品');
      expect(f.accepted()).toBe(0);
    } finally { await f.cleanup(); }
  });
  it('does not infer ownership from the modal URL when DOM-only comments lack a work marker', async () => {
    const f = await fixture({ ssr: true, unscopedComments: true });
    try {
      const result = await f.adapter.comments(target);
      expect(result.items).toEqual([]);
      expect(result.reason).toContain('归属');
      expect(f.accepted()).toBe(0);
    } finally { await f.cleanup(); }
  });
  it('keeps a useful fast network failure after releasing the browser', async () => {
    const f = await fixture({ navigationFailure: true, releaseAfterTask: true });
    try {
      await expect(f.adapter.comments(target)).rejects.toThrow('ERR_CONNECTION_RESET');
      expect(f.adapter.status()).toMatchObject({
        running: false,
        lastFailure: {
          stage: '打开网页',
          waitSeconds: 15,
          reason: expect.stringContaining('ERR_CONNECTION_RESET'),
        },
      });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('records browser startup failures without exposing the local profile path', async () => {
    const f = await fixture();
    const launch = vi
      .spyOn(f.adapter as any, 'launch')
      .mockRejectedValue(new Error('ProcessSingleton: C:/private/user/profile'));
    try {
      await expect(f.adapter.comments(target)).rejects.toThrow('登录资料正在被另一个浏览器占用');
      const state = f.adapter.status();
      expect((state as any).lastFailure.stage).toBe('启动浏览器');
      expect(JSON.stringify(state)).not.toContain('C:/private');
      expect(f.accepted()).toBe(0);
    } finally {
      launch.mockRestore();
      await f.cleanup();
    }
  });
  it('does not replace an immediate pre-submit network cause with a suggestion to increase waiting', async () => {
    const f = await fixture({ navigationFailure: true, releaseAfterTask: true });
    try {
      await expect(f.adapter.send(target, '你好', undefined, '42')).rejects.toThrow(
        'ERR_CONNECTION_RESET',
      );
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('distinguishes a caller deadline from manual cancellation', async () => {
    const f = await fixture();
    try {
      const signal = AbortSignal.abort(new DOMException('deadline', 'TimeoutError'));
      await expect(f.adapter.comments(target, 1, signal)).rejects.toThrow('等待上限');
      expect(f.adapter.status().lastFailure?.reason).not.toContain('上游取消');
      expect(f.accepted()).toBe(0);
    } finally { await f.cleanup(); }
  });
  it('records a caller cancellation without launching a browser or calling it a page timeout', async () => {
    const f = await fixture();
    try {
      await expect(f.adapter.comments(target, 1, AbortSignal.abort())).rejects.toThrow('上游取消');
      expect(f.headless()).toBeUndefined();
      expect(f.adapter.status().lastFailure?.reason).toContain('不是网页加载等待时间到期');
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('preserves the last failed navigation after the next successful read', async () => {
    const f = await fixture();
    const navigation = vi
      .spyOn(f.adapter as any, 'launch')
      .mockRejectedValueOnce(
        new Error('net::ERR_CONNECTION_RESET at https://private.invalid/?token=hidden'),
      );
    try {
      await expect(f.adapter.comments(target)).rejects.toThrow('ERR_CONNECTION_RESET');
      const failure = f.adapter.status().lastFailure;
      await f.adapter.comments(target);
      expect(f.adapter.status().lastFailure).toEqual(failure);
      expect(JSON.stringify(f.adapter.status())).not.toContain('token=hidden');
      expect(f.accepted()).toBe(0);
    } finally {
      navigation.mockRestore();
      await f.cleanup();
    }
  });
  it('waits for a slow panel without toggling it shut during loading', async () => {
    const f = await fixture({ slowPanel: true, thread: true, ssr: true });
    try {
      const result = await f.adapter.comments(target);
      expect(result.items.some((c) => c.id === '88')).toBe(true);
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  }, 22000);
  it('finds the requested older root and child by scrolling the official list', async () => {
    const f = await fixture({ laterThread: true, thread: true, ssr: true });
    try {
      const result = await f.adapter.comments({ ...target, root: '88', parent: '99' });
      expect(result.root?.id).toBe('88');
      expect(result.items.some((c) => c.id === '99')).toBe(true);
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  }, 22000);
  it('reaches a requested cursor even when the caller has not incremented page', async () => {
    const f = await fixture({ laterCursor: true, ssr: true });
    try {
      const result = await f.adapter.comments(target, 1, undefined, '10');
      expect(result.reason).not.toContain('尚未到达');
      expect(result.items.some((c) => c.id === '88')).toBe(true);
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  }, 22000);
  it('keeps ordinary browsing hidden but explicitly opens a visible login window', async () => {
    const f = await fixture();
    try {
      await f.adapter.video(id);
      expect(f.headless()).toBe(true);
      expect(f.launchArgs()).not.toContain('--start-minimized');
      await f.adapter.openLogin();
      expect(f.headless()).toBe(false);
      await f.adapter.closeLogin();
      await f.adapter.video(id);
      expect(f.headless()).toBe(true);
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('resolves an exact Douyin handle from the official user search response even when DOM numbers are joined', async () => {
    const f = await fixture({ userSearch: true });
    try {
      expect(await f.adapter.resolveCreator('1234567890')).toEqual({
        id: 'MS4wLjABAAAAtest_owner_identity',
        name: '主人',
      });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('exposes embedded API reply previews with their actual root before expansion', async () => {
    const f = await fixture({ thread: true });
    try {
      expect((await f.adapter.comments(target, 1)).items[0]).toMatchObject({
        id: '88',
        replies: [{ id: '99', target: { ...target, root: '88', parent: '99' } }],
      });
    } finally {
      await f.cleanup();
    }
  });
  it('recovers an initially unmounted comment panel with one read-only refresh', async () => {
    const f = await fixture({ needsRefresh: true, thread: true, ssr: true });
    try {
      const result = await f.adapter.comments({ ...target, root: '88', parent: '99' }, 1);
      expect(result.items).toContainEqual(
        expect.objectContaining({ id: '99', target: { ...target, root: '88', parent: '99' } }),
      );
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  }, 25000);
  it('classifies a detached reply control before send as not submitted', async () => {
    const f = await fixture({ thread: true, ssr: true });
    const action = vi.spyOn(f.adapter as any, 'ownAction').mockRejectedValue(new Error('detached'));
    try {
      await expect(
        f.adapter.send({ ...target, root: '88', parent: '99' }, '这个细节很可爱', undefined, '42'),
      ).rejects.toMatchObject({
        kind: 'rejected',
        message: expect.stringContaining('尚未点击发送'),
      });
      expect(f.accepted()).toBe(0);
    } finally {
      action.mockRestore();
      await f.cleanup();
    }
  });
  it('uses only the root own reply button after nested children are shown', async () => {
    const f = await fixture({ thread: true, ssr: true });
    try {
      expect(
        await f.adapter.send(
          { ...target, root: '88', parent: '88' },
          '喜欢这个细节',
          undefined,
          '42',
        ),
      ).toMatchObject({ receiptId: '7697799441646256820' });
      expect(f.submitted()).toMatchObject({ reply_id: '88', reply_to_reply_id: '0' });
    } finally {
      await f.cleanup();
    }
  });
  it('opens a hidden comment panel even when comment data and hidden rows were prefetched', async () => {
    const f = await fixture({ thread: true, hiddenList: true });
    try {
      expect(
        await f.adapter.send(
          { ...target, root: '88', parent: '99' },
          '这个细节很可爱',
          undefined,
          '42',
        ),
      ).toMatchObject({ receiptId: '7697799441646256820' });
      expect(f.accepted()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it('recovers when the first click races the official panel auto-opening and closes it', async () => {
    const f = await fixture({ thread: true, hiddenList: true, autoCollapse: true });
    try {
      expect(
        await f.adapter.send(
          { ...target, root: '88', parent: '99' },
          '这个细节很可爱',
          undefined,
          '42',
        ),
      ).toMatchObject({ receiptId: '7697799441646256820' });
      expect(f.accepted()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it('opens a comment entry mounted after the work details without reloading the work', async () => {
    const f = await fixture({ delayedCommentIcon: true, thread: true });
    try {
      const page = await f.adapter.comments(target, 1);
      expect(page.items.some(row => row.id === '88')).toBe(true);
      expect(f.navigations.filter(url => url.includes('modal_id='))).toHaveLength(1);
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('checks sender identity without navigating away from the already prepared thread page', async () => {
    const f = await fixture({ thread: true, ssr: true });
    try {
      await f.adapter.comments({ ...target, root: '88', parent: '88' }, 1);
      const current = (f.adapter as any).context.pages()[0];
      let resets = 0;
      current.on('framenavigated', (frame: any) => {
        if (frame === current.mainFrame() && new URL(frame.url()).pathname === '/user/self')
          resets++;
      });
      await f.adapter.send(
        { ...target, root: '88', parent: '99' },
        '这个细节很可爱',
        undefined,
        '42',
      );
      expect(resets).toBe(0);
      expect(f.accepted()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it('opens comments when hover moves the official comment icon away from the mouse target', async () => {
    const f = await fixture({ thread: true, hiddenList: true, movingIcon: true });
    try {
      expect(
        await f.adapter.send(
          { ...target, root: '88', parent: '99' },
          '这个细节很可爱',
          undefined,
          '42',
        ),
      ).toMatchObject({ receiptId: '7697799441646256820' });
    } finally {
      await f.cleanup();
    }
  });
  it('keeps DOM-only replies inside their actual root and excludes author-like badges from text', async () => {
    const f = await fixture({ thread: true, ssr: true });
    try {
      const page = await f.adapter.comments({ ...target, root: '88', parent: '88' }, 1);
      expect(page.root).toMatchObject({ id: '88', text: '好可爱' });
      expect(page.items).toContainEqual(
        expect.objectContaining({
          id: '99',
          authorId: 'MS4wLjABAAAAtest_person2',
          target: { ...target, root: '88', parent: '99' },
        }),
      );
    } finally {
      await f.cleanup();
    }
  });
  it('replies to an exact child even when parent and child have identical names and text', async () => {
    const f = await fixture({ thread: true, ssr: true });
    try {
      expect(
        await f.adapter.send(
          { ...target, root: '88', parent: '99' },
          '这个细节很可爱',
          undefined,
          '42',
        ),
      ).toMatchObject({ receiptId: '7697799441646256820' });
      expect(f.accepted()).toBe(1);
      expect(f.submitted()).toMatchObject({ reply_id: '88', reply_to_reply_id: '99' });
    } finally {
      await f.cleanup();
    }
  });
  it('blocks a reply that the page tries to address to another child', async () => {
    const f = await fixture({ thread: true, ssr: true, wrongReply: true });
    try {
      await expect(
        f.adapter.send({ ...target, root: '88', parent: '99' }, '这个细节很可爱', undefined, '42'),
      ).rejects.toMatchObject({ kind: 'rejected' });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('waits for a stable own-profile identity after a transient numeric API response', async () => {
    const f = await fixture({ delayedSelf: true });
    try {
      expect(
        await f.adapter.send(
          target,
          '这个细节很可爱',
          undefined,
          'MS4wLjABAAAAtest_owner_identity',
        ),
      ).toMatchObject({ receiptId: '7697799441646256820' });
    } finally {
      await f.cleanup();
    }
  });
  it('recognizes an authenticated server-rendered own profile without a profile API request', async () => {
    const f = await fixture({ ssrSelf: true });
    try {
      expect(await f.adapter.account()).toEqual({
        id: 'MS4wLjABAAAAtest_owner_identity',
        name: '测试账号',
      });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('reads only matched public details and preserves exact comment identifiers', async () => {
    const f = await fixture();
    try {
      expect(await f.adapter.video(id)).toMatchObject({
        id,
        title: expect.stringContaining('游戏创作'),
      });
      expect(await f.adapter.comments(target, 1)).toMatchObject({
        items: [{ id: '88', authorId: 'MS4wLjABAAAAtest_person', target: { oid: id, type: 2 } }],
      });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('reads only the selected Douyin comment pictures after identifying the rendered thread', async () => {
    const f = await fixture({ thread: true, commentPictures: true });
    const requests: string[] = [];
    const fetchImage = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      requests.push(String(url));
      expect(init?.credentials).toBe('omit');
      expect(init?.redirect).toBe('error');
      return new Response(Uint8Array.from([255, 216, 255, 217]), { headers: { 'content-type': 'image/jpeg' } });
    });
    try {
      const exact = { ...target, root: '88', parent: '99' };
      const result = await f.adapter.comments(exact);
      expect(result.items).toContainEqual(expect.objectContaining({ id: '99', imageCount: 1 }));
      expect((await f.adapter.commentImages(exact, 12)).map(frame => frame.atSec)).toEqual([1]);
      expect(requests).toEqual(['https://p3-sign.douyinpic.com/child.jpg']);
      expect(f.accepted()).toBe(0);
    } finally {
      fetchImage.mockRestore();
      await f.cleanup();
    }
  });
  it('waits for a slow target video and ignores a visible preloaded player of equal duration', async () => {
    const f = await fixture({ ssr: true, slowTargetPlayer: true });
    try {
      const video = { id, url: 'https://www.douyin.com/video/' + id, durationSec: 10 } as Parameters<DouyinPlatform['frames']>[0];
      const frames = await f.adapter.frames(video, [2, 8]);
      expect(frames.map(item => item.atSec)).toEqual([2, 8]);
      expect(frames.every(item => item.bytes.length > 1000)).toBe(true);
      await expect(f.adapter.frames({ ...video, durationSec: 30 }, [2])).rejects.toThrow('初读 30 秒，本次 10 秒');
      expect(f.accepted()).toBe(0);
    } finally { await f.cleanup(); }
  });
  it('reads server-rendered facts and exact comment text without a detail or comment API response', async () => {
    const f = await fixture({ ssr: true });
    try {
      const video = await f.adapter.video(id);
      expect(video.title).toBe('游戏创作 #游戏');
      const result = await f.adapter.comments(target, 1);
      expect(result.items).toContainEqual(
        expect.objectContaining({ id: '88', text: '好可爱', authorId: 'MS4wLjABAAAAtest_person' }),
      );
      expect(result.items[0].text).not.toContain('展开');
      const frames = await f.adapter.frames(video, [3]);
      expect(frames[0].atSec).toBe(3);
      expect(frames[0].bytes.length).toBeGreaterThan(1000);
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it.each(['detail API', 'embedded page data'])('reads the requested later images from verified %s', async (source) => {
    const f = await fixture({ gallery: source === 'detail API', embeddedGallery: source === 'embedded page data' });
    const imagePage = await browser.newPage();
    let fetchImage: { mockRestore(): void } | undefined;
    try {
      const data = await imagePage.evaluate(() => {
        const canvas = document.createElement('canvas');
        canvas.width = 320; canvas.height = 240;
        const ctx = canvas.getContext('2d')!;
        ctx.fillStyle = '#66ccff';
        ctx.fillRect(0, 0, 320, 240);
        return canvas.toDataURL('image/jpeg').split(',')[1];
      });
      const requested: string[] = [];
      fetchImage = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
        requested.push(String(url));
        return new Response(Uint8Array.from(Buffer.from(data, 'base64')), { headers: {'content-type':'image/jpeg'} });
      });
      const video = await f.adapter.video('https://www.douyin.com/note/' + id);
      expect(video).toMatchObject({ kind: 'images', imageCount: 3, durationSec: 0 });
      if (source === 'embedded page data') {
        expect(await f.adapter.video(id)).toMatchObject({ id, kind: 'images', imageCount: 3 });
        expect(await f.adapter.video('https://www.douyin.com/video/' + id)).toMatchObject({ id, kind: 'images', imageCount: 3 });
      }
      const images = await f.adapter.gallery(video, [2, 3]);
      expect(images.map(image => image.atSec)).toEqual([2, 3]);
      expect(images.every(image => image.bytes[0] === 255 && image.bytes[1] === 216)).toBe(true);
      expect(requested.map(url => new URL(url).pathname)).toEqual(['/fixture-2.jpg','/fixture-3.jpg']);
      expect(f.accepted()).toBe(0);
    } finally {
      fetchImage?.mockRestore();
      await imagePage.close();
      await f.cleanup();
    }
  });
  it('recognizes a real image post without requiring a video player or inventing audio duration', async () => {
    const f = await fixture({ images: true });
    try {
      expect(await f.adapter.video(id)).toMatchObject({
        id,
        kind: 'images',
        durationSec: 0,
        title: expect.stringContaining('游戏创作'),
      });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('advances a real visible player and never invents a new feed id from prefetched records', async () => {
    const f = await fixture({ feed: true });
    try {
      expect((await f.adapter.nextVideo([])).id).toBe(id);
      expect((await f.adapter.nextVideo([id])).id).toBe('7697799441646256821');
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it.each(['api','first'] as const)('finishes first-page empty comment reads without a reload (%s)', async emptyPanel => {
    const f = await fixture({ emptyPanel });
    try {
      const result = await f.adapter.comments(target, 1, AbortSignal.timeout(8000));
      expect(result.items).toEqual([]);
      expect(result.reason).toContain(emptyPanel === 'api' ? '空评论列表' : '抢首评');
      expect(f.navigations.filter(url => url.includes('modal_id='))).toHaveLength(1);
      expect(await f.current()!.pages()[0].locator('[data-e2e="feed-comment-icon"]').count()).toBe(1);
      expect(f.accepted()).toBe(0);
    } finally { await f.cleanup(); }
  });
  it('reads a scoped creator note without waiting for unrelated pending response bodies', async () => {
    const f = await fixture({ ownerNote: true });
    const adapter = f.adapter as any;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const dismiss = adapter.dismiss.bind(adapter);
    vi.spyOn(adapter, 'dismiss').mockImplementation(async (...args: unknown[]) => {
      const p = args[0] as import('playwright-core').Page;
      await dismiss(p);
      const data = adapter.pageData.get(p);
      data.pending.add(pending);
      await p.evaluate(() => {
        const a = document.querySelector('a')!;
        a.remove();
        setTimeout(() => document.body.append(a), 300);
      });
    });
    try {
      const result = await f.adapter.creatorVideos('MS4wLjABAAAAtest_owner_identity', 12, AbortSignal.timeout(8000));
      expect(result.items.map(i => i.url)).toEqual(['https://www.douyin.com/note/' + id]);
      expect(f.accepted()).toBe(0);
    } finally { release(); await f.cleanup(); }
  });
  it('reads only works from the exact canonical creator page', async () => {
    const f = await fixture({ owner: true });
    try {
      const settle = vi.spyOn(f.adapter as any, 'settle');
      const result = await f.adapter.creatorVideos('MS4wLjABAAAAtest_owner_identity', 12);
      expect(settle.mock.calls.at(-1)?.[3]).toBe(15000);
      expect(result.items).toHaveLength(1);
      expect(result.items[0]).toMatchObject({
        aid: id,
        ownerId: 'MS4wLjABAAAAtest_owner_identity',
        title: '主人创作',
      });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it.each(['original', 'short', 'textarea'])('activates the comment editor (%s) and clicks its scoped send icon', async variant => {
    const f = await fixture({ collapsed: true, searchPlaceholder: variant === 'short', textareaComposer: variant === 'textarea' });
    try {
      expect(await f.adapter.send(target, '这个细节好可爱', undefined, '42')).toMatchObject({
        receiptId: '7697799441646256820',
      });
      expect(f.accepted()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it('tracks submissions without a trailing slash and still prevents a duplicate', async () => {
    const f = await fixture({ noSlash: true, twice: true });
    try {
      expect(await f.adapter.send(target, '同一条评论', undefined, '42')).toMatchObject({
        receiptId: '7697799441646256820',
      });
      expect(f.accepted()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it('accepts one exact webpage submission and blocks an automatic duplicate', async () => {
    const f = await fixture({ twice: true });
    try {
      expect(await f.adapter.send(target, '这个细节好可爱', undefined, '42')).toEqual({
        receiptId: '7697799441646256820',
        transport: 'browser',
      });
      expect(f.accepted()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it.each([
    [{ wrongVideo: true }, '作品编号'],
    [{ wrongText: true }, '评论正文'],
  ] as const)('blocks a mismatched request and identifies the field (%j, %s)', async (options, field) => {
    const f = await fixture(options);
    try {
      await expect(f.adapter.send(target, '测试', undefined, '42')).rejects.toMatchObject({
        kind: 'rejected',
        message: expect.stringContaining(field),
      });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('refuses a changed account before touching the comment form', async () => {
    const f = await fixture({ uid: '43' });
    try {
      await expect(f.adapter.send(target, '测试', undefined, '42')).rejects.toMatchObject({
        kind: 'auth',
      });
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('keeps a submission with an HTTP failure ambiguous rather than safe to retry', async () => {
    const f = await fixture({ httpFailure: true });
    try {
      await expect(f.adapter.send(target, '测试', undefined, '42')).rejects.toMatchObject({
        kind: 'network',
        message: expect.stringContaining('结果不明'),
      });
      expect(f.adapter.status().lastFailure?.stage).toBe('等待发送回执');
      expect(f.accepted()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it('releases the entire background after sending, including when group polling is enabled', async () => {
    const f = await fixture({
      thread: true,
      ssr: true,
      releaseAfterTask: true,
      groupListening: true,
    });
    try {
      const result = await f.adapter.send(
        { ...target, root: '88', parent: '99' },
        '喜欢这个细节',
        undefined,
        '42',
      );
      expect(result.receiptId).toBe('7697799441646256820');
      expect(Boolean(f.current())).toBe(false);
      expect(f.accepted()).toBe(1);
      await f.adapter.video(id);
      expect(Boolean(f.current())).toBe(false);
    } finally {
      await f.cleanup();
    }
  });
  it('starts a clean send page instead of inheriting a failed draft and its missing reply control', async () => {
    const f = await fixture({ thread: true, ssr: true });
    try {
      await f.adapter.comments({ ...target, root: '88', parent: '99' }, 1);
      const old = f.current()!.pages()[0];
      await old.evaluate(() => {
        document.querySelector('#reply-child')?.remove();
        document.querySelector('[contenteditable]')!.textContent = '遗留草稿';
      });
      const result = await f.adapter.send(
        { ...target, root: '88', parent: '99' },
        '新的回复',
        undefined,
        '42',
      );
      expect(result.receiptId).toBe('7697799441646256820');
      expect(f.submitted()).toMatchObject({
        text: '新的回复',
        reply_id: '88',
        reply_to_reply_id: '99',
      });
      expect(f.accepted()).toBe(1);
    } finally {
      await f.cleanup();
    }
  });
  it('recovers one missing UI reply action before submitting, without duplicating the POST', async () => {
    const f = await fixture({ thread: true, ssr: true, releaseAfterTask: true });
    const adapter = f.adapter as any,
      original = adapter.ownAction.bind(adapter);
    let missing = true;
    const action = vi.spyOn(adapter, 'ownAction').mockImplementation(async (row, id, name) => {
      if (name === '回复' && missing) {
        missing = false;
        return undefined;
      }
      return original(row, id, name);
    });
    try {
      expect(
        (
          await f.adapter.send(
            { ...target, root: '88', parent: '99' },
            '恢复后的回复',
            undefined,
            '42',
          )
        ).receiptId,
      ).toBe('7697799441646256820');
      expect(f.accepted()).toBe(1);
      expect(Boolean(f.current())).toBe(false);
    } finally {
      action.mockRestore();
      await f.cleanup();
    }
  });
  it('initializes recommendations from the official entry in a cold background context', async () => {
    const f = await fixture({ coldFeed: true, feed: true });
    try {
      expect((await f.adapter.nextVideo([])).id).toBe(id);
      expect(new URL(f.navigations[0]).pathname).toBe('/jingxuan');
      expect(f.navigations.some((url) => new URL(url).searchParams.get('from_nav') === '1')).toBe(
        true,
      );
      expect(f.headless()).toBe(true);
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('clears the persisted search challenge only after the original query returns a video', async () => {
    let saved: DouyinVerificationCheckpoint | undefined;
    const options = { verification: true, videoSearch: 'loading' as 'loading' | 'ready',
      checkpoint: { load: () => saved, save: (v?: DouyinVerificationCheckpoint) => { saved = v; } } };
    const f = await fixture(options);
    try {
      await expect(f.adapter.search('fixture')).rejects.toThrow('人工验证');
      options.verification = false;
      f.adapter.resumeVerificationChecks();
      await expect(f.adapter.checkPendingVideoSearch()).rejects.toThrow('原搜索页');
      expect(saved?.verification.paused).toBe(true);
      options.videoSearch = 'ready';
      await expect(f.adapter.checkPendingVideoSearch()).resolves.toBe(true);
      expect(saved).toBeUndefined();
      expect(f.accepted()).toBe(0);
    } finally { await f.cleanup(); }
  }, 18000);
  it('reserves one owner notice across retries and restarts until a successful read clears the challenge', async () => {
    let saved: DouyinVerificationCheckpoint | undefined;
    const options = { verification: true, feed: true,
      checkpoint: { load: () => saved, save: (v?: DouyinVerificationCheckpoint) => { saved = v; } } };
    const first = await fixture(options);
    try {
      expect(first.adapter.claimVerificationNotice()).toBe(false);
      await expect(first.adapter.nextVideo([])).rejects.toThrow('人工验证');
      expect(first.adapter.claimVerificationNotice(true)).toBe(true);
      expect(first.adapter.claimVerificationNotice(true)).toBe(true);
      expect(first.adapter.claimVerificationNotice()).toBe(true);
      expect(first.adapter.claimVerificationNotice()).toBe(false);
    } finally { await first.cleanup(); }
    const f = await fixture(options);
    try {
      f.adapter.reset();
      expect(f.adapter.claimVerificationNotice()).toBe(false);
      f.adapter.resumeVerificationChecks();
      await expect(f.adapter.nextVideo([])).rejects.toThrow('人工验证');
      expect(f.adapter.claimVerificationNotice()).toBe(false);
      options.verification = false;
      f.adapter.resumeVerificationChecks();
      await f.adapter.nextVideo([]);
      expect(saved).toBeUndefined();
      options.verification = true;
      await expect(f.adapter.video(id)).rejects.toThrow('人工验证');
      expect(f.adapter.claimVerificationNotice()).toBe(true);
    } finally { await f.cleanup(); }
  }, 20000);
  it('keeps a blocked search paused across a restart and opens only its original page for the user', async () => {
    let saved: DouyinVerificationCheckpoint | undefined;
    const checkpoint = { load: () => saved, save: (value?: DouyinVerificationCheckpoint) => { saved = value; } };
    const original = await fixture({ verification: true, checkpoint });
    const phrase = '挤塑板 刻 石头 墙';
    try {
      await expect(original.adapter.search(phrase)).rejects.toThrow('人工验证');
      expect(saved?.url).toBe('https://www.douyin.com/search/' + encodeURIComponent(phrase) + '?type=video');
      expect(saved?.verification.paused).toBe(true);
    } finally {
      await original.cleanup();
    }
    const restarted = await fixture({ verification: true, checkpoint });
    try {
      restarted.adapter.reset();
      expect(restarted.adapter.status().verification?.paused).toBe(true);
      await expect(restarted.adapter.search(phrase)).rejects.toThrow('等待处理');
      expect(restarted.navigations).toEqual([]);
      await restarted.adapter.openLogin();
      expect(restarted.navigations).toContain(saved?.url);
      expect(restarted.adapter.status().verification?.paused).toBe(true);
    } finally {
      await restarted.cleanup();
    }
  });

  it('brings an existing manual window back without reloading its current page', async () => {
    const f = await fixture();
    try {
      await f.adapter.openLogin();
      const page = f.current()!.pages()[0];
      const bringToFront = vi.spyOn(page, 'bringToFront');
      const count = f.navigations.length;
      await f.adapter.openLogin();
      expect(bringToFront).toHaveBeenCalledTimes(1);
      expect(f.navigations).toHaveLength(count);
    } finally {
      await f.cleanup();
    }
  });

  it('keeps a manual window after navigation fails and retries in the same window', async () => {
    const options = { navigationFailure: true };
    const f = await fixture(options);
    try {
      await expect(f.adapter.openLogin()).resolves.toMatchObject({ detail: expect.stringContaining('窗口已打开') });
      const context = f.current();
      expect(context).toBeDefined();
      expect(f.adapter.status()).toMatchObject({ loginOpen: true, loginNavigationFailed: true });
      options.navigationFailure = false;
      await f.adapter.openLogin();
      expect(f.current()).toBe(context);
      expect(f.adapter.status().loginNavigationFailed).toBe(false);
      expect(f.current()!.pages()[0].url()).toBe('https://www.douyin.com/jingxuan');
    } finally {
      await f.cleanup();
    }
  });

  it('remembers the blocked work, pauses unattended retries and opens that work for manual verification', async () => {
    const options = { verification: true, releaseAfterTask: true };
    const f = await fixture(options);
    try {
      await expect(f.adapter.video(id)).rejects.toThrow('人工验证');
      expect(f.adapter.status().verification).toMatchObject({
        pageTitle: '验证码中间页',
        browserMode: 'windowless',
      });
      const count = f.navigations.length;
      await expect(f.adapter.nextVideo([])).rejects.toThrow('等待处理');
      expect(f.navigations).toHaveLength(count);
      await f.adapter.openLogin();
      expect(f.navigations.at(-1)).toBe('https://www.douyin.com/jingxuan?modal_id=' + id);
      expect(f.headless()).toBe(false);
      expect(f.accepted()).toBe(0);
      await f.adapter.closeLogin();
      options.verification = false;
      f.adapter.resumeVerificationChecks();
      await f.adapter.video(id);
      expect(f.adapter.status().verification).toBeUndefined();
      expect(f.current()).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });
  it('does not claim verification recovered just because the account check succeeded', async () => {
    const options = { verification: true, releaseAfterTask: true, ssrSelf: true };
    const f = await fixture(options);
    try {
      await expect(f.adapter.video(id)).rejects.toThrow('人工验证');
      options.verification = false;
      f.adapter.resumeVerificationChecks();
      await f.adapter.account();
      expect(f.adapter.status().verification).toBeDefined();
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it('recognizes explicit verification without calling it a logged-out account or waiting through feed retries', async () => {
    const f = await fixture({ verification: true });
    try {
      await expect(f.adapter.nextVideo([], AbortSignal.timeout(1500))).rejects.toThrow('人工验证');
      expect(f.accepted()).toBe(0);
    } finally {
      await f.cleanup();
    }
  });
  it.skipIf(process.platform !== 'win32')(
    'keeps compatible Windows background windows offscreen and explicitly restores a visible login',
    async () => {
      const f = await fixture({ compatibilityWindow: true });
      try {
        await f.adapter.video(id);
        expect(f.headless()).toBe(false);
        expect(f.launchArgs()).toContain('--window-position=-32000,-32000');
        expect(f.launchArgs()).toContain('--disable-background-timer-throttling');
        await f.adapter.openLogin();
        expect(f.headless()).toBe(false);
        expect(f.launchArgs()).not.toContain('--window-position=-32000,-32000');
        expect(f.launchArgs()).toContain('--window-position=100,100');
      } finally {
        await f.cleanup();
      }
    },
  );
  it.skipIf(process.platform !== 'win32')(
    'hides compatible work only and never hides an explicit login; native failure falls back',
    async () => {
      const f = await fixture({
        compatibilityWindow: true,
        hideCompatibilityWindow: true,
        releaseAfterTask: true,
      });
      const hide = vi
        .spyOn(windowVisibility, 'hideOwnedBrowserWindows')
        .mockResolvedValue({ windows: 1, onScreen: 0, taskbar: 0 });
      try {
        await f.adapter.video(id);
        expect(hide).toHaveBeenCalled();
        expect(f.adapter.status().windowHiding.state).toBe('hidden');
        const calls = hide.mock.calls.length;
        await f.adapter.openLogin();
        expect(hide.mock.calls.length).toBe(calls);
        expect(f.headless()).toBe(false);
        await f.adapter.closeLogin();
        hide.mockRejectedValueOnce(new Error('native failure private path'));
        await f.adapter.video(id);
        expect(f.adapter.status().windowHiding.state).toBe('failed');
        expect(JSON.stringify(f.adapter.status())).not.toContain('private path');
        expect(f.current()).toBeUndefined();
        expect(f.accepted()).toBe(0);
      } finally {
        hide.mockRestore();
        await f.cleanup();
      }
    },
  );
  it('bootstraps the official entry again after releasing a recommendation browser', async () => {
    const f = await fixture({ coldFeed: true, feed: true, releaseAfterTask: true });
    try {
      expect((await f.adapter.nextVideo([])).id).toBe(id);
      expect((await f.adapter.nextVideo([id])).id).toBe('7697799441646256821');
      expect(f.navigations.filter((url) => new URL(url).pathname === '/jingxuan')).toHaveLength(2);
      expect(f.current()).toBeUndefined();
    } finally {
      await f.cleanup();
    }
  });
});
