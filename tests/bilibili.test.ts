// Offline fixtures: account 42, cookie values, device IDs and QR keys below are synthetic test inputs.
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { secretReader } from 'cortico/core/secrets.ts';
import { describe, expect, it } from 'vitest';
import {
  BilibiliPlatform,
  bilibiliCommentReceipt,
  cleanCookie,
  parsePlatformJson,
  normalizeTarget,
  videoId,
} from '../src/platforms/bilibili.ts';
describe('Bilibili protocol boundaries', () => {
  it('preserves 64-bit comment and dynamic IDs without changing text', () => {
    expect(
      parsePlatformJson('{"id":1234567890123456789,"text":"1234567890123456789","n":12}'),
    ).toEqual({ id: '1234567890123456789', text: '1234567890123456789', n: 12 });
  });
  it('accepts canonical video links but rejects arbitrary remote hosts', () => {
    expect(videoId('https://www.bilibili.com/video/BV1xx411c7mD?p=1')).toBe('BV1xx411c7mD');
    expect(() => videoId('https://evil.test/video/BV1xx411c7mD')).toThrow();
  });
  it('rejects lossy numbers and incomplete reply targets', () => {
    expect(() =>
      normalizeTarget({ oid: 1234567890123456789, type: 1, root: '0', parent: '0' }),
    ).toThrow();
    expect(() => normalizeTarget({ oid: '99', type: 1, root: '0', parent: '123' })).toThrow();
  });
  it('does not send cookies to subtitle or thumbnail hosts', async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    const api = new BilibiliPlatform(
      () => 'SESSDATA=secret; bili_jct=csrf',
      async (url, init) => {
        calls.push({ url: String(url), headers: new Headers(init?.headers) });
        return new Response('{"body":[{"from":0,"to":1,"content":"字幕"}]}');
      },
    );
    await api.assetJson('https://aisubtitle.hdslb.com/a.json');
    expect(calls[0].headers.has('cookie')).toBe(false);
    await expect(api.assetJson('https://127.0.0.1/a')).rejects.toThrow();
  });
  it('reads images only from the exact Bilibili floor without sending cookies to the image CDN', async () => {
    const requests: Array<{ url: string; headers: Headers; redirect?: string }> = [];
    const trusted = 'https://i0.hdslb.com/bfs/new_dyn/comment.png';
    const other = 'https://i0.hdslb.com/bfs/new_dyn/other.png';
    const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
    const api = new BilibiliPlatform(() => 'SESSDATA=private', async (addr, init) => {
      const url = String(addr); requests.push({ url, headers: new Headers(init?.headers), redirect: init?.redirect });
      if (url === trusted) return new Response(png, { headers: { 'content-type': 'image/png' } });
      if (url.includes('/x/v2/reply/reply')) return Response.json({ code: 0, data: {
        root: { rpid: '30', root: '0', content: { pictures: [{ img_src: other }] } },
        replies: [{ rpid: '31', root: '30', content: { message: '', pictures: [
          { img_src: 'https://i0.hdslb.com.invalid/a.png' }, { img_src: trusted },
        ] } }],
      } });
      throw Error('Unexpected destination');
    });
    const target = { oid: '99', type: 1, root: '30', parent: '31' };
    const list = await api.comments(target);
    expect(list.items[0]).toMatchObject({ target, imageCount: 1 });
    const frames = await api.commentImages(target, 12);
    expect(frames.map(frame => frame.atSec)).toEqual([1]);
    expect(requests.filter(r => r.url === trusted)).toHaveLength(1);
    expect(requests.find(r => r.url === trusted)?.headers.has('cookie')).toBe(false);
    expect(requests.find(r => r.url === trusted)?.redirect).toBe('error');
    expect(requests.some(r => r.url === other || r.url.includes('.invalid'))).toBe(false);
  });
  it('keeps reply root and parent distinct and reports rejected sends', async () => {
    let body = '';
    const api = new BilibiliPlatform(
      () => 'SESSDATA=secret; bili_jct=csrf; buvid3=device-3; buvid4=device-4',
      async (_url, init) => {
        if (String(_url).includes('/nav'))
          return Response.json({
            code: 0,
            data: {
              wbi_img: {
                img_url: 'https://i.hdslb.com/' + 'a'.repeat(32) + '.png',
                sub_url: 'https://i.hdslb.com/' + 'b'.repeat(32) + '.png',
              },
            },
          });
        body = String(init?.body);
        return new Response('{"code":12002,"message":"评论区已关闭"}');
      },
    );
    await expect(
      api.send({ oid: '99', type: 1, root: '100', parent: '101' }, '你好'),
    ).rejects.toMatchObject({ kind: 'rejected' });
    const form = new URLSearchParams(body);
    expect(form.get('root')).toBe('100');
    expect(form.get('parent')).toBe('101');
  });
  it('can sign a public search using anonymous navigation data', async () => {
    const api = new BilibiliPlatform(
      () => '',
      async (url) =>
        String(url).includes('/nav')
          ? Response.json({
              code: -101,
              data: {
                wbi_img: {
                  img_url: 'https://i.hdslb.com/' + 'a'.repeat(32) + '.png',
                  sub_url: 'https://i.hdslb.com/' + 'b'.repeat(32) + '.png',
                },
              },
            })
          : Response.json({ code: 0, data: { result: [] } }),
    );
    await expect(api.search('测试', 1)).resolves.toMatchObject({ items: [] });
  });
  it('selects a known CDN backup when the first stream uses an unknown host', async () => {
    const api = new BilibiliPlatform(
      () => '',
      async () =>
        Response.json({
          code: 0,
          data: {
            durl: [
              {
                url: 'https://unknown.test:4483/v',
                backup_url: ['https://cdn.bilivideo.com/v.mp4'],
              },
            ],
          },
        }),
    );
    await expect(api.stream({ id: 'BV1GJ411x7h7', cid: '1' } as never)).resolves.toBe(
      'https://cdn.bilivideo.com/v.mp4',
    );
  });
});

describe('publication visibility', () => {
  const target = { oid: '99', type: 1, root: '100', parent: '101' };
  it('recovers only a unique, recent, exact own reply on the same work and floor', async () => {
    const row = {oid:99,type:1,root:100,parent:101,rpid:567,mid:42,ctime:1060,state:17,content:{message:'你好'}};
    let rows=[row], count=1;
    const api = new BilibiliPlatform(()=>'DedeUserID=42; SESSDATA=s', async (_url,init)=>{
      expect(init?.method ?? 'GET').toBe('GET');
      return Response.json({code:0,data:{root:{oid:99,type:1,rpid:100},replies:rows,page:{count}}});
    });
    const read=()=>api.findOwnComment(target,'你好','42',undefined,new Date(1000000).toISOString());
    expect(await read()).toBe('567');
    for (const change of [{mid:41},{parent:102},{root:102},{oid:98},{ctime:999},{ctime:1091},{content:{message:'也你好'}}]){
      rows=[{...row,...change}];
      expect(await read()).toBeUndefined();
    }
    rows=[row];count=2;
    expect(await read()).toBeUndefined();
    rows.push({...row,rpid:568});
    expect(await read()).toBeUndefined();
  });
  const nav = {
    code: 0,
    data: {
      wbi_img: {
        img_url: 'https://i.hdslb.com/' + 'a'.repeat(32) + '.png',
        sub_url: 'https://i.hdslb.com/' + 'b'.repeat(32) + '.png',
      },
    },
  };
  it('initializes official device cookies, sends a web Origin, and preserves the moderation state', async () => {
    let cookie = 'SESSDATA=secret; bili_jct=csrf; DedeUserID=42';
    const calls: Array<{ url: string; headers: Headers; body: string }> = [];
    const api = new BilibiliPlatform(
      () => cookie,
      async (url, init) => {
        calls.push({
          url: String(url),
          headers: new Headers(init?.headers),
          body: String(init?.body ?? ''),
        });
        if (String(url).includes('/nav')) return Response.json(nav);
        return String(url).includes('/finger/spi')
          ? Response.json({ code: 0, data: { b_3: 'assigned-device-3', b_4: 'assigned-device-4' } })
          : Response.json({ code: 0, message: '评论提交成功，审核通过后可见',
            data: { rpid: '567', reply: { ...target, mid: 42, state: 17, content: { message: '你好' } } } });
      },
      (value) => {
        cookie = value;
      },
    );
    expect(await api.send(target, '你好', undefined, '42')).toMatchObject({
      receiptId: '567', platformState: 17, platformNotice: '审核通过后可见', replyCheck: 'matched',
    });
    expect(cookie).toContain('SESSDATA=secret');
    expect(cookie).toContain('buvid3=assigned-device-3');
    const post = calls.find((c) => c.body)!;
    expect(new URL(post.url).searchParams.has('w_rid')).toBe(true);
    expect(new URLSearchParams(post.body).get('gaia_source')).toBe('main_web');
    expect(post.headers.get('origin')).toBe('https://www.bilibili.com');
    expect(post.headers.get('cookie')).toContain('buvid4=assigned-device-4');
    expect(new URLSearchParams(post.body).get('parent')).toBe('101');
    await api.send(target, '第二条');
    expect(calls.filter((c) => c.url.includes('/finger/spi'))).toHaveLength(1);
  });
  it('does not retain echoed comment text, ordinary success or unrelated notices', () => {
    const receipt = bilibiliCommentReceipt({
      code: 0, message: 'success',
      data: { rpid: '567', success_toast: '评论成功', message: '仅自己可见',
        reply: { content: { message: '审核中' } } },
    }, 'api');
    expect(receipt).toEqual({ receiptId: '567', transport: 'api' });
  });
  it.each(['api', 'browser'] as const)('compares the %s echo without retaining it or concluding visibility', transport => {
    const expected = { target, accountId: '42', message: '原话[doge]' };
    const row = { ...target, rpid: 567, mid: 42, content: { message: expected.message } };
    const parse = (reply: object) => bilibiliCommentReceipt({ data: { rpid: 567, reply } }, transport, expected);
    expect(parse(row)).toEqual({ receiptId: '567', transport, replyCheck: 'matched' });
    expect(parse({ ...row, mid: undefined })).toEqual({ receiptId: '567', transport, replyCheck: 'incomplete' });
    expect(parse({ ...row, content: { message: '仅自己可见' } }))
      .toEqual({ receiptId: '567', transport, replyCheck: 'different-text' });
    for (const change of [{ mid: 41 }, { oid_str: '98' }, { type: 11 }, { root: 1 }, { parent_str: '100' }])
      expect(() => parse({ ...row, ...change })).toThrow(expect.objectContaining({
        kind: 'network', message: expect.stringContaining('不要重发'),
      }));
  });
  it.each(['api', 'browser'] as const)('keeps only the moderation hint when a %s receipt lacks an ID', transport => {
    expect(() => bilibiliCommentReceipt({
      code: 0,
      data: { success_toast: { text: '评论正在审核中，详情 https://example.org' } },
    }, transport)).toThrow(expect.objectContaining({
      kind: 'network',
      message: 'B站提示「正在审核中」。平台未返回有效评论编号，请核实是否已发布，不要重发。',
    }));
    expect(() => bilibiliCommentReceipt({
      code: 0, message: '无需审核',
      data: { rpid: '0', reply: { content: { message: '仅自己可见' } } },
    }, transport)).toThrow(expect.objectContaining({
      kind: 'network',
      message: '平台未返回有效评论编号，请核实是否已发布，不要重发。',
    }));
  });
  it('keeps a malformed success ambiguous and a string moderation state explicit', () => {
    expect(() => bilibiliCommentReceipt({ data: { rpid: '0' } }, 'browser')).toThrow(
      expect.objectContaining({ kind: 'network' }),
    );
    expect(bilibiliCommentReceipt({ data: { rpid: '567', reply: { state: '17' } } }, 'api'))
      .toMatchObject({ platformState: 17 });
  });
  it.each(['api', 'browser'] as const)('refuses conflicting %s receipt IDs without recommending a retry', transport => {
    const data = { rpid_str: '567', rpid: 567, reply: { rpid: 567, rpid_str: '567', state: 0 } };
    expect(bilibiliCommentReceipt({ data }, transport).receiptId).toBe('567');
    for (const conflict of [{ ...data, rpid: 568 }, { ...data, reply: { rpid: 568 } }]) {
      expect(() => bilibiliCommentReceipt({data:conflict}, transport)).toThrow(
        expect.objectContaining({kind:'network', message:expect.stringContaining('不要重发')}));
    }
  });
  it('does not post if session preparation fails', async () => {
    const methods: string[] = [];
    const api = new BilibiliPlatform(
      () => 'SESSDATA=s; bili_jct=c',
      async (_url, init) => {
        methods.push(init?.method ?? 'GET');
        throw Error('offline');
      },
    );
    await expect(api.send(target, '你好')).rejects.toMatchObject({ kind: 'rejected' });
    expect(methods).toEqual(['GET']);
  });
  it('confirms visibility only from an anonymous comment list, never sends its cookies', async () => {
    const api = new BilibiliPlatform(
      () => 'SESSDATA=s; bili_jct=c',
      async (url, init) => {
        expect(new Headers(init?.headers).has('cookie')).toBe(false);
        return String(url).includes('/nav')
          ? Response.json(nav)
          : Response.json({ code: 0, data: { replies: [{ rpid: '567', state: 0 }] } });
      },
    );
    expect(await api.checkVisibility({ ...target, root: '0', parent: '0' }, '567')).toMatchObject({
      status: 'public', guestCheck: 'visible',
    });
  });
  it('finds a guest-visible child beyond the first page without account cookies', async () => {
    const pages: string[] = [];
    const api = new BilibiliPlatform(() => 'SESSDATA=test', async (url, init) => {
      expect(new Headers(init?.headers).has('cookie')).toBe(false);
      const pn = new URL(String(url)).searchParams.get('pn')!;
      pages.push(pn);
      return Response.json({ code: 0, data: { page: { count: 45 }, replies: pn === '3' ? [{ rpid: '567', state: 0 }] : [] } });
    });
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'public', guestCheck: 'visible',
    });
    expect(pages).toEqual(['1', '2', '3']);
  });
  it.each([
    { rootState: 17, state: 0 },
    { rootState: '17', state: '0' },
    { rootState: -1, state: 0 },
    { rootState: 0, state: -1 },
    { rootState: 0, state: 'unknown' },
  ])('does not report a guest-visible child under contradictory list states: %o', async ({ rootState, state }) => {
    let calls = 0;
    const api = new BilibiliPlatform(() => 'SESSDATA=s', async () => {
      calls++;
      return Response.json({ code: 0, data: {
        root: { rpid: 100, state: rootState }, replies: [{ rpid: 567, root: 100, parent: 101, state }],
      } });
    });
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'unconfirmed', guestCheck: 'inconclusive',
    });
    expect(calls).toBe(1);
  });
  it('does not count a nonzero top-level placeholder as guest-visible', async () => {
    const api = new BilibiliPlatform(() => '', async url => String(url).includes('/nav')
      ? Response.json(nav)
      : Response.json({ code: 0, data: { replies: [{ rpid: '567', state: 2 }] } }));
    expect(await api.checkVisibility({ ...target, root: '0', parent: '0' }, '567')).toMatchObject({
      status: 'unconfirmed', guestCheck: 'inconclusive',
    });
  });
  it.each([undefined, '0'])('accepts a guest list match with optional state %s', async state => {
    const api = new BilibiliPlatform(() => '', async () => Response.json({ code: 0, data: {
      root: { rpid: 100 }, replies: [{ rpid: 567, root: 100, parent: 101, state }],
    } }));
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'public', guestCheck: 'visible',
    });
  });
  it('does not confirm the requested floor when the returned receipt has another parent', async () => {
    const api = new BilibiliPlatform(() => '', async () =>
      Response.json({ code: 0, data: { replies: [{ rpid: '567', root: 100, parent: 102, state: 0 }] } }));
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'unconfirmed', guestCheck: 'inconclusive', detail: expect.stringContaining('楼层不符'),
    });
  });
  it.each([
    { root: { rpid: '102' } },
    { root: { rpid: '100', oid: 98 } },
    { root: { rpid: '100' }, row: { oid: 98 } },
    { root: { rpid: '100' }, row: { type: 11 } },
  ])('rejects rows or threads from a different work or root: %o', async ({ root, row }) => {
    const api = new BilibiliPlatform(() => 'SESSDATA=s', async () =>
      Response.json({ code: 0, data: { root, replies: [{ rpid: '567', ...row }] } }));
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'unconfirmed', guestCheck: 'inconclusive',
    });
  });
  it('distinguishes a complete guest read of the exact thread from self-only state alone', async () => {
    const api = new BilibiliPlatform(() => 'SESSDATA=s', async (_url, init) => {
      const self = new Headers(init?.headers).has('cookie');
      const replies = self ? [{ rpid: 567, state: 17, root: 100, parent: 101 }] :
        [{ rpid: 101, state: 0, root: 100, oid: 99 }];
      return Response.json({ code: 0, data: {
        root: { rpid_str: '100', oid: 99 }, page: { count: 1 }, replies,
      } });
    });
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'self-only', platformState: 17, guestCheck: 'absent',
      detail: expect.stringContaining('访客已查完'),
    });
  });
  it('reports a reply absent from both complete lists without guessing a moderation decision', async () => {
    const api = new BilibiliPlatform(() => 'SESSDATA=s', async () =>
      Response.json({ code: 0, data: {
        root: { rpid: '100', root: 0 }, replies: null, page: { count: 0 },
      } }));
    expect(await api.checkVisibility({ ...target, parent: '100' }, '567')).toMatchObject({
      status: 'unconfirmed', guestCheck: 'absent',
      detail: expect.stringContaining('访客和发送账号都已查完'),
    });
  });
  it.each([
    [true, '发送账号在原楼读到了这条回复'],
    [false, '暂不能判定'],
  ] as const)('separates a signed-in echo from a failed check (echo=%s)', async (echo, detail) => {
    const api = new BilibiliPlatform(() => 'SESSDATA=s', async (_url, init) => {
      const signed = new Headers(init?.headers).has('cookie');
      if (signed && !echo) throw Error('offline');
      return Response.json({ code: 0, data: {
        root: { rpid: 100, root: 0 }, page: { count: Number(signed) },
        replies: signed ? [{ rpid: 567, state: 0, root: 100, parent: 100 }] : [],
      } });
    });
    expect(await api.checkVisibility({ ...target, parent: '100' }, '567')).toMatchObject({
      status: 'unconfirmed', guestCheck: 'absent', detail: expect.stringContaining(detail),
    });
  });
  it.each([
    undefined,
    { page: { count: 1 }, replies: [{ rpid: 101 }] },
    { root: { rpid: 100 }, page: { count: 1 }, replies: [{ rpid: 102 }] },
    { root: { rpid: 100 }, page: { count: 2 }, replies: [{ rpid: 101 }] },
    { root: { rpid: 100 }, page: { count: 81 }, replies: [{ rpid: 101 }] },
  ])('does not infer visitor absence from failed or incomplete reads: %o', async data => {
    const api = new BilibiliPlatform(() => 'SESSDATA=s', async (_url, init) => {
      if (new Headers(init?.headers).has('cookie')) return Response.json({ code: 0, data: {
        replies: [{ rpid: 567, state: 17, root: 100, parent: 101 }],
      } });
      if (!data) throw Error('offline');
      return Response.json({ code: 0, data });
    });
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'self-only', platformState: 17, guestCheck: 'inconclusive',
      detail: expect.stringContaining('访客侧未能独立核实'),
    });
  });
  it('checks the logged-in second page for a hidden reply with the exact parent', async () => {
    const api = new BilibiliPlatform(() => 'SESSDATA=s; bili_jct=c', async (url, init) => {
      const self = new Headers(init?.headers).has('cookie');
      const page = new URL(String(url)).searchParams.get('pn');
      return Response.json({ code: 0, data: { page: { count: self ? 21 : 20 },
        replies: self && page === '2' ? [{ rpid: '567', root: 100, parent: 101, state: 17 }] : [] } });
    });
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'self-only', detail: expect.stringContaining('目标楼层'),
    });
  });
  it('recognizes explicit self-only state and does not confuse a missing page with hidden content', async () => {
    let state = 17;
    const api = new BilibiliPlatform(
      () => 'SESSDATA=s; bili_jct=c',
      async (_url, init) => {
        const owner = new Headers(init?.headers).has('cookie');
        return Response.json({ code: 0, data: { replies: owner ? [{ rpid: '567', state }] : [] } });
      },
    );
    expect(await api.checkVisibility(target, '567')).toMatchObject({
      status: 'self-only',
      platformState: 17,
    });
    state = 0;
    expect(await api.checkVisibility(target, '567')).toMatchObject({ status: 'unconfirmed' });
  });
});

it('reads top-level comments using the current signed endpoint and its opaque cursor', async () => {
  const urls: URL[] = [];
  const api = new BilibiliPlatform(
    () => '',
    async (url) => {
      const u = new URL(String(url));
      urls.push(u);
      return u.pathname.endsWith('/nav')
        ? Response.json({
            code: -101,
            data: {
              wbi_img: {
                img_url: 'https://i.hdslb.com/' + 'a'.repeat(32) + '.png',
                sub_url: 'https://i.hdslb.com/' + 'b'.repeat(32) + '.png',
              },
            },
          })
        : Response.json({
            code: 0,
            data: {
              cursor: {
                all_count: 2,
                is_end: false,
                pagination_reply: { next_offset: 'opaque-next' },
              },
              replies: [{ rpid: '123', content: { message: '正文' } }],
            },
          });
    },
  );
  const target = { oid: '99', type: 1, root: '0', parent: '0' };
  const first = await api.comments(target, 1);
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).toBe('opaque-next');
  await api.comments(target, 2, undefined, first.nextCursor);
  expect(urls.at(-1)?.pathname).toBe('/x/v2/reply/wbi/main');
  expect(JSON.parse(urls.at(-1)!.searchParams.get('pagination_str')!).offset).toBe('opaque-next');
});

it('does not fall back to a direct POST when official-page sending fails', async () => {
  let apiCalls = 0;
  const api = new BilibiliPlatform(
    () => '',
    async () => {
      apiCalls++;
      throw Error('unexpected network');
    },
    undefined,
    async () => {
      throw new Error('browser unavailable');
    },
  );
  await expect(api.send({ oid: '99', type: 1, root: '0', parent: '0' }, '你好')).rejects.toThrow(
    'browser unavailable',
  );
  expect(apiCalls).toBe(0);
});

it('round-trips complete login through Cortico secretReader after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'socialmedia-secret-roundtrip-'));
  try {
    const key = 'SOCIALMEDIA_TEST_' + randomUUID().replaceAll('-', '');
    const value = cleanCookie(
      'SESSDATA=approved-session; bili_jct=approved-csrf; DedeUserID=42; buvid3=browser-device',
    );
    const file = join(dir, '.env');
    writeFileSync(file, key + '=' + value + '\n');
    expect(secretReader(file)(key)).toBe(value);
    expect(secretReader(file)(key)).toContain('bili_jct=approved-csrf');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('keeps the actual owner ID from video details independently of its display name', async () => {
  const api = new BilibiliPlatform(() => '', async () => Response.json({
    code: 0, data: {
      aid: 99, bvid: 'BV1xx411c7mD', pages: [{ cid: 123, duration: 30, part: '正片' }],
      owner: { mid: '12345678901234567', name: '同名作者' },
    },
  }));
  await expect(api.video('BV1xx411c7mD')).resolves.toMatchObject({
    aid: '99', ownerId: '12345678901234567', author: '同名作者',
  });
});

it('reads creator works from the signed official UID endpoint without nickname search', async () => {
  const calls: URL[] = [];
  const api = new BilibiliPlatform(
    () => '',
    async (url) => {
      const u = new URL(String(url));
      calls.push(u);
      if (u.pathname.endsWith('/nav'))
        return Response.json({
          code: 0,
          data: {
            wbi_img: {
              img_url: 'https://i.hdslb.com/' + 'a'.repeat(32) + '.png',
              sub_url: 'https://i.hdslb.com/' + 'b'.repeat(32) + '.png',
            },
          },
        });
      return Response.json({
        code: 0,
        data: {
          list: {
            vlist: [
              {
                aid: 99,
                bvid: 'BV1xx411c7mD',
                mid: 7,
                title: '作品',
                author: '作者',
                created: 123,
              },
            ],
          },
        },
      });
    },
  );
  await expect(api.creatorVideos('7', 1)).resolves.toMatchObject({
    items: [{ aid: '99', ownerId: '7', title: '作品', publishedAt: 123 }],
  });
  const u = calls.at(-1)!;
  expect(u.pathname).toBe('/x/space/wbi/arc/search');
  expect(u.searchParams.get('mid')).toBe('7');
  expect(u.searchParams.get('w_rid')).toMatch(/^[a-f0-9]{32}$/);
  await expect(api.creatorVideos('../8')).rejects.toThrow();
  expect(calls).toHaveLength(2);
});

it('sends a real focus mention mapping through the selected API path and never invents a browser fallback', async () => {
  let form: URLSearchParams | undefined;
  const api = new BilibiliPlatform(
    () => 'SESSDATA=test;bili_jct=csrf;DedeUserID=42;buvid3=device-3;buvid4=device-4',
    async (url, init) => {
      if (String(url).includes('/nav'))
        return Response.json({
          code: 0,
          data: {
            wbi_img: {
              img_url: 'https://i.hdslb.com/' + 'a'.repeat(32) + '.png',
              sub_url: 'https://i.hdslb.com/' + 'b'.repeat(32) + '.png',
            },
          },
        });
      form = new URLSearchParams(String(init?.body));
      return Response.json({ code: 0, data: { rpid_str: '123' } });
    },
  );
  await api.send({ oid: '99', type: 1, root: '0', parent: '0' }, '来看看这个', undefined, '42', {
    id: '7',
    name: '主人',
  });
  expect(form?.get('message')).toBe('@主人 来看看这个');
  expect(JSON.parse(form?.get('at_name_to_mid') ?? '{}')).toEqual({ 主人: 7 });
});
