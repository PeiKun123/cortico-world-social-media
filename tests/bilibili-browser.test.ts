import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import childProcess, { type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chromium, type Browser, type Page } from 'playwright-core';
import {
  BilibiliBrowserSender,
  prepareCommentArea,
  mergeBrowserDeviceCookies,
  findBrowserExecutable,
  findBilibiliExecutable,
  bilibiliProfilePath,
  submitCommentPage,
  commentPageUrl,
  matchesCommentRequest,
} from '../src/platforms/bilibili-browser.ts';

const target = { oid: '99', type: 1, root: '100', parent: '101' };
const text = '你好，这是一次测试。';
it('selects the installed Windows Edge first for Bilibili and respects an explicit path', () => {
  if (process.platform === 'win32') {
    const edge = findBrowserExecutable((process.env['PROGRAMFILES(X86)'] || 'C:/Program Files (x86)') +
      '/Microsoft/Edge/Application/msedge.exe');
    if (edge) expect(findBilibiliExecutable()?.replaceAll('\\', '/')).toBe(edge.replaceAll('\\', '/'));
  }
  expect(findBilibiliExecutable('missing-browser.exe')).toBeUndefined();
  const installed = findBrowserExecutable();
  if (installed) expect(findBilibiliExecutable(installed)).toBe(installed);
});

it.skipIf(process.platform !== 'win32')('does not reuse an old Chrome profile in Edge or mix either with website login', () => {
  const base = mkdtempSync(join(tmpdir(), 'bili-profile-switch-'));
  try {
    const edge = 'C:/Microsoft/Edge/msedge.exe', chrome = 'C:/Google/Chrome/chrome.exe';
    expect(bilibiliProfilePath(base, edge, false)).toBe(base);
    for (const [last, next, family] of [[chrome, edge, 'edge'], [edge, chrome, 'chrome']] as const) {
      writeFileSync(join(base, 'Last Browser'), last.replaceAll('/', '\\') + '\0', 'utf16le');
      expect(bilibiliProfilePath(base, last, false)).toBe(base);
      expect(bilibiliProfilePath(base, next, false)).toBe(base + '-legacy-' + family);
      expect(bilibiliProfilePath(base, next, true)).toBe(base + (family === 'edge' ? '-edge-bili' : '-chrome'));
    }
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

it('keeps an existing deployment until the isolated Edge profile is provisioned', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-profile-switch-'));
  try {
    const base = join(dir, 'browser-profile');
    const profile = () => bilibiliProfilePath(base, 'msedge.exe', true);
    expect(profile()).toBe(base + '-edge-bili');
    mkdirSync(base + '-edge');
    expect(profile()).toBe(base + '-edge');
    mkdirSync(base + '-edge-bili');
    expect(profile()).toBe(base + '-edge-bili');
    expect(bilibiliProfilePath(base, 'chrome.exe', true)).toBe(base + '-chrome');
    expect(bilibiliProfilePath(base, 'msedge.exe', false)).toBe(base);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('does not accept a different floor, extra content, or a different comment area', () => {
  const form = new URLSearchParams({ ...target, type: '1', message: text });
  expect(matchesCommentRequest(form, target, text)).toBe(true);
  form.set('parent', '102');
  expect(matchesCommentRequest(form, target, text)).toBe(false);
  form.set('parent', '101');
  form.set('message', text + '多出的内容');
  expect(matchesCommentRequest(form, target, text)).toBe(false);
});
it.each(['oid', 'type', 'root', 'parent', 'message', 'at_name_to_mid', 'is_sync', 'sync', 'sync_to_dynamic', 'sync_dynamic'])(
  'rejects an ambiguous second value for %s before the form can leave the browser', key => {
    const form = new URLSearchParams({ ...target, type: '1', message: text, at_name_to_mid: '{}' });
    if (!form.has(key)) form.append(key, '0');
    expect(matchesCommentRequest(form, target, text)).toBe(true);
    form.append(key, key === 'message' ? '别的内容' : '1');
    expect(matchesCommentRequest(form, target, text)).toBe(false);
  });
it('builds only official video pages and refuses unsupported comment types', () => {
  const url = new URL(commentPageUrl(target));
  expect(url.origin).toBe('https://www.bilibili.com');
  expect(url.searchParams.get('comment_root_id')).toBe('100');
  expect(url.searchParams.get('comment_secondary_id')).toBe('101');
  const root = new URL(commentPageUrl({ ...target, parent: target.root }));
  expect(root.searchParams.get('comment_root_id')).toBe(target.root);
  expect(root.searchParams.has('comment_secondary_id')).toBe(false);
  expect(root.hash).toBe('#reply100');
  expect(new URL(commentPageUrl(target, undefined, 'BV1zuUqzrEdt')).pathname).toBe('/video/BV1zuUqzrEdt/');
  expect(new URL(commentPageUrl(target, undefined, 'https://evil.test/')).pathname).toBe('/video/av99/');
  expect(() => commentPageUrl({ ...target, type: 11 })).toThrow();
});

// Offline browser fixture: every request is intercepted; no real account or comment is used.
describe.skipIf(!findBrowserExecutable())('official page submission boundaries', () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch({ executablePath: findBrowserExecutable(), headless: true });
  });
  afterAll(async () => {
    await browser?.close();
  });
  it.each(['matching', 'site only', 'different session'] as const)(
    'preserves matching website credentials but still checks the official account (%s)',
    async mode => {
      const ctx = await browser.newContext();
      await ctx.setOffline(true);
      const source = 'SESSDATA=approved; bili_jct=csrf; DedeUserID=42; buvid3=source-device';
      const domain = mode === 'site only' ? 'www.bilibili.com' : '.bilibili.com';
      await ctx.addCookies([
        { name: 'SESSDATA', value: mode === 'different session' ? 'other' : 'approved' },
        { name: 'bili_jct', value: 'csrf' },
        { name: 'DedeUserID', value: '42' },
        { name: 'buvid3', value: 'browser-device' },
      ].map(c => ({ ...c, domain, path: '/', secure: true, expires: 2_000_000_000 })));
      const writes = vi.spyOn(ctx, 'addCookies');
      const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx);
      const save = vi.fn();
      const sender = new BilibiliBrowserSender('unused', () => source, save, () => findBrowserExecutable()!);
      try {
        await ctx.route('**/*', route => route.request().url().includes('/web-interface/nav')
          ? route.fulfill({ json: { code: 0, data: { isLogin: true, mid: 43 } }, headers: {
              'access-control-allow-origin': 'https://www.bilibili.com',
              'access-control-allow-credentials': 'true',
            } })
          : route.fulfill({ body: '<div></div>', contentType: 'text/html' }));
        await expect(sender.check(target)).rejects.toMatchObject({ kind: 'auth' });
        expect(save).not.toHaveBeenCalled();
        if (mode === 'matching') expect(writes).not.toHaveBeenCalled();
        else {
          expect(writes).toHaveBeenCalledOnce();
          expect(writes.mock.calls[0][0].map(c => [c.name, c.value])).toEqual([
            ['SESSDATA', 'approved'], ['bili_jct', 'csrf'], ['DedeUserID', '42'],
          ]);
        }
      } finally {
        launch.mockRestore();
        await ctx.close();
      }
    },
  );
  it.skipIf(process.platform !== 'win32' || !/msedge\.exe$/i.test(findBilibiliExecutable() ?? ''))(
    'keeps ordinary Edge isolated until exit and pins the bound account across retries', async () => {
      const edge = findBilibiliExecutable()!;
      const ctx = await browser.newContext();
      const child = Object.assign(new EventEmitter(), { exitCode: null as number | null, unref: vi.fn() });
      const spawn = vi.spyOn(childProcess, 'spawn').mockImplementation(() => {
        queueMicrotask(() => child.emit('spawn'));
        return child as unknown as ChildProcess;
      });
      const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx);
      const saved = vi.fn();
      const sender = new BilibiliBrowserSender('base', () => 'DedeUserID=42', saved, () => edge,
        () => true, () => true, () => 128, () => true);
      try {
        await ctx.setOffline(true);
        await ctx.route('**/*', r => r.fulfill({ body: '<div/>', contentType: 'text/html' }));
        await sender.openOrdinaryEdge();
        expect(spawn).toHaveBeenCalledWith(edge,
          ['--user-data-dir=' + resolve('base-edge-bili'), '--no-first-run', '--disable-sync', '--new-window', 'https://www.bilibili.com/'],
          { shell: false, stdio: 'ignore', windowsHide: false });
        expect(sender.status()).toMatchObject({ordinaryLogin:true, loginOpen:true});
        await expect(sender.openOrdinaryEdge()).rejects.toMatchObject({kind:'rejected'});
        await expect(sender.check(target)).rejects.toMatchObject({kind:'auth'});
        await expect(sender.finishLogin()).rejects.toThrow('请先关闭');
        expect(launch).not.toHaveBeenCalled();
        await sender.closeLogin();
        expect(sender.status().loginOpen).toBe(false);
        expect(saved).not.toHaveBeenCalled();
        await sender.openOrdinaryEdge();
        child.exitCode = 0;
        let mid = 43;
        vi.spyOn(ctx.request, 'get').mockResolvedValue({
          ok: () => true, text: async () => JSON.stringify({code:0,data:{isLogin:true, mid}}),
        } as Awaited<ReturnType<typeof ctx.request.get>>);
        await expect(sender.finishLogin()).rejects.toThrow('账号不同');
        await expect(sender.finishLogin()).rejects.toThrow('账号不同');
        expect(launch.mock.calls[0][0]).toBe('base-edge-bili');
        expect(launch.mock.calls[0][1]).toMatchObject({
          executablePath: edge, headless: false, chromiumSandbox: true, viewport: null,
          args: ['--user-data-dir=' + resolve('base-edge-bili'), '--no-first-run', '--disable-sync', '--new-window', '--remote-debugging-pipe', 'about:blank'],
        });
        expect(saved).not.toHaveBeenCalled();
        mid = 42;
        await ctx.addCookies(Object.entries({SESSDATA:'valid',bili_jct:'csrf',DedeUserID:'42'})
          .map(([name,value]) => ({name,value,domain:'.bilibili.com',path:'/',secure:true})));
        await expect(sender.finishLogin()).resolves.toMatchObject({account:{id:'42'}});
        expect(saved).toHaveBeenCalledOnce();
      } finally {
        spawn.mockRestore();
        launch.mockRestore();
        await sender.stop();
        await ctx.close();
      }
    });
  it('keeps official windows isolated without importing a previous login or saving a different account', async () => {
    const ctx = await browser.newContext();
    const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx);
    const save = vi.fn(), writes = vi.spyOn(ctx, 'addCookies');
    const source = 'SESSDATA=approved; bili_jct=csrf; DedeUserID=42';
    const sender = new BilibiliBrowserSender('base', () => source, save, () => findBrowserExecutable()!,
      () => true, () => true, () => 128, () => true);
    try {
      await ctx.setOffline(true);
      await ctx.route('**/*', r => r.fulfill({ body: '<div/>', contentType: 'text/html' }));
      await sender.openLogin();
      const nav = vi.spyOn(ctx.request, 'get').mockResolvedValue({
        ok: () => true, text: async () => JSON.stringify({data:{isLogin:true,mid:43,uname:'其他'}})
      } as Awaited<ReturnType<typeof ctx.request.get>>);
      await expect(sender.finishLogin('42')).rejects.toMatchObject({kind:'auth'});
      expect(sender.status().loginOpen).toBe(true);
      nav.mockRestore();
      await sender.closeLogin();
      const clean = await browser.newContext();
      await clean.setOffline(true);
      const secondWrites = vi.spyOn(clean, 'addCookies');
      launch.mockResolvedValue(clean);
      await expect(sender.check(target)).rejects.toThrow('专用窗口尚未登录');
      expect(launch.mock.calls[0][0]).toMatch(/^base-(chrome|chromium|edge)$/);
      expect(launch.mock.calls[1][0]).toEqual(launch.mock.calls[0][0]);
      for (const [, options] of launch.mock.calls) {
        expect(options?.chromiumSandbox).toBe(process.platform === 'win32');
        expect(options?.args).not.toContain('--no-sandbox');
      }
      expect(launch.mock.calls[1][1]?.headless).toBe(false);
      expect(launch.mock.calls[1][1]?.args).not.toContain('--start-minimized');
      expect(writes).not.toHaveBeenCalled();
      expect(secondWrites).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
    } finally {
      launch.mockRestore();
      await sender.stop();
      await ctx.close();
    }
  });
  it.each(['www-only','conflict','both'] as const)('only saves a website login the sender can use (%s)', async mode => {
    const ctx = await browser.newContext();
    await ctx.setOffline(true);
    const launch = vi.spyOn(chromium,'launchPersistentContext').mockResolvedValue(ctx);
    const save = vi.fn();
    const sender = new BilibiliBrowserSender('base', () => 'old', save, () => findBrowserExecutable()!,
      () => true, () => true, () => 128, () => true);
    try {
      await ctx.route('**/*', route => route.fulfill({ contentType:'text/html', body:'<body></body>' }));
      await sender.openLogin();
      const domain = mode === 'www-only' ? 'www.bilibili.com' : '.bilibili.com';
      await ctx.addCookies(Object.entries({SESSDATA:'signed-in',bili_jct:'csrf',DedeUserID:'42'})
        .map(([name,value]) => ({name,value,domain,path:'/',secure:true})));
      if (mode === 'conflict') await ctx.addCookies([{
        name:'SESSDATA',value:'conflicting',domain:'api.bilibili.com',path:'/x/v2/reply/',secure:true,
      }]);
      vi.spyOn(ctx.request,'get').mockResolvedValue({
        ok:()=>true, text:async()=>JSON.stringify({code:0,data:{isLogin:true,mid:42}}),
      } as Awaited<ReturnType<typeof ctx.request.get>>);
      if (mode === 'both') {
        await expect(sender.finishLogin('42')).resolves.toMatchObject({account:{id:'42'}});
        expect(save).toHaveBeenCalledOnce();
      } else {
        await expect(sender.finishLogin('42')).rejects.toMatchObject({kind:'auth'});
        expect(save).not.toHaveBeenCalled();
        expect(sender.status().loginOpen).toBe(true);
      }
    } finally {
      launch.mockRestore();
      await sender.stop();
      await ctx.close();
    }
  });
  it.each(['check', 'refused', 'challenge', 'official-child', 'child-refused'] as const)('keeps comment startup scoped and never posts on %s', async mode => {
    const withChildren = mode === 'official-child' || mode === 'child-refused';
    const ctx = await browser.newContext();
    await ctx.setOffline(true);
    const source = 'SESSDATA=approved; bili_jct=csrf; DedeUserID=42';
    await ctx.addCookies(source.split('; ').map(pair => {
      const [name,value] = pair.split('=');
      return {name,value,domain:'.bilibili.com',path:'/',secure:true};
    }));
    const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx);
    const sender = new BilibiliBrowserSender('base', () => source, () => {}, () => findBrowserExecutable()!,
      () => true, () => true, () => 128, () => true);
    const writes: string[] = [];
    const top = { ...target, parent:'0', root:'0' };
    const headers = {'access-control-allow-origin':'https://www.bilibili.com','access-control-allow-credentials':'true'};
    try {
      await ctx.route('**/*', async route => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() === 'POST') {
          writes.push(path);
          const refused = mode === 'refused' || (mode === 'child-refused' && path.endsWith('/ExClimbCongLing'));
          return route.fulfill({headers, status: refused ? 403 : 200, json:{code:0}});
        }
        if (path === '/x/web-interface/nav') return route.fulfill({headers, json:{code:0,data:{isLogin:true,mid:42}}});
        if (path === '/correspond/component' || path === '/unrelated/component')
          return route.fulfill({contentType:'text/html',body:`<script>
            fetch('https://api.bilibili.com/x/internal/gaia-gateway/ExClimbCongLing',
              {method:'POST',body:'test'}).catch(()=>{}).finally(()=>parent.postMessage('done','*'));
          </script>`});
        return route.fulfill({contentType:'text/html',body:`
          ${withChildren ? `<script>
            let count=0;
            onmessage=e=>{if(e.data==='done' && ++count===2)document.querySelector('bili-comments').removeAttribute('hidden')};
          </script><iframe src="/correspond/component"></iframe><iframe src="/unrelated/component"></iframe>` : ''}
          <bili-comments ${withChildren ? 'hidden' : ''}>
          <bili-comments-header-renderer><bili-comment-box><textarea></textarea><div id="pub"><button>发布</button></div></bili-comment-box></bili-comments-header-renderer>
          </bili-comments>
          <script>
            for (const path of ['internal/gaia-gateway/ExClimbWuzhi','internal/gaia-gateway/unrelated','dynamic/feed/create/dyn','v2/reply/add']) {
              const xhr = new XMLHttpRequest();
              xhr.open('POST','https://api.bilibili.com/x/'+path);
              xhr.send('body');
            }
          </script>
          ${mode === 'challenge' ? '<div class="geetest_panel">验证</div>' : ''}`});
      });
      if (mode === 'official-child') {
        await expect(sender.check(top)).resolves.toMatchObject({ready:true});
        expect(sender.status().detail).toContain('只读检查，已阻止 2 个原页请求');
        expect(sender.status().detail).toContain('来自子页面');
        expect(writes).toEqual([]);
      } else if (mode === 'child-refused') {
        await expect(sender.send(top, text, undefined, '42')).rejects.toThrow('初始化未完成');
        expect(writes.sort()).toEqual(['/x/internal/gaia-gateway/ExClimbCongLing','/x/internal/gaia-gateway/ExClimbWuzhi']);
      } else if (mode === 'check') {
        await expect(sender.check(top)).resolves.toMatchObject({ready:true});
        expect(sender.status().detail).toContain('只读检查，已阻止 1 个原页请求');
        expect(sender.status().detail).toContain('已阻止 1 个未识别的网关请求');
        expect(writes).toEqual([]);
      } else {
        await expect(sender.send(top, text, undefined, '42')).rejects.toThrow(mode === 'refused' ? '初始化未完成' : '人工验证');
        expect(writes).toEqual(['/x/internal/gaia-gateway/ExClimbWuzhi']);
      }
    } finally {
      launch.mockRestore();
      await sender.stop();
      await ctx.close();
    }
  });
  it.each(['same', 'child', 'wrong', 'changed-login'] as const)('checks the work and both session domains after av to BV navigation (%s)', async mode => {
    const ctx = await browser.newContext();
    await ctx.setOffline(true);
    const source = 'SESSDATA=approved; bili_jct=csrf; DedeUserID=42';
    await ctx.addCookies(source.split('; ').map(pair => {
      const [name, value] = pair.split('=');
      return { name, value, domain: '.bilibili.com', path: '/', secure: true };
    }));
    const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx);
    const sender = new BilibiliBrowserSender('base', () => source, () => {}, () => findBrowserExecutable()!,
      () => true, () => true, () => 128, () => true);
    const writes: string[] = [];
    try {
      await ctx.route('**/*', async route => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().method() === 'POST') {
          writes.push(path);
          return route.abort();
        }
        if (path === '/x/web-interface/nav') {
          if (mode === 'changed-login') await ctx.addCookies([{
            name: 'DedeUserID', value: '43', domain: 'api.bilibili.com', path: '/', secure: true,
          }]);
          return route.fulfill({ headers: {'access-control-allow-origin':'https://www.bilibili.com',
            'access-control-allow-credentials':'true'}, json:{code:0,data:{isLogin:true,mid:42}} });
        }
        if (path === '/x/v2/reply/reply') return route.fulfill({
          headers:{'access-control-allow-origin':'https://www.bilibili.com','access-control-allow-credentials':'true'},
          json:{code:0,data:{root:{rpid:100,oid:99,mid:55,state:0,content:{message:'原楼'}},page:{count:0},replies:[]}},
        });
        return route.fulfill({contentType:'text/html', body:`<bili-comments data-params="1,${mode === 'wrong' ? 98 : 99}">
          <bili-comment-renderer><bili-comment-action-buttons-renderer><div id="reply"><button>reply</button></div></bili-comment-action-buttons-renderer></bili-comment-renderer>
          <bili-comment-box><textarea></textarea><div id="pub"><button>send</button></div></bili-comment-box>
          </bili-comments><script>
            history.replaceState(null,'','/video/BV1zuUqzrEdt');
            document.querySelector('bili-comment-renderer').data={rpid_str:'100'};
            document.querySelector('#reply button').onclick=async()=>{
              const source = ${mode === 'child'} ? document.body.appendChild(document.createElement('iframe')).contentWindow : window;
              await source.fetch('https://api.bilibili.com/x/internal/gaia-gateway/ExClimbCongLing',
                {method:'POST',body:'test'}).catch(()=>{});
              document.querySelector('bili-comment-box').reply={rpid_str:'100',root_str:'0'};
            };
          </script>`});
      });
      const checking = sender.check({...target, parent:'100'});
      if (mode === 'wrong') await expect(checking).rejects.toThrow('评论区与目标作品不符');
      else if (mode === 'changed-login') await expect(checking).rejects.toThrow('检查期间登录已变化');
      else if (mode === 'child') {
        await expect(checking).resolves.toMatchObject({ready:true,detail:expect.stringContaining('来自子页面')});
        expect(sender.status().detail).not.toContain('只读检查，已阻止');
      }
      else await expect(checking).resolves.toMatchObject({ready:true,detail:expect.stringContaining('其中 1 个在加载后发起')});
      expect(writes).toEqual([]);
    } finally {
      launch.mockRestore();
      await sender.stop();
      await ctx.close();
    }
  });
  it.each([false, true])('verifies home then loads the exact child once and only publishes there (collapsed=%s)', async collapsed => {
    const ctx = await browser.newContext();
    await ctx.setOffline(true);
    const source = 'SESSDATA=approved; bili_jct=csrf; DedeUserID=42';
    await ctx.addCookies(source.split('; ').map(s => {
      const [name, value] = s.split('=');
      return {name,value,domain:'.bilibili.com',path:'/',secure:true};
    }));
    const urls: URL[] = [], documents: string[] = [], forms: URLSearchParams[] = [];
    let playerRequests = 0;
    const pageWrites: string[] = [];
    let rendered = false;
    const refreshed = new Set<Page>();
    ctx.on('page', page => page.on('console', event => {
      if (event.text() === 'reply-view-updated') {
        rendered = true;
        refreshed.add(page);
      }
    }));
    const cors = {'access-control-allow-origin':'https://www.bilibili.com',
      'access-control-allow-credentials':'true'};
    let official = true;
    const launch = vi.spyOn(chromium,'launchPersistentContext').mockResolvedValue(ctx);
    const sender = new BilibiliBrowserSender('base', () => source, () => {}, () => findBrowserExecutable()!,
      () => true, () => true, () => 128, () => official, aid => aid === '99' ? 'BV1zuUqzrEdt' : undefined);
    try {
      await ctx.route('**/*', async route => {
        const url = new URL(route.request().url());
        if (route.request().isNavigationRequest()) documents.push(url.pathname);
        if (url.hostname === 'test.bilivideo.com') {
          playerRequests++;
          return route.fulfill({body:''});
        }
        if (url.pathname.startsWith('/x/internal/gaia-gateway/')) {
          pageWrites.push(route.request().postData() ?? '');
          return route.fulfill({headers:cors,json:{code:0}});
        }
        if (url.pathname === '/x/web-interface/nav') return route.fulfill({
          json:{code:0,data:{isLogin:true,mid:42}},headers:{'access-control-allow-origin':'https://www.bilibili.com',
            'access-control-allow-credentials':'true'}
        });
        if (url.pathname === '/x/v2/reply/add') {
          forms.push(new URLSearchParams(route.request().postData()!));
          return route.fulfill({headers:cors,json:{code:0,data:{rpid_str:'999',reply:{state:0}}}});
        }
        if (url.pathname === '/x/v2/reply/reply') {
          await new Promise(resolve => setTimeout(resolve, 650));
          return route.fulfill({headers:cors,json:{code:0,data:{replies:[{rpid_str:'999'}]}}});
        }
        if (!url.pathname.startsWith('/video/')) return route.fulfill({body:'<html></html>',contentType:'text/html'});
        urls.push(url);
        const child = !collapsed || url.searchParams.get('comment_secondary_id') === '101';
        return route.fulfill({contentType:'text/html',body:`<bili-comments data-params="1,99">
          <img src="https://test.bilivideo.com/player.png">
          <bili-comment-reply-renderer><bili-comment-action-buttons-renderer><div id="reply"><button>回复</button></div></bili-comment-action-buttons-renderer></bili-comment-reply-renderer>
          <bili-comment-box><textarea></textarea><div id="pub"><button>发布</button></div></bili-comment-box>
          </bili-comments><script>
          function initPage(value) {
            const r=new XMLHttpRequest();
            r.open('POST','https://api.bilibili.com/x/internal/gaia-gateway/ExClimbCongLing');
            r.send(value);
          }
          initPage('load');
          fetch('https://api.bilibili.com/x/v2/reply/add',{method:'POST',body:'too-early'}).catch(()=>{});
          const row=document.querySelector('bili-comment-reply-renderer');
          row.data={rpid_str:'${child?'101':'102'}'};
          const box=document.querySelector('bili-comment-box');
          document.querySelector('#reply button').onclick=()=>{box.reply={root_str:'100',rpid_str:row.data.rpid_str}};
          document.querySelector('#pub button').onclick=()=>{
            initPage('after-edit');
            fetch('https://api.bilibili.com/x/v2/reply/add',{method:'POST',body:new URLSearchParams({
              type:'1',oid:'99',root:'100',parent:box.reply.rpid_str,message:document.querySelector('textarea').value})})
              .then(result => result.json()).then(async result => {
                // Real refreshes can start well after a local echo and 500 ms of silence.
                await new Promise(resolve => setTimeout(resolve, 850));
                initPage('after-receipt');
                fetch('https://api.bilibili.com/x/internal/gaia-gateway/unrelated',{method:'POST',body:'unknown'}).catch(()=>{});
                fetch('https://api.bilibili.com/x/v2/reply/add',{method:'POST',body:'repeated'}).catch(()=>{});
                const list = await (await fetch('https://api.bilibili.com/x/v2/reply/reply?oid=99&root=100')).json();
                if (list.data.replies[0].rpid_str === result.data.rpid_str)
                  requestAnimationFrame(() => console.log('reply-view-updated'));
              });
            row.data={rpid_str:'999'};
          };
        </script>`});
      });
      expect((await sender.send(target, text, undefined, '42')).receiptId).toBe('999');
      expect(launch.mock.calls[0][1]?.viewport).toBeNull();
      expect(documents).toEqual(['/', '/video/av99/']);
      expect(sender.status().detail).toContain('首页核对账号');
      expect(playerRequests).toBeGreaterThan(0);
      expect(urls.map(url=>url.searchParams.get('comment_secondary_id'))).toEqual(['101']);
      expect(urls.every(url=>url.searchParams.get('comment_root_id')==='100')).toBe(true);
      expect(forms).toHaveLength(1);
      expect(forms[0].get('parent')).toBe('101');
      const [resultPage] = ctx.pages();
      // A network request never includes the page's #reply anchor.
      expect(resultPage.url()).toBe(urls.at(-1)!.href + '#reply101');
      expect(sender.status().busy).toBe(false);
      expect(sender.status().detail).toContain('官网初始化请求已完成');
      if (!collapsed) {
        // Queue another task as soon as the receipt arrives. A local echo alone
        // must not cause the original page to close before its delayed refresh.
        expect(rendered).toBe(false);
        await sender.send(target, '第二次离线检查', undefined, '42');
        expect(refreshed.has(resultPage)).toBe(true);
        expect(pageWrites.slice(0, 3)).toEqual(['load', 'after-edit', 'after-receipt']);
        expect(launch).toHaveBeenCalledOnce();
        expect(forms.map(f => f.get('message'))).toEqual([text, '第二次离线检查']);
        expect(sender.activity().recent.map(r => r.reused)).toEqual([true, false]);
        expect(resultPage.isClosed()).toBe(true);
        expect(ctx.pages()).toHaveLength(1);
        expect(ctx.pages()[0].url()).toBe(urls.at(-1)!.href + '#reply101');
        // Invalidate the session while the final account read is in flight.
        // The request must not leave the page even if it returned the old UID.
        const cookies = ctx.cookies.bind(ctx);
        let checks = 0;
        vi.spyOn(ctx, 'cookies').mockImplementation(async urls => {
          const jar = await cookies(urls);
          // Session on open, after home, before click and at dispatch.
          if (typeof urls === 'string' && urls.endsWith('/x/v2/reply/add') && ++checks === 4)
            await sender.invalidate();
          return jar;
        });
        await expect(sender.send(target, '此条必须拦下', undefined, '42'))
          .rejects.toThrow('账号或权限未能核实');
        expect(checks).toBe(4);
        expect(forms).toHaveLength(2);
        expect(sender.status().running).toBe(false);
      } else {
        await vi.waitFor(() => expect(refreshed.has(resultPage)).toBe(true), { timeout: 4000 });
        expect(pageWrites).toEqual([...urls.map(() => 'load'), 'after-edit', 'after-receipt']);
        expect(sender.status().detail).toContain('已阻止 1 个未识别的网关请求');
        expect(sender.status().detail).toContain('原楼已显示');
        // Closing the visible page after receipt must not cause another submission.
        await resultPage.close();
        expect(forms).toHaveLength(1);
        expect(sender.status().ready).toBe(true);
      }
      official = false;
      expect(sender.status().detail).toBeUndefined();
    } finally {
      launch.mockRestore();
      await sender.stop();
      await ctx.close();
    }
  },15000);
  it.each(['reply', 'edge', 'edge-check', 'edge-changed', 'edge-duplicate', 'edge-invalid-count', 'edge-no-thread', 'edge-account', 'edge-session', 'after-feed', 'refused', 'edited', 'challenge', 'home-challenge', 'wrong-user'] as const)('settles the official editor before one submission (%s)', async mode => {
    const edge = mode.startsWith('edge') && process.platform === 'win32' && /msedge\.exe$/i.test(findBilibiliExecutable() ?? '');
    if (mode.startsWith('edge') && !edge) return;
    const source = 'SESSDATA=approved; bili_jct=y; DedeUserID=42';
    const events: string[] = [];
    const visits: string[] = [];
    const reads: string[] = [];
    const readStages: string[] = [];
    const forms: Record<string, string>[] = [];
    const makeSession = async () => {
      const ctx = await browser.newContext();
      await ctx.setOffline(true);
      await ctx.addCookies(source.split('; ').map(pair => {
        const [name, value] = pair.split('=');
        return { name, value, domain: '.bilibili.com', path: '/', secure: true };
      }));
      const headers = {'access-control-allow-origin':'https://www.bilibili.com','access-control-allow-credentials':'true'};
      await ctx.route('**/*', async route => {
        const path = new URL(route.request().url()).pathname;
        if (route.request().isNavigationRequest()) visits.push(path + new URL(route.request().url()).search);
        if (edge && (path === '/x/web-interface/nav' || path === '/x/v2/reply/reply')) return route.abort();
        if (path === '/x/web-interface/nav') return route.fulfill({headers,json:{code:0,data:{isLogin:true,mid:mode === 'wrong-user' ? 43 : 42}}});
        if (path === '/' && mode === 'home-challenge')
          return route.fulfill({contentType:'text/html',body:'<div class="geetest_panel">验证</div>'});
        if (path === '/') return route.fulfill({contentType:'text/html',body:`<script>
          fetch('/early',{method:'POST'}).catch(()=>{}).finally(()=>{
            document.body.innerHTML='<div class="feed-card"><a href="/video/BV1zuUqzrEdt/">作品</a></div>';
          });
        </script><body></body>`});
        if (path === '/early') {
          events.push('feed-write');
          return route.fulfill({body:''});
        }
        if (path === '/x/internal/gaia-gateway/ExClimbCongLing') {
          events.push('editor-start');
          await new Promise(resolve => setTimeout(resolve, 550));
          if (mode === 'edited' || mode === 'challenge') {
            await route.request().frame().evaluate(change => {
              if (change === 'edited') document.querySelector('textarea')!.value = 'changed';
              else document.body.insertAdjacentHTML('beforeend','<div class="geetest_panel">验证</div>');
            }, mode);
          }
          events.push('editor-done');
          return route.fulfill({headers,status:mode === 'refused' ? 403 : 200,json:{code:0}});
        }
        if (path === '/x/v2/reply/add') {
          events.push('submit');
          const form = Object.fromEntries(new URLSearchParams(route.request().postData() ?? ''));
          forms.push(form);
          const reply = {state:0, mid:42, type:1, oid:99, root:100, parent:100, content:{message:form.message}};
          return route.fulfill({headers,json:{code:0,data:{rpid_str:'88',reply}}});
        }
        if (!path.startsWith('/video/')) return route.abort();
        return route.fulfill({contentType:'text/html',body:`
          <bili-comments data-params="1,99"><bili-comment-renderer>
          <bili-comment-action-buttons-renderer><div id="reply"><button>回复</button></div></bili-comment-action-buttons-renderer>
          </bili-comment-renderer><bili-comment-box><textarea></textarea><div id="pub"><button>发布</button></div></bili-comment-box></bili-comments>
          <script>
            document.querySelector('bili-comment-renderer').data={rpid_str:'100'};
            document.querySelector('#reply button').onclick=()=>{
              const player=document.createElement('video');
              player.pause=()=>player.dataset.paused='yes';
              document.body.append(player);
              player.dispatchEvent(new Event('play'));
              if (!player.dataset.paused) return;
              fetch('https://api.bilibili.com/x/internal/gaia-gateway/ExClimbCongLing',{method:'POST',body:'editor'});
              document.querySelector('bili-comment-box').reply={root_str:'0',rpid_str:'100'};
            };
            document.querySelector('#pub button').onclick=()=>fetch('https://api.bilibili.com/x/v2/reply/add',{
              method:'POST',body:new URLSearchParams({type:'1',oid:'99',root:'100',parent:'100',message:document.querySelector('textarea').value})});
          </script>`});
      });
      return ctx;
    };
    const player = await makeSession(), feed = mode === 'after-feed' ? await makeSession() : undefined;
    const login = mode === 'edge' ? await makeSession() : undefined;
    if (login) {
      await login.route('https://www.bilibili.com/', r => r.fulfill({ contentType:'text/html', body:'<main>账号</main>' }));
      vi.spyOn(login.request, 'get').mockResolvedValue({
        ok: () => true, text: async () => JSON.stringify({code:0,data:{isLogin:true,mid:42}}),
      } as Awaited<ReturnType<typeof login.request.get>>);
    }
    const disposed = vi.fn(async () => {});
    const externalRead = vi.spyOn(player.request, 'get').mockImplementation(async url => {
      const path = new URL(url).pathname;
      reads.push(path);
      readStages.push(visits.length ? 'video' : 'before-video');
      if (mode === 'edge-session' && reads.length === 2) await player.clearCookies();
      const data = path === '/x/web-interface/nav' ? { isLogin:true, mid:mode === 'edge-account' ? 43 : 42 } : {
        root: { rpid:100, oid:99, mid:55, state:0, content:{message:'原楼'} },
        page: { count: mode === 'edge-duplicate' || (mode === 'edge-changed' && reads.length > 2) ? 1 : 0 },
        replies: mode === 'edge-duplicate' ? [{mid:42,parent:100}] :
          mode === 'edge-invalid-count' || (mode === 'edge-changed' && reads.length > 2) ? [{mid:49,parent:100}] : [],
      };
      const body = mode === 'edge-no-thread' && path === '/x/v2/reply/reply'
        ? '<title>请核对账号</title>' : JSON.stringify({code:0,data});
      return {ok:()=>true, text:async()=>body, dispose:disposed} as any;
    });
    const launch = vi.spyOn(chromium,'launchPersistentContext');
    if (feed) launch.mockResolvedValueOnce(feed);
    if (login) launch.mockResolvedValueOnce(login);
    launch.mockResolvedValue(player);
    const save = vi.fn();
    const sender = new BilibiliBrowserSender('base', () => source, save, () => edge ? findBilibiliExecutable()! : findBrowserExecutable()!,
      () => true, () => true, () => 128, () => true, () => 'BV1zuUqzrEdt');
    try {
      if (login) {
        await sender.openLogin();
        await sender.finishLogin('42');
        expect(save).toHaveBeenCalledOnce();
        expect(sender.status().running).toBe(false);
      }
      if (feed) {
        await feed.clearCookies();
        await feed.addCookies([{ name:'buvid3', value:'read-only-device', domain:'.bilibili.com', path:'/' }]);
        expect(await sender.nextRecommendation([])).toBe('BV1zuUqzrEdt');
        expect(save).not.toHaveBeenCalled();
        expect(launch.mock.calls[0][0]).toBe('');
        expect(launch.mock.calls[0][1]?.serviceWorkers).toBe('block');
      }
      visits.length = 0;
      if (mode === 'edge-check') {
        await expect(sender.check({...target,parent:'100'})).resolves.toMatchObject({ ready: true });
        expect(readStages).toEqual(['before-video','before-video','video','video']);
        expect(disposed).toHaveBeenCalledTimes(4);
        expect(events).toEqual([]);
        return;
      }
      const send = sender.send({...target,parent:'100'},text,undefined,'42');
      if (mode === 'edge-invalid-count') {
        await expect(send).rejects.toThrow('原评论已变化或不可见');
        expect(visits).toEqual([]);
        expect(events).toEqual([]);
        return;
      }
      if (mode === 'edge-no-thread' || mode === 'edge-account' || mode === 'edge-session') {
        await expect(send).rejects.toThrow(mode === 'edge-no-thread' ? '未能核实账号或原楼'
          : mode === 'edge-account' ? '绑定的账号不符' : '登录已变化');
        expect(events).toEqual([]);
        expect(visits).toEqual([]);
        expect(disposed).toHaveBeenCalledTimes(mode === 'edge-account' ? 1 : 2);
        expect(save).not.toHaveBeenCalled();
        return;
      }
      if (mode === 'edge-duplicate' || mode === 'edge-changed') {
        await expect(send).rejects.toThrow(mode === 'edge-duplicate' ? '不重复提交' : '编辑期间');
        expect(reads.length).toBe(mode === 'edge-duplicate' ? 2 : 4);
        expect(events).not.toContain('submit');
        return;
      }
      if (mode === 'home-challenge' || mode === 'wrong-user') {
        await expect(send).rejects.toMatchObject({kind:'auth'});
        expect(visits).toEqual(['/']);
        expect(events).toEqual([]);
        return;
      }
      if (mode === 'refused' || mode === 'edited' || mode === 'challenge') {
        await expect(send).rejects.toThrow(mode === 'challenge' ? '人工验证' : mode === 'edited' ? '输入框发生变化' : '编辑');
        expect(events).toEqual(['editor-start','editor-done']);
      } else {
        await expect(send).resolves.toMatchObject({receiptId:'88'});
        expect(sender.status().detail).toContain('发布前已完成 1 个编辑阶段的官网请求');
        expect(events).toEqual(['editor-start','editor-done','submit']);
      }
      if (edge) {
        expect(forms).toEqual([{type:'1',oid:'99',root:'100',parent:'100',message:text}]);
        expect(await send).toMatchObject({replyCheck:'matched',edgeReview:{entry:'BV',empty:true,isolated:true}});
        expect(launch.mock.calls.map(call=>call[0])).toEqual(['base-edge-bili','base-edge-bili']);
        expect(readStages).toEqual(['before-video','before-video','video','video']);
        expect(disposed).toHaveBeenCalledTimes(4);
        for (const [url, options] of externalRead.mock.calls) {
          expect(new URL(url).origin).toBe('https://api.bilibili.com');
          expect(options).toMatchObject({maxRedirects:0, headers:{Referer:'https://www.bilibili.com/'}});
          if (url.endsWith('/reply/reply')) expect(options?.params).toEqual({oid:'99',type:1,root:'100',pn:1,ps:20});
        }
        expect(reads).toEqual(['/x/web-interface/nav','/x/v2/reply/reply','/x/web-interface/nav','/x/v2/reply/reply']);
        expect(sender.status().detail).toContain('预览并复核原楼');
        expect(visits).toEqual(['/video/BV1zuUqzrEdt/?autoplay=0&comment_root_id=100']);
        expect(launch.mock.calls[0][0]).toBe('base-edge-bili');
        expect(launch.mock.calls[0][1]).toMatchObject({
          headless: false, chromiumSandbox: true, viewport: null,
          args: ['--user-data-dir=' + resolve('base-edge-bili'), '--no-first-run', '--disable-sync', '--new-window', '--remote-debugging-pipe', 'about:blank'],
        });
      } else expect(visits).toEqual(['/', '/video/av99/?autoplay=0&comment_root_id=100&comment_secondary_id=100']);
    } finally {
      launch.mockRestore();
      await sender.stop();
      await Promise.all([player.close(),feed?.close(),login?.close()]);
    }
  });
  it('isolates read routes, rechecks identity on a warm page and releases it before login', async () => {
    const writes: string[] = [];
    const makeContext = async () => {
      const ctx = await browser.newContext();
      await ctx.setOffline(true);
      await ctx.route('**/*', route => {
        const path = new URL(route.request().url()).pathname;
        if (path === '/early') {
          writes.push(route.request().method());
          return route.fulfill({body:''});
        }
        if (path === '/x/web-interface/nav') return route.fulfill({
          json:{code:0,data:{isLogin:true,mid:42}},headers:{
            'access-control-allow-origin':'https://www.bilibili.com',
            'access-control-allow-credentials':'true',
          }});
        return route.fulfill({contentType:'text/html',body:`<script>fetch('/early',{method:'POST'}).catch(()=>{})</script>
          <div class="feed-card"><a href="/video/BV1zuUqzrEdt/">作品</a><a href="/video/BV1KeCmzqEqT/">作品二</a></div>
          <bili-comments><bili-comments-header-renderer><bili-comment-box><textarea></textarea>
          <div id="pub"><button>发送</button></div></bili-comment-box></bili-comments-header-renderer></bili-comments>`});
      });
      return ctx;
    };
    const read = await makeContext(), check = await makeContext(), login = await makeContext();
    const launch = vi.spyOn(chromium, 'launchPersistentContext')
      .mockResolvedValueOnce(read).mockResolvedValueOnce(check).mockResolvedValueOnce(login);
    const sender = new BilibiliBrowserSender('unused', () => 'SESSDATA=x; bili_jct=y; DedeUserID=42',
      () => {}, () => findBrowserExecutable()!);
    const top = { ...target, root: '0', parent: '0' };
    try {
      // The first read only caches one card. The next call reuses the browser, not the card.
      expect(await sender.nextRecommendation(['BV1KeCmzqEqT'])).toBe('BV1zuUqzrEdt');
      expect(await sender.nextRecommendation([])).toBe('BV1KeCmzqEqT');
      expect(writes).toEqual([]);
      expect(sender.status()).toMatchObject({ busy:false, running:true });
      await sender.check(top);
      expect(read.pages()).toHaveLength(0);
      await sender.check(top);
      expect(sender.activity().recent.map(r => r.reused)).toEqual([true,false,true,false]);
      expect(writes).toEqual([]);
      expect(launch).toHaveBeenCalledTimes(2);
      await sender.openLogin();
      expect(check.pages()).toHaveLength(0);
      expect(sender.status().loginOpen).toBe(true);
      expect(launch).toHaveBeenCalledTimes(3);
      await sender.stop();
      expect(sender.status()).toMatchObject({ running:false, loginOpen:false });
    } finally {
      launch.mockRestore();
      await sender.stop();
      await Promise.all([read.close(), check.close(), login.close()]);
    }
  });
  it('never saves old credentials if logout happens while reading the final browser cookies', async () => {
    const ctx = await browser.newContext();
    await ctx.setOffline(true);
    const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx);
    let source = 'SESSDATA=test; bili_jct=csrf; DedeUserID=42';
    const save = vi.fn(), sender = new BilibiliBrowserSender('unused', () => source, save, () => findBrowserExecutable()!);
    const cookies = ctx.cookies.bind(ctx);
    let calls = 0;
    vi.spyOn(ctx, 'cookies').mockImplementation(async urls => {
      const result = await cookies(urls);
      if (++calls === 3) source = '';
      return result;
    });
    try {
      await ctx.route('**/*', route => route.request().url().includes('/web-interface/nav')
        ? route.fulfill({ json: { code: 0, data: { isLogin: true, mid: 42 } }, headers: {
          'access-control-allow-origin': 'https://www.bilibili.com',
          'access-control-allow-credentials': 'true',
        } }) : route.fulfill({body:'<div/>', contentType:'text/html'}));
      // Read-only checks never write credentials. Exercise the publishing path up to logout.
      await expect(sender.send(target, text, undefined, '42')).rejects.toThrow('核对期间登录已变化');
      expect(save).not.toHaveBeenCalled();
      expect(sender.status().running).toBe(false);
    } finally {
      launch.mockRestore();
      await sender.stop();
      await ctx.close();
    }
  });
  it('raises the Bilibili login window without refreshing the page', async () => {
    const ctx = await browser.newContext();
    await ctx.route('**/*', route => route.fulfill({ body: '<input>', contentType: 'text/html' }));
    const launch = vi.spyOn(chromium, 'launchPersistentContext').mockResolvedValue(ctx);
    const sender = new BilibiliBrowserSender('unused', () => '', () => {}, () => findBrowserExecutable()!);
    try {
      await sender.openLogin();
      const page = ctx.pages()[0];
      const front = vi.spyOn(page, 'bringToFront');
      await page.locator('input').fill('still here');
      await sender.openLogin();
      expect(front).toHaveBeenCalledOnce();
      expect(await page.locator('input').inputValue()).toBe('still here');
      expect(launch).toHaveBeenCalledOnce();
    } finally {
      launch.mockRestore();
      await ctx.close();
    }
  });
  async function fixture(
    options: {
      wrongParent?: boolean;
      missingCode?: boolean;
      httpStatus?: number;
      responseDelay?: number;
      prefix?: string;
      reject?: boolean;
      timeout?: boolean;
      dynamic?: boolean;
      wrongResource?: boolean;
      twice?: boolean;
      successToast?: string;
    } = {},
  ) {
    const page = await browser.newPage();
    await page.context().setOffline(true);
    let accepted = 0;
    await page.route('**/*', async (route) => {
      if (route.request().url().includes('/x/v2/reply/add')) {
        accepted++;
        if (options.responseDelay) await new Promise(resolve => setTimeout(resolve, options.responseDelay));
        if (options.timeout) return route.abort();
        if (options.missingCode) return route.fulfill({ json: { data: {} } });
        return route.fulfill({
          status: options.httpStatus ?? 200,
          contentType: 'application/json',
          body: JSON.stringify(
            options.reject
              ? { code: 12015, message: '请完成验证' }
              : { code: 0, data: { rpid_str: '1234567890123456789', reply: {
                  ...target, mid: 42, state: 0, content: { message: text } },
                  success_toast: { text: options.successToast } } },
          ),
        });
      }
      await route.fulfill({
        contentType: 'text/html',
        body: `<html><body><bili-comments ${options.dynamic ? 'data-params="11,' + (options.wrongResource ? '98' : '99') + '"' : ''}><bili-comment-renderer></bili-comment-renderer><bili-comment-box></bili-comment-box></bili-comments><script>
        const renderer=document.querySelector('bili-comment-renderer');renderer.data={rpid_str:'101',root_str:'100'};
        renderer.attachShadow({mode:'open'}).innerHTML='<bili-comment-action-buttons-renderer><div id="reply"><button>回复</button></div></bili-comment-action-buttons-renderer>';
        const box=document.querySelector('bili-comment-box');box.reply={rpid_str:'101',root_str:'100'};box.placeholder=${JSON.stringify(options.prefix ?? '')};
        box.attachShadow({mode:'open'}).innerHTML='<textarea></textarea><div id="pub"><button>发布</button></div>';
        box.shadowRoot.querySelector('button').onclick=()=>{const request=()=>fetch('https://api.bilibili.com/x/v2/reply/add',{method:'POST',body:new URLSearchParams({oid:'99',type:'${options.dynamic ? 11 : 1}',root:'100',parent:'${options.wrongParent ? '102' : '101'}',message:box.placeholder+box.shadowRoot.querySelector('textarea').value})});request();${options.twice ? 'request();' : ''}};
      </script></body></html>`,
      });
    });
    await page.goto(
      commentPageUrl(
        options.dynamic ? { ...target, type: 11 } : target,
        options.dynamic ? 'https://t.bilibili.com/1234567890123456789' : undefined,
      ),
    );
    return { page, accepted: () => accepted };
  }
  it.each(['ok', 'missing', 'wrong', 'extra', 'duplicate', 'disabled'] as const)(
    'selects a native owner mention and checks its final account mapping (%s)',
    async mode => {
      const page = await browser.newPage();
      await page.context().setOffline(true);
      let sent = 0;
      const top = { oid: '99', type: 1, root: '0', parent: '0' };
      const mention = { id: '7', name: '主人' };
      await page.route('**/*', route => {
        if (route.request().url().includes('/x/v2/reply/add')) {
          sent++;
          return route.fulfill({ json: { code: 0, data: { rpid_str: '77' } } });
        }
        return route.fulfill({ contentType: 'text/html', body: `
          <meta charset="utf-8"><bili-comments-header-renderer><bili-comment-box>
          <textarea></textarea><div id="suggest" hidden><button data-mid="7">主人</button></div>
          <div id="pub"><button>发布</button></div></bili-comment-box></bili-comments-header-renderer>
          <script>
          const mode=${JSON.stringify(mode)}, ed=document.querySelector('textarea');
          let chosen=false;
          if(mode==='duplicate')suggest.append(suggest.firstChild.cloneNode(true));
          ed.oninput=()=>suggest.hidden=ed.value!=='@主人';
          suggest.onclick=()=>{chosen=true;ed.value='@主人 ';suggest.hidden=true;ed.focus()};
          pub.firstChild.onclick=()=>fetch('https://api.bilibili.com/x/v2/reply/add',{method:'POST',
            body:new URLSearchParams({oid:'99',type:'1',message:ed.value,at_name_to_mid:!chosen||mode==='missing'?'{}':
              mode==='wrong'?'{"主人":8}':mode==='extra'?'{"主人":7,"别人":9}':'{"主人":7}'})});
          </script>` });
      });
      try {
        await page.goto(commentPageUrl(top));
        let checks = 0;
        const outcome = submitCommentPage(page, top, text, undefined, 1200,
          () => mode !== 'disabled' || ++checks < 2, mention);
        if (mode === 'ok') await expect(outcome).resolves.toMatchObject({ receiptId: '77' });
        else await expect(outcome).rejects.toThrow(
          mode === 'duplicate' ? /候选不唯一/ : mode === 'disabled' ? /权限未能核实/ : /匹配的@账号编号/,
        );
        expect(sent).toBe(mode === 'ok' ? 1 : 0);
      } finally { await page.close(); }
    },
  );
  it('uses the visible header editor rather than a hidden unused reply box for top-level comments', async () => {
    const page = await browser.newPage();
    await page.context().setOffline(true);
    let sent = 0;
    await page.route('**/*', async (route) => {
      if (route.request().url().includes('/x/v2/reply/add')) {
        sent++;
        return route.fulfill({
          contentType: 'application/json',
          body: JSON.stringify({ code: 0, data: { rpid_str: '77' } }),
        });
      }
      return route.fulfill({
        contentType: 'text/html',
        body: `<bili-comments><bili-comment-box style="display:none"></bili-comment-box><bili-comments-header-renderer></bili-comments-header-renderer></bili-comments><script>
      const hidden=document.querySelector('bili-comment-box');hidden.attachShadow({mode:'open'}).innerHTML='<textarea></textarea><div id="pub"><button>发布</button></div>';
      const header=document.querySelector('bili-comments-header-renderer');header.attachShadow({mode:'open'}).innerHTML='<bili-comment-box></bili-comment-box>';
      const box=header.shadowRoot.querySelector('bili-comment-box');box.attachShadow({mode:'open'}).innerHTML='<textarea></textarea><div id="pub"><button>发布</button></div>';
      box.shadowRoot.querySelector('button').onclick=()=>fetch('https://api.bilibili.com/x/v2/reply/add',{method:'POST',body:new URLSearchParams({oid:'99',type:'1',root:'0',parent:'0',message:box.shadowRoot.querySelector('textarea').value})});
      </script>`,
      });
    });
    try {
      const top = { oid: '99', type: 1, root: '0', parent: '0' };
      await page.goto(commentPageUrl(top));
      page.setDefaultTimeout(800);
      expect((await submitCommentPage(page, top, text, undefined, 800)).receiptId).toBe('77');
      expect(sent).toBe(1);
    } finally {
      await page.close();
    }
  });
  it('scrolls an already mounted comment shell into view so its deferred content can load', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent(
        '<div style="height:3000px"></div><div id="commentapp" style="height:80px"><bili-comments>评论区</bili-comments></div>',
      );
      await prepareCommentArea(page);
      const visible = await page.locator('#commentapp').evaluate((el) => {
        const r = el.getBoundingClientRect();
        return r.top < innerHeight && r.bottom > 0;
      });
      expect(visible).toBe(true);
    } finally {
      await page.close();
    }
  });
  it('finds a late placeholder and follows the layout shift before lazy hydration', async () => {
    const page = await browser.newPage({ offline: true });
    try {
      await page.setContent('<div style="height:3000px"></div>');
      await page.evaluate(() => setTimeout(() => {
        const shell = document.createElement('section');
        shell.id = 'commentapp';
        shell.style.height = '100px';
        document.body.append(shell);
        let shifted = false;
        const observer = new IntersectionObserver(entries => {
          if (!entries.some(e => e.isIntersecting)) return;
          if (!shifted) {
            shifted = true;
            shell.style.marginTop = '2000px';
          } else {
            observer.disconnect();
            shell.append(document.createElement('bili-comments'));
          }
        });
        observer.observe(shell);
      }, 100));
      await prepareCommentArea(page, 3500);
      expect(await page.locator('bili-comments').count()).toBe(1);
      await page.setContent('<div id="commentapp"></div>');
      await expect(prepareCommentArea(page, 150)).rejects.toThrow('占位');
      await page.setContent('<div/>');
      await expect(prepareCommentArea(page, 150)).rejects.toThrow('入口');
    } finally { await page.close(); }
  });
  it('revisits a zero-height shell if the page subscribes to scroll after our first pass', async () => {
    const page = await browser.newPage({ offline: true });
    try {
      await page.setContent('<div style="height:2400px"></div><div id="commentapp"></div><div style="height:1400px"></div>');
      await page.evaluate(() => {
        window.addEventListener('scroll', () => {
          setTimeout(() => window.addEventListener('scroll', () => {
            const shell = document.getElementById('commentapp')!;
            if (shell.getBoundingClientRect().top < innerHeight && !shell.children.length)
              shell.append(document.createElement('bili-comments'));
          }), 150);
        }, {once: true});
      });
      await prepareCommentArea(page, 3000);
      expect(await page.locator('bili-comments').count()).toBe(1);
    } finally { await page.close(); }
  });
  it('loads a lazy comment component by first scrolling its existing container', async () => {
    const page = await browser.newPage();
    await page.context().setOffline(true);
    try {
      await page.setContent(
        '<div style="height:3000px"></div><div id="commentapp" style="height:40px"></div>',
      );
      await page.evaluate(() => {
        const container = document.getElementById('commentapp')!;
        const observer = new IntersectionObserver((entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            container.append(document.createElement('bili-comments'));
            observer.disconnect();
          }
        });
        observer.observe(container);
      });
      expect(await page.locator('bili-comments').count()).toBe(0);
      await prepareCommentArea(page);
      expect(await page.locator('bili-comments').count()).toBe(1);
    } finally {
      await page.close();
    }
  });
  it('replies in the exact dynamic thread and refuses another dynamic resource', async () => {
    const ok = await fixture({ dynamic: true });
    try {
      expect(
        (await submitCommentPage(ok.page, { ...target, type: 11 }, text, undefined, 1000))
          .receiptId,
      ).toBe('1234567890123456789');
      expect(ok.accepted()).toBe(1);
    } finally {
      await ok.page.close();
    }
    const bad = await fixture({ dynamic: true, wrongResource: true });
    try {
      await expect(
        submitCommentPage(bad.page, { ...target, type: 11 }, text, undefined, 1000),
      ).rejects.toThrow('目标编号');
      expect(bad.accepted()).toBe(0);
    } finally {
      await bad.page.close();
    }
  });
  it('loads the comment header at the top of a tall thread', async () => {
    const page = await browser.newPage();
    try {
      await page.setContent('<div style="height:200vh"></div><div id="commentapp" style="height:400vh"><div style="height:50px">评论区</div></div>');
      await page.evaluate(() => {
        const shell = document.querySelector('#commentapp')!;
        const observer = new IntersectionObserver(entries => {
          if (!entries[0].isIntersecting) return;
          shell.prepend(document.createElement('bili-comments'));
          observer.disconnect();
        });
        observer.observe(shell.firstElementChild!);
      });
      await prepareCommentArea(page, 2500);
      expect(await page.locator('bili-comments').count()).toBe(1);
    } finally { await page.close(); }
  });
  it('activates the visible input in a reply box that also carries a hidden textarea', async () => {
    const x = await fixture();
    try {
      await x.page.evaluate(() => {
        const root = document.querySelector('bili-comment-box')!.shadowRoot!;
        const field = root.querySelector('textarea')!;
        const hidden = document.createElement('textarea');
        hidden.hidden = true;
        root.prepend(hidden);
        field.onclick = () => hidden.remove();
      });
      await expect(submitCommentPage(x.page, target, text, undefined, 1500))
        .resolves.toMatchObject({ transport: 'browser' });
      expect(x.accepted()).toBe(1);
    } finally { await x.page.close(); }
  });
  it('centers a reply under the sticky header and stops when the active floor changes', async () => {
    const x = await fixture();
    try {
      await x.page.evaluate(() => {
        document.body.style.cssText='padding-top:1400px;padding-bottom:1400px';
        document.querySelector('bili-comment-renderer')!.shadowRoot!.querySelector('button')!.onclick=()=>{
          const field=document.querySelector('bili-comment-box')!.shadowRoot!.querySelector('textarea')!;
          window.scrollBy(0, field.getBoundingClientRect().top - 60);
          document.body.insertAdjacentHTML('beforeend','<div style="position:fixed;inset:0 0 auto;height:110px"></div>');
        };
      });
      const change = async () => {
        await x.page.locator('bili-comment-box').evaluate(el => {
          (el as HTMLElement & { reply: object }).reply={ root_str:'100', rpid_str:'102' };
        });
      };
      await expect(submitCommentPage(x.page,target,text,undefined,1500,undefined,undefined,change))
        .rejects.toThrow('切换楼层');
      const rect = await x.page.locator('textarea').boundingBox();
      expect(rect!.y).toBeGreaterThan(110);
      expect(x.accepted()).toBe(0);
    } finally { await x.page.close(); }
  });
  it.each(['native', 'mixed', 'literal', 'draft', 'duplicate'] as const)('checks native emoji in the rich reply editor (%s)', async mode => {
    const x = await fixture();
    try {
      await x.page.locator('bili-comment-box').evaluate((host, mode) => {
        const root = host.shadowRoot!;
        root.innerHTML = '<div contenteditable="true" style="min-height:40px"></div>' +
          '<button class="tool-btn emoji">表情</button><div id="emoji-popover"></div>' +
          '<div id="pub"><button>发布</button></div>';
        const field = root.querySelector('[contenteditable]')!;
        if (mode === 'draft') field.innerHTML = '<img alt="[打call]">';
        root.querySelector<HTMLButtonElement>('button.emoji')!.onclick = () => {
          if (root.querySelector('bili-emoji-picker')) {
            root.querySelector('bili-emoji-picker')!.remove();
            return;
          }
          const picker = document.createElement('bili-emoji-picker');
          root.querySelector('#emoji-popover')!.append(picker);
          for (const alt of ['[脱单doge]', '[doge]', ...(mode === 'duplicate' ? ['[doge]'] : [])]) {
            const img = document.createElement('img');
            img.alt = alt;
            img.width = img.height = 24;
            img.onclick = () => field.append(img.cloneNode());
            picker.append(img);
          }
        };
        root.querySelector<HTMLButtonElement>('#pub button')!.onclick = () => {
          void fetch('https://api.bilibili.com/x/v2/reply/add', {method:'POST', body:new URLSearchParams({
            type:'1', oid:'99', root:'100', parent:'101', message:field.textContent + (field.querySelector('img')?.alt ?? ''),
          })});
        };
      }, mode);
      const msg = mode === 'mixed' ? '告示牌比较经典[doge]' : mode === 'literal' ? '道具[木牌]' : '[doge]';
      const send = submitCommentPage(x.page,target,msg,undefined,1500);
      const ok = mode !== 'draft' && mode !== 'duplicate';
      if (ok) await expect(send).resolves.toMatchObject({transport:'browser'});
      else await expect(send).rejects.toThrow(mode === 'draft' ? '已有草稿' : '唯一匹配');
      expect(x.accepted()).toBe(ok ? 1 : 0);
    } finally { await x.page.close(); }
  });
  it('preserves an existing draft and never clicks publish', async () => {
    const x = await fixture();
    try {
      const input = x.page.locator('bili-comment-box textarea');
      await input.fill('原来的草稿');
      await expect(submitCommentPage(x.page, target, text)).rejects.toThrow('已有草稿');
      expect(await input.inputValue()).toBe('原来的草稿');
      expect(x.accepted()).toBe(0);
    } finally { await x.page.close(); }
  });
  it.each([false, true])('shows the filled draft during the normal reply preview and stops on edits (edit=%s)', async edit => {
    const x = await fixture();
    try {
      const field = x.page.locator('bili-comment-box textarea');
      const pause = vi.spyOn(x.page, 'waitForTimeout').mockImplementation(async ms => {
        expect(ms).toBe(6000);
        expect(await field.inputValue()).toBe('[打call]');
        expect(x.accepted()).toBe(0);
        if (edit) await field.fill('改过的内容');
      });
      const send = submitCommentPage(x.page, target, '[打call]', undefined, 1000, undefined, undefined, undefined, true);
      if (edit) await expect(send).rejects.toThrow('等待期间输入框发生变化');
      else await expect(send).resolves.toMatchObject({ transport: 'browser' });
      expect(pause).toHaveBeenCalledTimes(1);
      expect(x.accepted()).toBe(edit ? 0 : 1);
    } finally { await x.page.close(); }
  });
  it('uses the page input and sends exactly one matching request', async () => {
    const x = await fixture();
    try {
      const receipt = await submitCommentPage(x.page, target, text, undefined, 1000, undefined, undefined, undefined, false, '42');
      expect(receipt).toMatchObject({ receiptId: '1234567890123456789', transport: 'browser', replyCheck: 'matched' });
      expect(receipt.platformNotice).toBeUndefined();
      expect(x.accepted()).toBe(1);
    } finally {
      await x.page.close();
    }
  });
  it('only keeps moderation phrases from the official response, never page text', async () => {
    const x = await fixture({ successToast: '评论正在审核中，详细信息 https://example.org' });
    try {
      await x.page.locator('bili-comment-renderer').evaluate(el => {
        el.textContent = '仅自己可见';
      });
      expect(await submitCommentPage(x.page, target, text, undefined, 1000)).toMatchObject({
        receiptId: '1234567890123456789', platformNotice: '正在审核中',
      });
      expect(x.accepted()).toBe(1);
    } finally { await x.page.close(); }
  });
  it('waits for the intended child and its delayed editor even when other rows exist', async () => {
    const x = await fixture();
    try {
      await x.page.evaluate(() => {
        const row = document.querySelector('bili-comment-renderer')! as HTMLElement & { data: object };
        const box = document.querySelector('bili-comment-box')! as HTMLElement & { reply: object };
        const reply = { rpid_str: '101', root_str: '100' };
        row.data = { rpid_str: '100', root_str: '0' };
        box.reply = {};
        row.shadowRoot!.querySelector('button')!.onclick = () => {
          setTimeout(() => { box.reply = reply; }, 200);
        };
        setTimeout(() => { row.data = reply; }, 250);
      });
      await expect(submitCommentPage(x.page, target, text, undefined, 1500))
        .resolves.toMatchObject({ transport: 'browser' });
      expect(x.accepted()).toBe(1);
    } finally {
      await x.page.close();
    }
  });
  it('blocks a page retry while preserving the first accepted receipt', async () => {
    const x = await fixture({ twice: true });
    try {
      // Two browser requests arrive while the first is still checking the current account.
      let checks = 0;
      const current = async () => {
        if (++checks > 1) await new Promise(resolve => setTimeout(resolve, 100));
        return true;
      };
      const receipt = await submitCommentPage(x.page, target, text, undefined, 2000, current);
      expect(receipt.receiptId).toBe('1234567890123456789');
      expect(checks).toBe(2); // Before click and before forwarding the single allowed request.
      expect(x.accepted()).toBe(1);
    } finally {
      await x.page.close();
    }
  });
  it('does not spend the response timeout while waiting for the publish button', async () => {
    const x = await fixture({responseDelay: 800});
    try {
      await x.page.locator('#pub button').evaluate(button => {
        button.setAttribute('disabled', '');
        button.closest('div')!.parentNode!.querySelector('textarea')!.oninput = () =>
          setTimeout(() => button.removeAttribute('disabled'), 650);
      });
      const receipt = await submitCommentPage(x.page, target, text, undefined, 1300);
      expect(receipt.receiptId).toBe('1234567890123456789');
      expect(x.accepted()).toBe(1);
    } finally { await x.page.close(); }
  });
  it('checks the official reply prefix when only root_str is present', async () => {
    const x = await fixture({prefix:'回复 @楼主 : '});
    try {
      await expect(submitCommentPage(x.page, target, text)).resolves.toMatchObject({transport:'browser'});
      expect(x.accepted()).toBe(1);
    } finally { await x.page.close(); }
  });
  it('keeps a malformed platform response uncertain instead of allowing a retry', async () => {
    const x = await fixture({missingCode:true});
    try {
      await expect(submitCommentPage(x.page, target, text)).rejects.toMatchObject({kind:'network'});
      expect(x.accepted()).toBe(1);
    } finally { await x.page.close(); }
  });
  it('blocks a wrong-floor submission before it reaches the server', async () => {
    const x = await fixture({ wrongParent: true });
    try {
      await expect(submitCommentPage(x.page, target, text, undefined, 1000)).rejects.toMatchObject({
        kind: 'rejected',
      });
      expect(x.accepted()).toBe(0);
    } finally {
      await x.page.close();
    }
  });
  it('stops before clicking if a human check opens after the editor loads', async () => {
    const x = await fixture({});
    try {
      await x.page.evaluate(() => {
        const panel = document.createElement('div');
        panel.className = 'geetest_panel';
        panel.textContent = '请完成验证';
        document.body.append(panel);
      });
      await expect(prepareCommentArea(x.page, 500)).rejects.toMatchObject({ kind: 'auth' });
      await expect(submitCommentPage(x.page, target, text, undefined, 1000))
        .rejects.toMatchObject({ kind: 'auth' });
      expect(x.accepted()).toBe(0);
    } finally {
      await x.page.close();
    }
  });
  it.each([200,403])('does not retry when the server asks for human verification (HTTP %i)', async httpStatus => {
    const x = await fixture({ reject: true, httpStatus });
    try {
      await expect(submitCommentPage(x.page, target, text, undefined, 1000)).rejects.toMatchObject({
        kind: 'auth', platformCode: 12015,
      });
      expect(x.accepted()).toBe(1);
    } finally {
      await x.page.close();
    }
  });
  it('keeps the exact receipt when the click reports a late timeout after dispatch', async () => {
    const x = await fixture({});
    const prototype = Object.getPrototypeOf(x.page.locator('#pub button'));
    const click = prototype.click;
    const spy = vi.spyOn(prototype,'click').mockImplementation(async function(this:any, ...args:unknown[]) {
      const pub = await this.evaluate((el: Element) => el.parentElement?.id === 'pub');
      await click.apply(this, args);
      if (pub) {
        await vi.waitFor(() => expect(x.accepted()).toBe(1));
        throw new Error('late timeout');
      }
    });
    try {
      await expect(submitCommentPage(x.page, target, text)).resolves.toMatchObject({receiptId:'1234567890123456789'});
      expect(x.accepted()).toBe(1);
    } finally { spy.mockRestore(); await x.page.close(); }
  });
  it('never lets a child submit or take the one-shot slot from the actual editor', async () => {
    const x = await fixture({});
    try {
      await x.page.locator('#pub button').evaluate(button => {
        const frame = document.body.appendChild(document.createElement('iframe'));
        button.addEventListener('click', async event => {
          event.stopImmediatePropagation();
          const form = new URLSearchParams({oid:'99',type:'1',root:'100',parent:'101',message:'other'});
          const child = frame.contentWindow as Window & typeof globalThis;
          await child.fetch('https://api.bilibili.com/x/v2/reply/add',{method:'POST',body:form}).catch(()=>{});
          const text = (button.getRootNode() as ShadowRoot).querySelector('textarea')!.value;
          form.set('message',text);
          await fetch('https://api.bilibili.com/x/v2/reply/add',{method:'POST',body:form});
        },true);
      });
      await expect(submitCommentPage(x.page,target,text,undefined,1800)).resolves.toMatchObject({receiptId:'1234567890123456789'});
      expect(x.accepted()).toBe(1);
    } finally { await x.page.close(); }
  });
  it('does not accept a success payload on a failed HTTP response', async () => {
    const x = await fixture({httpStatus:503});
    try {
      await expect(submitCommentPage(x.page, target, text)).rejects.toMatchObject({kind:'network'});
      expect(x.accepted()).toBe(1);
    } finally { await x.page.close(); }
  });
  it('keeps a missing response ambiguous and does not click again', async () => {
    const x = await fixture({ timeout: true });
    try {
      await expect(submitCommentPage(x.page, target, text, undefined, 250)).rejects.toMatchObject({
        kind: 'network',
      });
      expect(x.accepted()).toBe(1);
    } finally {
      await x.page.close();
    }
  });
});

it('refuses a changed account before launching a browser', async () => {
  const sender = new BilibiliBrowserSender(
    '__unused__',
    () => 'SESSDATA=test; bili_jct=test; DedeUserID=42',
    () => {},
    () => process.execPath,
  );
  await expect(sender.send(target, text, undefined, '43')).rejects.toMatchObject({ kind: 'auth' });
  expect(sender.status().running).toBe(false);
});

it('never replaces verified login with an incomplete browser cookie jar', () => {
  const source =
    'SESSDATA=approved-session; bili_jct=approved-csrf; DedeUserID=42; buvid3=old-device';
  const merged = mergeBrowserDeviceCookies(source, [
    { name: 'buvid3', value: 'browser-device' },
    { name: 'bili_jct', value: 'partial-cookie' },
  ]);
  expect(merged).toContain('SESSDATA=approved-session');
  expect(merged).toContain('bili_jct=approved-csrf');
  expect(merged).toContain('buvid3=browser-device');
  expect(merged).not.toContain('partial-cookie');
});

it('resolves a canonical dynamic page only with a trusted URL and refuses synchronization side effects', () => {
  const t = { ...target, type: 11 };
  expect(() => commentPageUrl(t)).toThrow();
  const url = new URL(commentPageUrl(t, 'https://t.bilibili.com/1234567890123456789'));
  expect(url.origin).toBe('https://t.bilibili.com');
  expect(url.pathname).toBe('/1234567890123456789');
  expect(url.searchParams.get('comment_root_id')).toBe('100');
  expect(() => commentPageUrl(t, 'https://evil.test/123')).toThrow();
  const form = new URLSearchParams({ ...target, type: '1', message: text, is_sync: '1' });
  expect(matchesCommentRequest(form, target, text)).toBe(false);
});
