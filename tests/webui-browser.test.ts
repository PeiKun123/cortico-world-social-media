import { SOCIALMEDIA_DEFAULTS } from '../src/config.ts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { chromium, type Browser } from 'playwright-core';
import { findBrowserExecutable } from '../src/platforms/bilibili-browser.ts';
const ui = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).cortico;
describe.skipIf(!findBrowserExecutable())('timeline in a real browser', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: findBrowserExecutable(), headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  async function fixture(width: number, settings = false) {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    await page.context().setOffline(true);
    const outbox = Array.from({ length: 12 }, (_, i) => ({
      id: 'post-' + i,
      platform: 'bilibili',
      accountId: '42',
      text: '一个值得认真回应的小细节。'.repeat(12),
      target: { oid: String(90 + i), type: 1, root: '0', parent: '0' },
      createdAt: new Date(1700000000000 + i * 1000).toISOString(),
      status: 'sent',
      receiptId: String(700 + i),
      visibility: { status: 'public', checkedAt: '2026-01-01', detail: '已核验' },
    }));
    const data = {
      config: structuredClone(SOCIALMEDIA_DEFAULTS),
      resources: {
        todayCalls: 2,
        maxDailyVisualCalls: 20,
        publishedBytes: 1024,
        maxPublishedBytes: 536870912,
        cacheBytes: 1024,
        cacheEntries: 1,
        cacheDays: 7,
        history: { count: 1, sent: 1, bytes: 16384, recent: 12, maxArchiveBytes: 536870912 },
      },
      credentialSaved: true,
      pending: 0,
      unknown: 0,
      platforms: [],
      inbox: [],
      outbox,
      videos: outbox.map((r, i) => ({
        aid: r.target.oid,
        title: '关于小细节的开发日志 ' + i,
        id: 'av' + r.target.oid,
        url: 'https://www.bilibili.com/video/av' + r.target.oid + '/',
        updatedAt: '',
      })),
    };
    await page.route('**/*', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/webui.js')
        return route.fulfill({
          contentType: 'application/javascript',
          body: readFileSync(new URL('../' + ui.webUiClient, import.meta.url), 'utf8'),
        });
      if (path === '/style.css')
        return route.fulfill({
          contentType: 'text/css',
          body: readFileSync(new URL('../' + ui.webUiStyle, import.meta.url), 'utf8'),
        });
      return route.fulfill({
        contentType: 'text/html',
        body:
          '<html><head><meta charset="utf-8"><link rel="stylesheet" href="/style.css"><style>body{margin:0;overflow:hidden;background:#151515;color:#e8e2dc;font:14px sans-serif;color-scheme:dark}#host{height:100dvh;overflow:auto;padding:28px}</style></head><body><div id="host"><main id="root"></main></div><script type="module">import{mount,mountSettings}from"/webui.js";window.testState=' +
          JSON.stringify(data) +
          ';window.calls=[];window.refreshers=[];' +
          (settings ? 'mountSettings' : 'mount') +
          '({root:document.getElementById("root"),signal:new AbortController().signal,invoke:async(method,args)=>{window.calls.push(method);if(method==="biliFeedCheck")return{id:"BV1234567890",detail:"首页推荐已读通"};if(method==="biliSuggestionsCheck")return window.suggestions(args[0]);if(method==="settings")window.savedSettings=args[0];if(method==="expressionList"){const rows=window.testState.practiceRows??[];const p=args[1]??1;return{settings:window.testState.config.experiments??{},samples:[],practicePage:p,practicePages:Math.max(1,Math.ceil(rows.length/3)),practiceTotal:rows.length,practices:rows.slice((p-1)*3,p*3),handbook:[]};}if(method==="expressionTiebaLatest")return{forum:args[1],items:[{title:"吧内正帖",url:"https://tieba.baidu.com/p/104",replies:3}]};if(method==="expressionReadPost")return{title:"吧内正帖",url:args[1],text:"正帖正文",comments:["最新一条"],latestReplies:true,detail:""};if(method==="clearMediaCache")return{removed:1};if(method==="history")return{items:[{...window.testState.outbox[0],id:"archived-old",text:"归档里的原话",target:{oid:"11",type:1,root:"0",parent:"0"}}]};return structuredClone(window.testState)},setConfig:async()=>"",interval:fn=>{window.refreshers.push(fn);return{dispose(){}}}});</script></body></html>',
      });
    });
    await page.goto('http://socialmedia.test/');
    if (settings) await page.getByRole('button', { name: '画面设置', exact: true }).waitFor();
    else await page.locator('.sm-video').first().waitFor();
    return page;
  }
  it('checks an exact Bilibili receipt without publishing again', async () => {
    const page = await fixture(700);
    try {
      const work = page.locator('.sm-video').first();
      await work.locator('summary').first().click();
      await work.locator('.sm-receipt summary').first().click();
      const recheck = work.getByRole('button', { name: '复查公开状态' }).first();
      expect(await recheck.getAttribute('title')).toContain('不会重新发送');
      await page.evaluate(() => { (window as any).calls.length = 0; });
      await recheck.click();
      expect(await page.evaluate(() => (window as any).calls)).toEqual(['verify', 'status']);
    } finally { await page.close(); }
  });
  it('shows browser timing, visibility warnings and platform filters on a narrow desk', async () => {
    const page = await fixture(390);
    try {
      await page.evaluate(() => {
        const w = window as any;
        const state = w.testState;
        state.platforms = ['bilibili', 'douyin'].map(id => ({id, enabled:true, monitor:true, posting:true}));
        const base = state.outbox[0];
        state.outbox.push(...['sent','rejected','unknown','sending'].map((status, i) => ({
          ...base, id:'rate'+i, platform:'douyin', status, visibility:{status:'unconfirmed'},
          createdAt:new Date(Date.now()-(i===2?2:0)*86400000).toISOString(),
        })));
        const sample = {tabs:1, running:true, pending:1, next:'群聊', mode:'均衡',
          recent:[{label:'读取评论', wait:300, startup:500, navigation:1200, work:900, reused:true, at:Date.now(), ok:true}],
          heap:{bytes:12*1048576, at:Date.now()}};
        state.activity = {douyin:sample, bilibili:{...sample, mode:'按需启动'}, streak:5, pauseUntil:Date.now()+80000, phase:'idle',
          biliDrafts:[{id:'new', text:'草稿'.repeat(140), title:'X'.repeat(110), original:'Y'.repeat(140),
            createdAt:new Date().toISOString(), target:{ type:1, oid:'1', root:'2', parent:'3' }}]};
        w.refreshers.forEach((fn: () => void) => fn());
      });
      const meter = page.locator('.sm-meter[data-platform=douyin]');
      const diagnostics = page.locator('.sm-diagnostics');
      await diagnostics.waitFor();
      expect(await meter.isVisible()).toBe(false);
      expect(await page.locator('.sm-traces').count()).toBe(0);
      await diagnostics.locator('summary').click();
      expect(await meter.innerText()).toContain('复用');
      expect(await meter.innerText()).toContain('2.9 秒');
      const bili = page.locator('.sm-meter[data-platform=bilibili]');
      expect(await bili.innerText()).toContain('不影响新评论');
      expect(await bili.innerText()).not.toContain('暂缓发评');
      expect(await page.locator('.sm-route-help').innerText()).toContain('最近 5 条');
      const drafts = page.locator('.sm-bili-drafts');
      await drafts.locator('summary').click();
      expect(await drafts.getByRole('button', { name: '复制草稿' }).isVisible()).toBe(true);
      expect(await drafts.locator('.sm-draft-list').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.locator('.sm-routes button[data-platform=douyin]').click();
      expect(await drafts.isVisible()).toBe(false);
      expect(await page.locator('.sm-route-help').innerText()).not.toContain('最近 5 条');
      expect(await bili.isVisible()).toBe(false);
      expect(await meter.isVisible()).toBe(true);
      expect(await page.locator('.sm-rates').isVisible()).toBe(false);
      await page.locator('.sm-rate-fold > summary').click();
      expect(await page.locator('.sm-rates').innerText()).toContain('受理率 50%');
      expect(await page.locator('.sm-rates').innerText()).toContain('受理率 33.3%');
      expect(await page.locator('.sm-rates').innerText()).toContain('公开待核验 1');
      expect(await page.locator('.sm-rates').innerText()).toContain('公开率 —');
      expect(await page.locator('.sm-rates').innerText()).not.toContain('公开率 0%');
      expect(await page.locator('.sm-rates').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await page.locator('.sm-routes button[data-platform=bilibili]').click();
      expect(await page.locator('.sm-rates').innerText()).toContain('暂无发送');
      expect(await page.evaluate(() => document.querySelector('#host')!.scrollWidth <= document.querySelector('#host')!.clientWidth + 1)).toBe(true);
    } finally { await page.close(); }
  });
  it.each([false, true])('aligns capped Cortico panels on wide screens (settings=%s)', async settings => {
    const page = await fixture(1920, settings);
    try {
      // Cortico constrains direct children of the full-width World workspace.
      await page.addStyleTag({ content: '.socialmedia-desk { max-width:none } .socialmedia-desk > * { width:100%; max-width:1040px; margin-inline:auto }' });
      const boxes = await page.evaluate((settings) => {
        const selectors = settings
          ? ['.sm-tv-heading', '.sm-settings', '.sm-experiments', '.sm-feedback']
          : ['.sm-tv-heading', '.sm-pulse', '.sm-record-layout', '.sm-alert'];
        return selectors.map(selector => {
          const node = document.querySelector<HTMLElement>(selector)!;
          node.hidden = false;
          const { left, right } = node.getBoundingClientRect();
          return [left, right];
        });
      }, settings);
      expect(boxes[0][0]).toBeGreaterThan(300);
      for (const edges of boxes.slice(1)) expect(edges).toEqual(boxes[0]);
    } finally {
      await page.close();
    }
  });

  it.each([false, true])('keeps the current idle time visible in the title on a narrow screen (settings=%s)', async settings => {
    const page = await fixture(390, settings);
    try {
      await page.evaluate(() => {
        const w = window as any;
        w.testState.roaming = { enabled: true, idle: true, idleSeconds: 3661, recent: [], usedToday: 0 };
        w.refreshers.forEach((fn: () => void) => fn());
      });
      const clock = page.locator('.sm-tv-heading [role=timer]');
      await clock.filter({ hasText: '01:01:01' }).waitFor();
      if (!settings) {
        await page.getByRole('button', { name: '待回应', exact: true }).click();
        expect(await clock.isVisible()).toBe(true);
      }
      expect((await clock.boundingBox())!.x).toBeGreaterThan(100);
      await page.evaluate(() => {
        const w = window as any;
        w.testState.roaming.idle = false;
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await clock.filter({ hasText: '忙碌中' }).waitFor();
    } finally { await page.close(); }
  });
  it('previews related videos and a collection on demand and follows a choice without posting', async () => {
    const page = await fixture(420, true);
    try {
      await page.evaluate(() => {
        const w = window as any;
        w.suggestions = (fromVideo: string) => fromVideo === 'BV1234567890'
          ? new Promise(resolve => { w.finishPreview = () => resolve({
              fromVideo,
              related: [{ id: 'BV1234567891', title: '相邻视频', author: '作者甲', duration: '03:00' }],
              collection: [{ id: 'BV1234567892', title: '合集下一集' }],
            }); })
          : { fromVideo, related: [], collection: [] };
      });
      const input = page.getByRole('textbox', { name: '推荐来源视频' });
      expect(await input.isVisible()).toBe(false);
      await page.getByRole('button', { name: '看看下一条推荐' }).click();
      await page.getByText('相关推荐与合集', { exact: true }).click();
      expect(await input.inputValue()).toBe('BV1234567890');
      await input.press('Enter');
      expect(await input.isDisabled()).toBe(true);
      await page.evaluate(() => (window as any).finishPreview());
      await page.getByRole('button', { name: /相邻视频.*作者甲/ }).waitFor();
      await page.getByRole('button', { name: '合集下一集' }).click();
      await page.getByText(/这次没有读到可继续浏览的视频/).waitFor();
      expect(await input.inputValue()).toBe('BV1234567892');
      expect(await page.evaluate(() => (window as any).calls.filter((m: string) =>
        ['biliSuggestionsCheck', 'commentOperation', 'publish'].includes(m)))).toEqual([
        'biliSuggestionsCheck', 'biliSuggestionsCheck',
      ]);
    } finally { await page.close(); }
  });

  it('keeps platform activity and mention history in sync with cards, filters and reset', async () => {
    const page = await fixture(420);
    try {
      await page.evaluate(() => {
        const w = window as any;
        w.testState.platforms = ['bilibili', 'douyin'].map(id => ({ id, enabled: true, posting: true }));
        w.testState.config.focus.allowMentions = true;
        w.testState.config.douyinIntake = { ownerChat: true, ownerChatMode: 'fast' };
        w.testState.douyinOwnerChat = { intervalSec: 12, checkedAt: Date.now(), lastReply: { status: 'sent', id: '42', at: Date.now() } };
        w.testState.biliMentions = {
          usedToday: 1, limit: 3,
          recent: [{ at: '2026-01-01T10:00:00Z', kind: 'dynamic', status: 'sent', name: '主人',
            text: '值得分享的内容', url: 'https://t.bilibili.com/123' }],
        };
        w.refreshers.forEach((fn: () => void) => fn());
      });
      const side = page.locator('.sm-activity');
      const bili = side.getByRole('region', { name: '哔哩哔哩关注与动态' });
      const douyin = side.getByRole('region', { name: '抖音关注与动态' });
      expect(await bili.isVisible()).toBe(false);
      expect(await douyin.isVisible()).toBe(false);
      await page.locator('.sm-routes [data-platform=bilibili]').click();
      await bili.getByText(/主动 @ 主人.*今日 1 \/ 3 次/).click();
      await bili.getByText('@主人 值得分享的内容').waitFor();
      expect(await bili.getByRole('link', { name: '打开原文' }).getAttribute('href')).toBe('https://t.bilibili.com/123');
      expect(await douyin.isVisible()).toBe(false);
      await page.locator('.sm-routes [data-platform=douyin]').click();
      expect(await bili.isVisible()).toBe(false);
      expect(await douyin.isVisible()).toBe(true);
      await douyin.getByText('快速监听', { exact: true }).click();
      expect(await douyin.getByText('抖音消息编号 42').isVisible()).toBe(true);
      await page.getByLabel('筛选平台').selectOption('tieba');
      expect(await douyin.isVisible()).toBe(false);
      expect(await side.getByText('平台未启用，暂无关注记录。', { exact: true }).filter({visible:true}).isVisible()).toBe(true);
      expect(await side.locator('.sm-capabilities').isVisible()).toBe(true);
      await page.getByRole('button', { name: '重置筛选' }).click();
      await page.evaluate(() => (window as any).refreshers.forEach((fn: () => void) => fn()));
      expect(await bili.isVisible()).toBe(false);
      expect(await douyin.isVisible()).toBe(false);
      await page.locator('.sm-routes [data-platform=bilibili]').click();
      await bili.getByText('@主人 值得分享的内容').waitFor();
      expect(await side.evaluate(n => n.scrollWidth <= n.clientWidth)).toBe(true);
    } finally { await page.close(); }
  });

  it('navigates from a visibility warning to matching records and resets every filter locally', async () => {
    const page = await fixture(390);
    try {
      await page.evaluate(() => {
        const w = window as any;
        w.testState.platforms = ['bilibili', 'douyin'].map(id => ({id, enabled: true, posting: true}));
        w.testState.activity = {streak: 4};
        w.testState.outbox[0].visibility.status = 'self-only';
        w.refreshers.forEach((fn: () => void) => fn());
      });
      const period = page.getByLabel('统计与记录时间范围');
      const visibility = page.locator('.sm-counters [data-kind=private]');
      const reset = page.getByRole('button', {name: '重置筛选'});
      await page.locator('.sm-route-help button').waitFor();
      await period.selectOption('7');
      await page.getByLabel('互动排序').selectOption('oldest');
      await page.getByLabel('搜索互动').fill('其他内容');
      await page.locator('.sm-route-help button').click();
      expect(await period.inputValue()).toBe('0');
      expect(await page.getByLabel('搜索互动').inputValue()).toBe('');
      expect(await page.getByLabel('互动排序').inputValue()).toBe('newest');
      expect(await page.getByLabel('筛选平台').inputValue()).toBe('bilibili');
      expect(await visibility.getAttribute('aria-pressed')).toBe('true');
      expect(await page.locator('.sm-video').count()).toBe(1);
      const work = page.locator('.sm-video-header');
      expect(await work.innerText()).toContain('1 条仅自己可见');
      await work.click();
      await page.locator('.sm-event[data-match]').waitFor();
      await visibility.click();
      expect(await page.locator('.sm-video').count()).toBe(12);
      await reset.click();
      await period.selectOption('1');
      await reset.click();
      expect(await period.inputValue()).toBe('0');
      expect(await reset.isVisible()).toBe(false);
      await page.locator('.sm-feed-heading .sm-jump').first().click();
      expect(await page.locator('.sm-activity h3:focus').count()).toBe(1);
      await page.locator('.sm-activity-empty [data-platform=douyin]').click();
      expect(await page.getByLabel('筛选平台').inputValue()).toBe('douyin');
      expect(await page.locator('.sm-route-help').isVisible()).toBe(false);
      expect(await page.evaluate(() => (window as any).calls.filter((m: string) => m !== 'status'))).toEqual([]);
    } finally { await page.close(); }
  });

  it('keeps unfinished Chinese input out of filters and respects collapsed matches on refresh', async () => {
    const page = await fixture(420);
    try {
      const search = page.getByLabel('搜索互动');
      await search.evaluate(input => {
        (input as HTMLInputElement).value = 'kaifa';
        input.dispatchEvent(new InputEvent('input', {isComposing: true}));
        const w = window as any;
        w.testState.outbox[0].text = '有变化的原文';
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.waitForFunction(() => (window as any).calls.length > 1);
      expect(await page.locator('.sm-video').count()).toBe(12);
      await search.evaluate(input => {
        (input as HTMLInputElement).value = '开发日志 11';
        input.dispatchEvent(new CompositionEvent('compositionend'));
      });
      await page.locator('.sm-video[open] .sm-event').waitFor();
      await page.locator('.sm-video-header').click();
      await page.locator('.sm-video-body').waitFor({state: 'detached'});
      await page.evaluate(() => {
        const w = window as any;
        w.testState.videos[11].title += ' 更新后';
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.getByText('关于小细节的开发日志 11 更新后').waitFor();
      expect(await page.locator('.sm-video[open]').count()).toBe(0);
    } finally { await page.close(); }
  });

  it('opens a saved Tieba forum and previews a latest reply through the settings page', async () => {
    const page = await fixture(760, true);
    try {
      await page.evaluate(() => {
        const w = window as any;
        w.testState.publicPlatforms = { tieba: { enabled: true, bound: true, posting: { enabled: false },
          roaming: { forums: '弱智吧，抗压背锅吧' } } };
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.getByRole('tab', { name: '百度贴吧（实验）', exact: true }).click();
      const panel = page.getByRole('tabpanel', { name: '百度贴吧（实验）' });
      await panel.getByRole('button', { name: '弱智吧', exact: true }).click();
      await panel.getByRole('button', { name: /吧内正帖/ }).click();
      await panel.getByText('最新一条').waitFor();
      expect(await panel.getByRole('heading', { name: '最新评论' }).isVisible()).toBe(true);
      expect(await panel.getByRole('link', { name: '打开原帖 ↗' }).getAttribute('href')).toBe('https://tieba.baidu.com/p/104');
      expect(await panel.getByRole('textbox', { name: '百度贴吧搜索话题' }).isVisible()).toBe(false);
    } finally { await page.close(); }
  });
  it('shows the renamed settings and a visible experimental entry below platform settings', async () => {
    const page = await fixture(1050, true);
    try {
      const title = page.getByRole('heading', { name: '小鲸鱼爱冲浪', exact: true });
      const experiments = page.locator('.sm-experiments');
      const entry = experiments.getByText('实验功能', { exact: true });
      expect(await title.isVisible()).toBe(true);
      await page.getByRole('tab', { name: '百度贴吧（实验）', exact: true }).click();
      await page.getByRole('button', { name: '活跃度', exact: true }).click();
      expect(await page.getByRole('textbox', { name: '想逛的吧' }).isVisible()).toBe(true);
      await page.getByRole('textbox', { name: '想逛的吧' }).fill('弱智吧，抗压背锅吧');
      await page.getByRole('button', { name: '保存百度贴吧设置' }).click();
      expect(await page.getByRole('button', { name: '实验功能 · 小红书' }).count()).toBe(0);
      expect((await entry.boundingBox())!.y).toBeGreaterThan((await page.locator('.sm-settings').boundingBox())!.y);
      for (const label of ['小红书', '百度贴吧']) {
        const platformTitle = label === '百度贴吧' ? label + '（实验）' : label;
        const tabName = label === '小红书' ? '小红书（易风控）' : platformTitle;
        if (label === '小红书') {
          await page.locator('.sm-experiments > summary').click();
          await page.getByRole('button', { name: tabName, exact: true }).click();
        } else await page.getByRole('tab', { name: tabName, exact: true }).click();
        await page.getByRole('button', { name: '账号与连接', exact: true }).click();
        const panel = page.getByRole('tabpanel', { name: platformTitle });
        const enable = (label === '小红书' ? experiments : panel).getByRole('checkbox', { name: '启用' + platformTitle });
        expect(await enable.isChecked()).toBe(false);
        expect(await panel.getByRole('button', { name: '打开' + label + '专用登录窗口' }).isVisible()).toBe(true);
        await panel.getByRole('button', { name: '画面设置', exact: true }).click();
        await panel.getByText('本站画面设置', { exact: true }).click();
        expect(await panel.getByRole('combobox', { name: '画面档位' }).locator('option').count()).toBe(3);
      }
      expect(await page.getByRole('tab').count()).toBe(3);
      if (!await experiments.evaluate(node => (node as HTMLDetailsElement).open)) await entry.click();
      const toggle = experiments.getByRole('checkbox', { name: '去腥处理', exact: true });
      expect(await toggle.isVisible()).toBe(true);
      expect(await toggle.isChecked()).toBe(false);
      await toggle.check();
      expect(await page.evaluate(() => (window as any).savedSettings)).toEqual({ 'worlds.socialmedia.deFishEnabled': true });
      expect(await experiments.getByRole('checkbox', { name: '人格化练习' }).count()).toBe(0);
      await experiments.getByText('表达素材与历史练习', { exact: true }).click();
      await experiments.getByText('表达素材 · 0', { exact: true }).waitFor();
      expect(await experiments.locator('textarea:visible').count()).toBe(0);
      await experiments.getByText('试一句', { exact: true }).click();
      const trial = experiments.getByLabel('想试的回复');
      await trial.fill('无限能源这格我认——水一直往外冒');
      const reminder = experiments.getByRole('status', { name: '试句提醒' });
      await reminder.filter({ hasText: /表态/ }).waitFor();
      await trial.fill('我接住了');
      await reminder.filter({ hasText: /接话/ }).waitFor();
      await experiments.getByLabel('对方原话（可选）').fill('球掉下来了吗？');
      await experiments.getByText('这句没有触发提醒。').waitFor();
      expect(await entry.evaluate(element => getComputedStyle(element).color)).toBe('rgb(244, 173, 114)');
      expect(await page.getByText('刷会儿小电视', { exact: true }).count()).toBe(0);
    } finally {
      await page.close();
    }
  });
  it('keeps old dialogue read-only and pages older records', async () => {
    const page = await fixture(960, true);
    try {
      await page.evaluate(() => {
        const w = window as any;

        w.testState.practiceRows = Array.from({ length: 4 }, (_, i) => ({
          id: 'practice-' + i, original: '练习话题 ' + (i + 1), at: '2026-10-01T12:00:00Z',
          status: 'review', feedback: ['把感想说具体。'],
        }));
      });
      const section = page.locator('.sm-experiments');
      await section.getByText('实验功能', { exact: true }).click();
      await section.getByText('表达素材与历史练习', { exact: true }).click();
      expect(await section.getByRole('button', { name: '现在邀请小K' }).count()).toBe(0);
      await section.getByText('最近练习 · 4', { exact: true }).click();
      const history = section.locator('.sm-practice-history');
      expect(await history.locator(':scope > .sm-practice-guide').count()).toBe(1);
      expect(await history.locator('.sm-practice-item').count()).toBe(3);
      expect(await history.getByText('把感想说具体。').first().isVisible()).toBe(false);
      await history.getByText('练习话题 1', { exact: true }).first().click();
      await history.getByRole('heading', { name: 'Gemini · 回复 1' }).waitFor();
      expect(await history.getByRole('button', { name: '移除练习记录' }).count()).toBe(0);
      expect(await history.getByRole('heading', { name: '小K · 发问' }).isVisible()).toBe(true);
      await history.getByRole('button', { name: '下一页' }).click();
      await history.getByText('第 2 / 2 页', { exact: true }).waitFor();
      expect(await history.locator('.sm-practice-item').count()).toBe(1);
      expect(await history.getByText('练习话题 4', { exact: true }).first().isVisible()).toBe(true);
      expect(await history.getByRole('button', { name: '下一页' }).isDisabled()).toBe(true);
      await history.getByRole('button', { name: '上一页' }).click();
      await history.getByText('第 1 / 2 页', { exact: true }).waitFor();
    } finally {
      await page.close();
    }
  });
  it('bounds initial works and creates only a limited dialogue when a work is expanded', async () => {
    const page = await fixture(1100);
    try {
      await page.evaluate(() => {
        const w = window as any,
          base = w.testState.outbox[0];
        w.testState.outbox = Array.from({ length: 60 }, (_, i) => ({
          ...base,
          id: 'work-' + i,
          text: 'work text ' + i,
          receiptId: String(80000 + i),
          target: { oid: String(9000 + i), type: 1, root: '0', parent: '0' },
          createdAt: new Date(1700000000000 - i * 1000).toISOString(),
        }));
        w.testState.outbox.push(
          ...Array.from({ length: 100 }, (_, i) => ({
            ...base,
            id: 'detail-' + i,
            text: 'detail text ' + i,
            receiptId: String(90000 + i),
            target: { oid: '9000', type: 1, root: '0', parent: '0' },
            createdAt: new Date(1700000000000 + i * 1000).toISOString(),
          })),
        );
        const recent = w.testState.outbox.at(-1);
        recent.target = { oid: '9000', type: 1, root: '777', parent: '777' };
        recent.preparation = {
          purpose: 'test',
          advice: [],
          parent: { id: '777', author: '访客', text: '需要保留的原评论', target: recent.target },
        };
        w.testState.inbox = [
          {
            id: 'old-source',
            platform: 'bilibili',
            accountId: '42',
            authorId: '8',
            author: '访客',
            text: '需要保留的原评论',
            target: recent.target,
            occurredAt: 1,
            status: 'handled',
          },
        ];
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.locator('[data-group-key="bilibili:1:9000"]').waitFor();
      expect(await page.locator('.sm-video').count()).toBe(20);
      expect(await page.locator('.sm-event').count()).toBe(0);
      const first = page.locator('[data-group-key="bilibili:1:9000"]');
      await first.locator(':scope > summary').click();
      await first.locator('.sm-event').first().waitFor({ state: 'attached' });
      expect(await first.locator('.sm-event').count()).toBe(40);
      expect(await first.locator('blockquote').count()).toBe(1);
      expect(await first.locator('blockquote').innerText()).toContain('需要保留的原评论');
      expect(await first.locator('nav.sm-entry-pager').count()).toBe(1);
      const originalIds = await first
        .locator('.sm-event')
        .evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.eventId));
      await first
        .locator('.sm-entry-pager')
        .getByRole('button', { name: '2', exact: true })
        .click();
      expect(await first.locator('.sm-event').count()).toBe(40);
      const nextIds = await first
        .locator('.sm-event')
        .evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.eventId));
      expect(nextIds.some((id) => originalIds.includes(id))).toBe(false);
      await first
        .locator('.sm-entry-pager')
        .getByRole('button', { name: '1', exact: true })
        .click();
      expect(await first.locator('blockquote').count()).toBe(1);
      await first.locator(':scope > summary').click();
      await page.waitForFunction(
        () =>
          document
            .querySelector('[data-group-key="bilibili:1:9000"]')
            ?.querySelectorAll('.sm-event').length === 0,
      );
      expect(await first.locator('.sm-event').count()).toBe(0);
      const pager = page.locator('nav.sm-work-pager');
      expect(await pager.count()).toBe(1);
      await pager.getByRole('button', { name: '2', exact: true }).click();
      expect(await page.locator('.sm-video').count()).toBe(20);
      expect(await page.locator('[data-group-key="bilibili:1:9000"]').count()).toBe(0);
      expect(await pager.locator('[aria-current=page]').innerText()).toBe('2');
      const keys = await page
        .locator('.sm-video')
        .evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.groupKey));
      await page.evaluate(() => {
        const w = window as any;
        w.testState.outbox.push({
          ...w.testState.outbox[0],
          id: 'incoming-new-work',
          target: { oid: '12000', type: 1, root: '0', parent: '0' },
          createdAt: new Date().toISOString(),
        });
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.waitForFunction(() =>
        document.querySelector('.sm-work-pager')?.textContent?.includes('61个作品'),
      );
      expect(
        await page
          .locator('.sm-video')
          .evaluateAll((nodes) => nodes.map((n) => (n as HTMLElement).dataset.groupKey)),
      ).toEqual(keys);
      await pager.getByRole('button', { name: '3', exact: true }).click();
      expect(await page.locator('.sm-video').count()).toBe(20);
      await page.getByRole('searchbox', { name: '搜索互动' }).fill('work text 59');
      expect(await page.locator('.sm-video').count()).toBe(1);
      expect(await page.locator('.sm-event').innerText()).toContain('work text 59');
      expect(await pager.locator('[aria-current=page]').innerText()).toBe('1');
      expect(await pager.getByRole('button', { name: '下一页', exact: true }).isDisabled()).toBe(
        true,
      );
      await page.getByRole('searchbox', { name: '搜索互动' }).fill('');
      await pager.getByRole('button', { name: '3', exact: true }).click();
      await page.evaluate(() => {
        const w = window as any;
        w.testState.outbox = w.testState.outbox.filter((r: any) => r.id === 'work-59');
        w.testState.inbox = [];
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.waitForFunction(() =>
        document.querySelector('.sm-work-pager')?.textContent?.includes('共1个作品'),
      );
      expect(await pager.locator('[aria-current=page]').innerText()).toBe('1');
      expect(await page.locator('.sm-video').count()).toBe(1);
    } finally {
      await page.close();
    }
  });
  it('keeps numbered pages usable on a narrow screen and bounds the page-number buttons', async () => {
    const page = await fixture(420);
    try {
      await page.evaluate(() => {
        const w = window as any,
          b = w.testState.outbox[0];
        w.testState.outbox = Array.from({ length: 500 }, (_, i) => ({
          ...b,
          id: 'page-test-' + i,
          target: { oid: String(50000 + i), type: 1, root: '0', parent: '0' },
          createdAt: new Date(1700000000000 - i * 1000).toISOString(),
        }));
        w.refreshers.forEach((fn: () => void) => fn());
      });
      const nav = page.getByRole('navigation', { name: '作品分页' });
      await page.waitForFunction(() =>
        document.querySelector('.sm-work-pager')?.textContent?.includes('500个作品'),
      );
      expect(await nav.locator('.sm-page-number').count()).toBeLessThanOrEqual(7);
      for (let i = 0; i < 10; i++) {
        await nav.getByRole('button', { name: '下一页', exact: true }).evaluate(node => (node as HTMLElement).click());
      }
      expect(await nav.locator('[aria-current=page]').innerText()).toBe('11');
      for (const width of [1210, 900, 540, 320]) {
        await page.setViewportSize({width, height: 880});
        expect(await nav.getByRole('button').evaluateAll(nodes =>
          new Set(nodes.map(n => Math.round(n.getBoundingClientRect().top))).size,
        )).toBe(1);
        expect(await nav.evaluate(n => n.scrollWidth <= n.clientWidth)).toBe(true);
      }
      await nav.getByRole('button', { name: '25', exact: true }).click();
      expect(await nav.locator('[aria-current=page]').innerText()).toBe('25');
      expect(await nav.getByRole('button', { name: '下一页', exact: true }).isDisabled()).toBe(
        true,
      );
      expect(await page.locator('.sm-video').count()).toBe(20);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await nav.getByRole('button', { name: '上一页', exact: true }).click();
      expect(await nav.locator('[aria-current=page]').innerText()).toBe('24');
    } finally {
      await page.close();
    }
  });
  it('keeps the visible reading anchor when a newer video thread arrives', async () => {
    const page = await fixture(1100);
    try {
      await page.locator('.sm-video').nth(5).evaluate(n => n.scrollIntoView({ block: 'start' }));
      expect(await page.locator('#host').evaluate(n => n.scrollTop)).toBeGreaterThan(24);
      const before = await page
        .locator('.sm-video')
        .nth(5)
        .evaluate((n) => ({
          key: (n as HTMLElement).dataset.groupKey,
          offset: n.getBoundingClientRect().top,
        }));
      await page.evaluate(() => {
        const w = window as unknown as {
          testState: { outbox: Array<Record<string, unknown>> };
          refreshers: Array<() => void>;
        };
        w.testState.outbox.push({
          ...w.testState.outbox[0],
          id: 'brand-new',
          target: { oid: '10000', type: 1, root: '0', parent: '0' },
          createdAt: new Date().toISOString(),
        });
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.locator('[data-group-key="bilibili:1:10000"]').waitFor({ state: 'attached' });
      const after = await page
        .locator('.sm-video')
        .evaluateAll(
          (nodes, key) =>
            nodes.find((n) => (n as HTMLElement).dataset.groupKey === key)!.getBoundingClientRect()
              .top,
          before.key,
        );
      expect(Math.abs(after - before.offset)).toBeLessThan(3);
      expect(await page.getByRole('button', { name: '有新动态 · 回到最新' }).isVisible()).toBe(
        true,
      );
    } finally {
      await page.close();
    }
  });
  it('scrolls from page margins and card text using the same host scroll area', async () => {
    const page = await fixture(1100);
    try {
      expect(
        await page.locator('.sm-video').first().getAttribute('open', { timeout: 1500 }),
      ).toBeNull();
      await page.mouse.move(1090, 400);
      await page.mouse.wheel(0, 400);
      await page.waitForFunction(() => document.querySelector('#host')!.scrollTop > 50, undefined, {
        timeout: 1500,
      });
      const first = await page.locator('#host').evaluate((n) => n.scrollTop);
      await page.mouse.move(500, 400);
      await page.mouse.wheel(0, 300);
      await page.waitForFunction(
        (old) => document.querySelector('#host')!.scrollTop > old + 50,
        first,
        { timeout: 1500 },
      );
      expect(
        await page.locator('.sm-timeline').evaluate((n) => getComputedStyle(n).overflowY),
      ).toBe('visible');
      await page.locator('input[type=search]').fill('小细节', { timeout: 1500 });
      expect(
        await page.locator('.sm-video').first().getAttribute('open', { timeout: 1500 }),
      ).not.toBeNull();
      await page.locator('input[type=search]').fill('', { timeout: 1500 });
      expect(
        await page.locator('.sm-video').first().getAttribute('open', { timeout: 1500 }),
      ).toBeNull();
    } finally {
      await page.close();
    }
  });
  it('fits a narrow screen without horizontal overflow and can filter sent comments', async () => {
    const page = await fixture(420);
    try {
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      ).toBe(true);
      await page.getByRole('button', { name: '待回应', exact: true }).click();
      await page.getByText('暂时没有需要回应的评论。').waitFor();
      await page.getByRole('button', { name: '已发出', exact: true }).click();
      await page.locator('.sm-video').first().waitFor();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      ).toBe(true);
    } finally {
      await page.close();
    }
  });
  it('keeps resource controls usable on a narrow screen and reports cache cleanup without posting', async () => {
    const page = await fixture(420, true);
    try {
      await page.getByRole('button', { name: '画面设置', exact: true }).click();
      expect(await page.getByText('高级 · 图片大小、缓存和 FFmpeg', { exact: true }).isVisible()).toBe(true);
      await page.getByText('今天已看 2 / 20 次', { exact: true }).waitFor();
      await page.getByRole('button', { name: /高 · 看仔细/ }).click();
      expect(await page.getByRole('button', { name: /高 · 看仔细/ }).getAttribute('aria-pressed')).toBe('true');
      await page.getByText('自定义次数和张数', { exact: true }).click();
      const count = page.getByRole('spinbutton', { name: '每天最多看几次' });
      const frames = page.getByRole('spinbutton', { name: '每批最多看几张图文' });
      expect(await count.inputValue()).toBe('20');
      expect(await frames.inputValue()).toBe('2');
      const unlimited = page.getByRole('checkbox', { name: '取消每日画面次数上限' });
      await unlimited.check();
      await page.getByRole('button', { name: /低 · 扫一眼/ }).click();
      expect(await unlimited.isChecked()).toBe(true);
      expect(await frames.inputValue()).toBe('2');
      expect(await count.inputValue()).toBe('20');
      await page.getByRole('button', { name: /高 · 看仔细/ }).click();
      await unlimited.uncheck();
      await page.getByRole('button', { name: /40 次 · 经常看/ }).click();
      await page.getByRole('button', { name: /6 张 · 多看几张/ }).click();
      expect(await page.getByRole('spinbutton', { name: '每次最多抽几帧视频' }).inputValue()).toBe('12');
      await page.getByRole('checkbox', { name: '取消每日画面次数上限' }).check();
      expect(await count.isDisabled()).toBe(true);
      expect(await frames.isEnabled()).toBe(true);
      await page.getByRole('button', { name: '关闭画面', exact: true }).click();
      expect(await count.inputValue()).toBe('0');
      await page.getByRole('button', { name: '开启画面', exact: true }).click();
      expect(await count.inputValue()).toBe('40');
      await page.getByRole('button', { name: '保存画面设置' }).click();
      expect(await page.evaluate(() => (window as any).savedSettings)).toMatchObject({
        'worlds.socialmedia.media.maxDailyVisualCalls': 40,
        'worlds.socialmedia.media.maxFrames': 6,
        'worlds.socialmedia.media.maxVideoFrames': 12,
        'worlds.socialmedia.media.unlimitedDailyVisualCalls': true,
      });
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      ).toBe(true);
      await page.getByText('缓存与记录维护', { exact: true }).click();
      await page.getByRole('button', { name: '清理图片缓存', exact: true }).click();
      await page
        .getByText('已清理1份本World图片缓存；历史附件与累计预算保留。', { exact: true })
        .waitFor();
      expect(await page.evaluate(() => (window as any).calls.includes('publish'))).toBe(false);
    } finally {
      await page.close();
    }
  });
  it('keeps platform settings together with collapsed focus and distinct soft colors on a narrow screen', async () => {
    const page = await fixture(420, true);
    try {
      const colors = await page.locator('.sm-platform-card').evaluateAll((nodes) =>
        nodes.map((n) => ({
          id: (n as HTMLElement).dataset.platform,
          color: getComputedStyle(n).getPropertyValue('--sm-accent').trim(),
        })),
      );
      expect(colors.map((n) => n.id)).toEqual(['bilibili', 'douyin', 'xiaohongshu', 'tieba']);
      for (const platform of ['哔哩哔哩', '抖音', '百度贴吧（实验）']) {
        await page.getByRole('tab', { name: platform, exact: true }).click();
        for (const name of ['活跃度', '特别关注', '画面设置', '账号与连接']) {
          const button = page.getByRole('button', { name, exact: true });
          await button.click();
          expect(await button.getAttribute('aria-pressed')).toBe('true');
          expect(await page.locator('#' + await button.getAttribute('aria-controls')).isVisible()).toBe(true);
        }
      }
      expect(new Set(colors.map((n) => n.color)).size).toBe(4);
      const platformTabs = page.getByRole('tab');
      await platformTabs.filter({ has: page.locator('.sm-experimental') })
        .and(page.getByRole('tab', { name: /贴吧（实验）/ })).waitFor();
      expect(await platformTabs.filter({ has: page.locator('.sm-experimental') }).count()).toBe(1);
      await page.locator('.sm-experiments > summary').click();
      await page.getByRole('button', { name: '小红书（易风控）', exact: true }).click();
      const focus = page.locator('.sm-platform-card[data-platform="xiaohongshu"] .sm-platform-focus');
      expect(await focus.getAttribute('open')).toBeNull();
      await page.getByRole('button', { name: '特别关注', exact: true }).click();
      const input = focus.locator('[aria-label="小红书主人个人主页完整链接"]');
      await input.fill('custom-owner-123');
      await page.evaluate(() => {
        (window as any).refreshers.forEach((fn: () => void) => fn());
      });
      await page.getByRole('tab', { name: '哔哩哔哩', exact: true }).click();
      await page.getByRole('button', { name: '小红书（易风控）', exact: true }).click();
      await page.getByRole('button', { name: '特别关注', exact: true }).click();
      expect(await input.inputValue()).toBe('custom-owner-123');
      expect(await focus.getAttribute('open')).not.toBeNull();
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
      ).toBe(true);
      expect(await page.evaluate(() => (window as any).calls.includes('publish'))).toBe(false);
    } finally {
      await page.close();
    }
  });
  it('carries the platform color through video groups and outgoing replies', async () => {
    const page = await fixture(1100);
    try {
      await page.evaluate(() => {
        const w = window as any;
        for (const [platform, type] of [
          ['douyin', 2],
          ['xiaohongshu', 5],
          ['tieba', 4],
        ])
          w.testState.outbox.push({
            ...w.testState.outbox[0],
            id: platform,
            platform,
            target: { oid: platform + 'video123', type, root: '0', parent: '0' },
          });
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.locator('.sm-video[data-platform="xiaohongshu"]').waitFor();
      for (const id of ['bilibili', 'douyin', 'xiaohongshu', 'tieba']) {
        const group = page.locator('.sm-video[data-platform="' + id + '"]').first();
        await group.locator('summary').first().click();
        await group.locator('.sm-outgoing').first().waitFor();
        const colors = await group.evaluate((n) => ({
          group: getComputedStyle(n).getPropertyValue('--sm-accent'),
          reply: getComputedStyle(n.querySelector('.sm-outgoing')!).getPropertyValue('--sm-accent'),
        }));
        expect(colors.group.trim()).toBeTruthy();
        expect(colors.reply).toBe(colors.group);
      }
    } finally {
      await page.close();
    }
  });
  it('keeps the adjustable Douyin loading wait inside the collapsed connection options', async () => {
    const page = await fixture(1100, true);
    try {
      await page.getByRole('tab', { name: '抖音', exact: true }).click();
      const options = page.locator('.sm-platform-card[data-platform=douyin] .sm-platform-advanced');
      expect(await options.evaluate((e) => (e as HTMLDetailsElement).open)).toBe(false);
      const field = page.getByRole('spinbutton', { name: '网页加载等待上限（秒）', exact: true });
      expect(await field.isVisible()).toBe(false);
      await options.locator(':scope > summary').click();
      expect(await field.inputValue()).toBe('45');
      expect(await field.getAttribute('min')).toBe('15');
      expect(await field.getAttribute('max')).toBe('120');
      await field.fill('90');
      await page.getByRole('tab', { name: '哔哩哔哩', exact: true }).click();
      await page.getByRole('tab', { name: '抖音', exact: true }).click();
      expect(await field.inputValue()).toBe('90');
      await page.getByRole('button', { name: '保存抖音设置', exact: true }).click();
      expect(await page.evaluate(() => (window as any).savedSettings)).toEqual({
        'worlds.socialmedia.douyinBrowser.pageWaitSeconds': 90,
      });
    } finally {
      await page.close();
    }
  });
  it('shows a retained Douyin failure in a collapsed platform card without narrow-screen overflow', async () => {
    const page = await fixture(420, true);
    try {
      await page.evaluate(() => {
        const w = window as any;
        w.testState.douyin = {
          running: false,
          loginOpen: false,
          detail: '随后读取成功',
          lastFailure: {
            at: '2026-11-03T00:00:00Z',
            stage: '打开网页',
            reason: '连接失败 ERR_CONNECTION_RESET ' + 'x'.repeat(180),
            elapsedMs: 1400,
            waitSeconds: 120,
          },
        };
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.getByRole('tab', { name: '抖音', exact: true }).click();
      const box = page.locator('.sm-platform-card[data-platform=douyin] .sm-browser-failure');
      await box.waitFor();
      expect(await box.evaluate((n) => (n as HTMLDetailsElement).open)).toBe(false);
      await box.locator(':scope > summary').click();
      expect(await box.innerText()).toContain('耗时：1.4秒');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
      });
      await box.getByRole('button', { name: '复制失败信息', exact: true }).click();
      await page.getByText('未能自动复制，可选中上方文字手动复制。', { exact: true }).waitFor();
      await page.evaluate(() => {
        const w = window as any;
        w.testState.douyin.detail = '已读取官网评论';
        w.refreshers.forEach((fn: () => void) => fn());
      });
      expect(await box.innerText()).toContain('ERR_CONNECTION_RESET');
      expect(await box.evaluate((n) => (n as HTMLDetailsElement).open)).toBe(true);
    } finally {
      await page.close();
    }
  });
  it.each([390, 1190])('shows manual verification without overflow or an automatic retry at %i px', async width => {
    const page = await fixture(width, true);
    try {
      await page.evaluate(() => {
        const w = window as any;
        w.testState.platforms = [
          { id: 'douyin', enabled: true, posting: true, account: { id: '42', name: '测试' } },
        ];
        w.testState.douyin = {
          running: false,
          loginOpen: false,
          detail: '等待处理',
          verification: {
            paused: true,
            at: '2026-11-04T00:00:00Z',
            pageTitle: '安全验证',
            browserMode: 'windowless',
          },
        };
        w.refreshers.forEach((fn: () => void) => fn());
      });
      await page.getByRole('tab', { name: '抖音', exact: true }).click();
      const panel = page.locator('.sm-platform-card[data-platform=douyin]');
      expect(await panel.locator('.sm-verification').innerText()).toContain('已登录');
      expect(await page.locator('[role=tab][data-platform=douyin] small').innerText()).toBe('需人工验证');
      expect(await page.locator('#host').evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true);
      await panel.getByRole('button', { name: '处理人工验证', exact: true }).click();
      expect(await page.evaluate(() => (window as any).calls)).toContain('douyinLogin');
      await panel.getByRole('button', { name: '完成登录并检查后台', exact: true }).click();
      const calls = await page.evaluate(() => (window as any).calls);
      expect(calls).toContain('douyinFinishLogin');
      expect(calls).not.toContain('douyinFeedCheck');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    } finally {
      await page.close();
    }
  });
  it('loads archived sends into the existing per-video timeline on demand', async () => {
    const page = await fixture(1100);
    try {
      await page.getByRole('button', { name: /查看较早发言/ }).click();
      await page.locator('[data-group-key="bilibili:1:11"]').locator(':scope > summary').click();
      await page.locator('[data-event-id="out:archived-old"]').waitFor({ state: 'attached' });
      expect(await page.locator('.sm-video').count()).toBe(13);
    } finally {
      await page.close();
    }
  });

  it('gives expanded settings a distinct surface and keeps nested controls visually inset', async () => {
    const page = await fixture(420, true);
    try {
      const fold = page.locator('.sm-platform-card[data-platform=bilibili] .sm-platform-focus');
      await page.getByRole('button', { name: '特别关注', exact: true }).click();
      await fold.locator(':scope > summary').click();
      const before = await fold.evaluate((n) => getComputedStyle(n).backgroundColor);
      await fold.locator(':scope > summary').click();
      const after = await fold.evaluate((n) => ({
        background: getComputedStyle(n).backgroundColor,
        padding: parseFloat(getComputedStyle(n).paddingLeft),
        border: parseFloat(getComputedStyle(n).borderLeftWidth),
      }));
      expect(after.background).not.toBe(before);
      expect(after.padding).toBeGreaterThan(0);
      expect(after.border).toBeGreaterThan(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    } finally {
      await page.close();
    }
  });
  it('renders group chats in the same platform cards without narrow-screen overflow or reading jumps', async () => {
    const page = await fixture(420);
    try {
      await page.evaluate(async () => {
        const w = window as any;
        w.testState.platforms = [{ id: 'douyin', enabled: true, posting: true }];
        w.testState.groupChat = {
          enabled: true,
          allowSend: true,
          activity: 'active',
          groups: [
            {
              id: '123456',
              name: '示例群聊',
              connection: 'online',
              connected: true,
              checkedAt: Date.now(),
              lastMessageAt: 1000,
              pending: 0,
              messages: Array.from({ length: 20 }, (_, i) => ({
                id: 'm' + i,
                text: '一段可以公开讨论的群聊原话。'.repeat(8),
                time: 1000 + i,
                sender: '群友' + i,
                own: i % 3 === 0,
              })),
            },
          ],
          outbox: [],
        };
        for (const f of w.refreshers) await f();
      });
      await page.getByLabel('筛选平台').selectOption('douyin');
      const card = page.locator('.sm-group-card');
      await card.waitFor({ state: 'attached' });
      await card.locator('summary').first().click();
      const entry = card.locator('.sm-event').nth(8);
      await entry.scrollIntoViewIfNeeded();
      const before = await entry.boundingBox();
      await page.evaluate(async () => {
        const w = window as any;
        w.savedGroup = document.querySelector('.sm-group-card');
        w.testState.groupChat.groups[0].checkedAt += 1000;
        for (const f of w.refreshers) await f();
      });
      expect(
        await page.evaluate(
          () => (window as any).savedGroup === document.querySelector('.sm-group-card'),
        ),
      ).toBe(true);
      await page.evaluate(async () => {
        const w = window as any;
        w.testState.groupChat.groups[0].messages.push({
          id: 'new',
          text: '新增原话',
          time: 9999,
          sender: '另一位群友',
          own: false,
        });
        for (const f of w.refreshers) await f();
      });
      const after = await card.locator('[data-anchor="group-message:123456:m11"]').boundingBox();
      expect(Math.abs(after!.y - before!.y)).toBeLessThan(3);
      expect(await card.getAttribute('open')).not.toBeNull();
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      expect(
        (await card.evaluate((n) => getComputedStyle(n).getPropertyValue('--sm-accent'))).trim(),
      ).toBeTruthy();
    } finally {
      await page.close();
    }
  });
  it('uses one platform-colored disclosure style for groups, dynamics and nested settings', async () => {
    const page = await fixture(720);
    try {
      await page.evaluate(async () => {
        const w = window as any;
        w.testState.groupChat = {
          enabled: true,
          allowSend: false,
          activity: 'balanced',
          groups: [
            {
              id: '123',
              name: '测试群',
              connected: false,
              connection: 'unbound',
              pending: 0,
              messages: [],
            },
          ],
          outbox: [],
        };
        w.testState.dynamics = {
          enabled: true,
          items: [
            {
              id: '1',
              author: '测试',
              publishedAt: 1,
              text: '动态正文',
              url: 'https://t.bilibili.com/1',
              imageCount: 0,
            },
          ],
          posts: [],
        };
        for (const f of w.refreshers) await f();
      });
      const group = page.locator('.sm-group-records');
      expect(await group.evaluate((n) => n.tagName)).toBe('DETAILS');
      expect(
        (await group.evaluate((n) => getComputedStyle(n).getPropertyValue('--sm-accent'))).trim(),
      ).toBe('#e38eb8');
      for (const summary of await page
        .locator('.sm-group-records > summary,.sm-focus-card[data-platform="bilibili"] > summary')
        .all()) {
        expect(await summary.evaluate((n) => getComputedStyle(n, '::after').content)).toBe('""');
        expect(await summary.evaluate((n) => getComputedStyle(n, '::after').borderRightStyle)).toBe(
          'solid',
        );
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
    } finally {
      await page.close();
    }
  });
});
