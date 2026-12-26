import { focusStatus, focusView, type FocusSnapshot } from '../src/webui/focus.ts';
import { SOCIALMEDIA_DEFAULTS } from '../src/config.ts';
// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { voiceSettings } from '../src/webui/voice.ts';
import { VOICE_RULES } from '../src/voice-rules.ts';
import { connectionEvidence, mount, mountSettings } from '../src/webui/client.ts';
import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
async function expandWorks(root: HTMLElement) {
  for (const d of root.querySelectorAll<HTMLDetailsElement>('.sm-video')) {
    d.open = true;
    d.dispatchEvent(new Event('toggle'));
  }
  await new Promise((r) => setTimeout(r, 0));
}
describe('operator desk', () => {
  it('renders untrusted text literally, preserves scroll, and never sends cookies into a model', async () => {
    const root = document.createElement('div');
    document.body.append(root);
    const controller = new AbortController();
    const intervals: Array<() => void> = [];
    const state = {
      credentialSaved: false,
      pending: 1,
      unknown: 0,
      platforms: [{ id: 'bilibili', enabled: true, monitor: false, posting: false }],
      inbox: [
        {
          id: 'i',
          author: '<img src=x onerror=alert(1)>',
          text: '<script>bad()</script>',
          status: 'pending',
          target: { oid: '1', parent: '2' },
          occurredAt: 123,
          url: 'javascript:bad()',
        },
      ],
      outbox: [],
    };
    const ctx = {
      root,
      signal: controller.signal,
      invoke: async () => state,
      interval: (fn: () => void) => {
        intervals.push(fn);
        return { dispose() {} };
      },
      setConfig: async () => '',
    } as unknown as WebUiPanelContext;
    mount(ctx);
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector<HTMLDetailsElement>('.sm-video')?.open).toBe(false);
    await expandWorks(root);
    expect(root.querySelector('script')).toBeNull();
    expect(root.querySelector('a')).toBeNull();
    expect(root.textContent).toContain('<script>bad()</script>');
    expect(root.querySelectorAll('input[type=checkbox]')).toHaveLength(0);
    const list = root.querySelector('.sm-list') as HTMLElement;
    list.scrollTop = 123;
    intervals[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(list.scrollTop).toBe(123);
    controller.abort();
    root.remove();
  });
});

it('shows the reason for an unsent Tieba reply without opening its receipt', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const target = { oid: '111', root: '12', parent: '12', type: 4 };
  const record = { id: 'out1', platform: 'tieba', target, createdAt: new Date().toISOString(),
    status: 'rejected', text: '打算回复的话', detail: '官网未能唯一核对原楼层编号；未提交。' };
  mount({ root, signal: controller.signal, interval: () => ({ dispose() {} }),
    invoke: async () => ({ platforms: [], inbox: [], outbox: [record], pending: 0, unknown: 0 }),
  } as unknown as WebUiPanelContext);
  try {
    await new Promise(r => setTimeout(r, 0));
    expect(root.querySelector('.sm-video-header')?.textContent).toContain('0 条已发出 · 1 条未发出');
    await expandWorks(root);
    const card = root.querySelector('.sm-event')!;
    expect(card.querySelector('.sm-speaker')?.textContent).toBe('拟发内容');
    expect(card.querySelector(':scope > .sm-muted')?.textContent).toContain(record.detail);
    expect(card.querySelector('a')?.href).toBe('https://tieba.baidu.com/p/111?pid=12#12');
  } finally { controller.abort(); root.remove(); }
});

it('shows past Bilibili drafts and visibility warnings without disabling new replies', async () => {
  const root = document.createElement('div'), controller = new AbortController();
  document.body.append(root);
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText } });
  const text = '第一行\n' + '完整草稿'.repeat(90) + '<img src=x>';
  const state = {
    pending: 0, unknown: 0, inbox: [], outbox: [],
    platforms: ['bilibili', 'douyin'].map(id => ({ id, enabled: true, posting: true })),
    activity: {
      streak: 4, pauseUntil: Date.now() + 90_000,
      biliDrafts: Array.from({ length: 21 }, (_, i) => ({
        id: String(i), createdAt: new Date().toISOString(), title: '作品' + i, original: '<script>原评论</script>',
        text, target: { type: 1, oid: '11', root: '22', parent: '33' },
      })),
    },
  };
  const invoke = vi.fn(async (_method: string) => state);
  mount({ root, signal: controller.signal, interval: () => ({ dispose() {} }), invoke } as unknown as WebUiPanelContext);
  try {
    await vi.waitFor(() => expect(root.querySelector('.sm-route-help')?.textContent).toContain('新评论仍按原设置处理'));
    const drafts = root.querySelector<HTMLDetailsElement>('.sm-bili-drafts')!;
    const bili = root.querySelector<HTMLButtonElement>('.sm-routes button[data-platform=bilibili]')!;
    expect(bili.textContent).not.toContain('暂缓发评');
    expect(bili.textContent).toContain('允许发言');
    expect(drafts.hidden).toBe(false);
    drafts.open = true;
    expect(drafts.querySelectorAll('article')).toHaveLength(20);
    expect(drafts.querySelector('script,img')).toBeNull();
    expect(drafts.querySelector('blockquote')?.textContent).toBe('<script>原评论</script>');
    expect(drafts.querySelector('.sm-body')?.textContent).toBe(text);
    expect(drafts.querySelector('a')?.href).toBe('https://www.bilibili.com/video/av11/?comment_root_id=22&comment_secondary_id=33#reply33');
    expect(root.querySelector('.sm-rates')?.textContent).toContain('暂无发送');
    expect(root.querySelectorAll('.sm-video')).toHaveLength(0);
    const copy = drafts.querySelector('button')!;
    copy.click();
    await vi.waitFor(() => expect(drafts.textContent).toContain('草稿已复制'));
    expect(writeText).toHaveBeenCalledWith(text);
    writeText.mockRejectedValueOnce(new Error('denied'));
    copy.click();
    await vi.waitFor(() => expect(drafts.textContent).toContain('手动复制'));
    root.querySelector<HTMLButtonElement>('.sm-routes button[data-platform=douyin]')!.click();
    expect(drafts.hidden).toBe(true);
    expect(root.querySelector('.sm-route-help')?.textContent).not.toContain('草稿');
    state.activity.pauseUntil = 0;
    bili.click();
    expect(drafts.hidden).toBe(false);
    expect(drafts.open).toBe(true);
    expect(bili.textContent).toContain('允许发言');
    expect(invoke.mock.calls.map(c => c[0])).toEqual(['status']);
  } finally {
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else delete (navigator as any).clipboard;
    controller.abort();
    root.remove();
  }
});

it('shows Bilibili platform notices and independent guest evidence, rechecking only the original receipt', async () => {
  const root = document.createElement('div'), controller = new AbortController();
  document.body.append(root);
  const record = {
    id: 'sent1', platform: 'bilibili', status: 'sent', receiptId: '123', text: '一条回复',
    createdAt: new Date().toISOString(), target: { type: 1, oid: '1', root: '22', parent: '33' },
    platformNotice: '<svg>审核中</svg>',
    acknowledgedAt: new Date().toISOString(), visibilityFollowupResult:'visible', visibilityLateResult:'absent',
    visibility: { status: 'self-only', guestCheck: 'absent', checkedAt: new Date().toISOString(), detail: '平台状态 17' },
  };
  const invoke = vi.fn(async (method: string, _args?: unknown[]) => {
    if (method === 'verify') {
      record.visibility = { ...record.visibility, status: 'public', guestCheck: 'visible', detail: '访客查到' };
      return record;
    }
    return { platforms: [], inbox: [], outbox: [record], pending: 0, unknown: 0 };
  });
  mount({ root, signal: controller.signal, interval: () => ({ dispose() {} }), invoke } as unknown as WebUiPanelContext);
  try {
    await vi.waitFor(() => expect(root.querySelector('.sm-video')).not.toBeNull());
    await expandWorks(root);
    expect(root.querySelector('.sm-platform-notice')?.textContent).toContain(record.platformNotice);
    expect(root.querySelector('.sm-platform-notice svg')).toBeNull();
    expect(root.querySelector('.sm-receipt-check')?.textContent).toContain('回执 123 · 访客列表未找到该编号');
    expect(root.textContent).toContain('5 分钟后 · 访客可见　30 分钟后 · 访客未见');
    const row = root.querySelector<HTMLDetailsElement>('.sm-receipt')!;
    row.open = true;
    const buttons = root.querySelectorAll<HTMLButtonElement>('.sm-event button');
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toBe('复查公开状态');
    buttons[0].click();
    await vi.waitFor(() => expect(root.querySelector('.sm-receipt-check')?.textContent).toContain('访客列表已查到该编号'));
    expect(invoke.mock.calls[1]).toEqual(['verify', ['sent1']]);
    expect(invoke.mock.calls.map(c => c[0])).toEqual(['status', 'verify', 'status']);
  } finally { controller.abort(); root.remove(); }
});

it('separates video replies, top-level receipts and late guest reads only in the Bilibili breakdown', async () => {
  const root = document.createElement('div'), controller = new AbortController();
  document.body.append(root);
  const now = Date.now();
  const outbox = [
    ['bilibili', '0', 1, 'self-only', undefined],
    ['bilibili', '12', 1, 'unconfirmed', 'absent'],
    ['bilibili', '13', 1, 'public', 'visible'],
    ['bilibili', '14', 1, 'self-only', 'inconclusive'],
    ['bilibili', '15', 17, 'self-only', 'absent'],
    ['douyin', '16', 1, 'self-only', 'absent'],
    ['bilibili', '17', 1, 'self-only', 'absent'],
  ].map(([platform, parent, type, status, late], i) => ({
    id: String(i), platform, receiptId: String(100 + i), status: 'sent', text: '发言' + i,
    target: { type, oid: String(1000 + i), root: parent, parent },
    visibility: {status, checkedAt: new Date(now).toISOString(), detail: ''}, visibilityLateResult: late,
    createdAt: new Date(now - (i === 6 ? 2 : 0.1) * 86400000).toISOString(),
  }));
  const invoke = vi.fn(async () => ({platforms:[{id:'bilibili',enabled:true},{id:'douyin',enabled:true}],
    inbox: [], outbox, pending: 0, unknown: 0}));
  mount({ root, signal: controller.signal, interval: () => ({dispose() {}}), invoke } as unknown as WebUiPanelContext);
  try {
    await vi.waitFor(() => expect(root.querySelector('.sm-routes [data-platform=bilibili]')).not.toBeNull());
    const [day, week] = root.querySelectorAll<HTMLElement>('.sm-video-rates');
    expect(day.hidden).toBe(true);
    root.querySelector<HTMLButtonElement>('.sm-routes [data-platform=bilibili]')!.click();
    expect(day.hidden).toBe(false);
    const cells = (node: HTMLElement) => Array.from(node.querySelectorAll('tr'),
      row => Array.from(row.cells, cell => cell.textContent));
    expect(cells(day)).toEqual([
      ['视频评论', '回执', '访客可见', '仅自己可见', '待核实'],
      ['主楼', '1', '0', '1', '0'],
      ['楼中楼', '3', '1', '1', '1'],
    ]);
    expect(day.textContent).toContain('满 30 分钟后复查 · 访客可见 1 · 访客未见 1 · 未核实 1');
    expect(cells(week)[2]).toEqual(['楼中楼', '4', '1', '2', '1']);
    root.querySelector<HTMLButtonElement>('.sm-routes [data-platform=douyin]')!.click();
    expect(day.hidden).toBe(true);
    expect(week.textContent).toBe('');
    expect(invoke).toHaveBeenCalledTimes(1);
  } finally { controller.abort(); root.remove(); }
});

it('keeps self-only receipts without routine recheck controls', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const calls: string[] = [];
  const state = {
    credentialSaved: true,
    pending: 0,
    unknown: 0,
    platforms: [],
    inbox: [],
    outbox: [
      {
        id: 'send1',
        status: 'sent',
        receiptId: '567',
        createdAt: new Date().toISOString(),
        text: '测试',
        target: { oid: '99', parent: '100' },
        visibility: {
          status: 'self-only',
          detail: '平台限制公开展示',
          checkedAt: new Date().toISOString(),
        },
      },
    ],
  };
  mount({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    setConfig: async () => '',
    invoke: async (method: string) => {
      calls.push(method);
      return state;
    },
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  await expandWorks(root);
  expect(root.textContent).toContain('仅自己可见');
  expect(root.querySelector('time')?.textContent).toBe(
    new Date(state.outbox[0].createdAt).toLocaleString(),
  );
  expect([...root.querySelectorAll('button')].some((b) => b.textContent === '复查公开状态')).toBe(
    false,
  );
  expect(calls).toEqual(['status']);
  controller.abort();
  root.remove();
});

it('saves shared hours and media together while preserving another platform draft across refreshes', async () => {
  const root = document.createElement('div'), controller = new AbortController();
  const polls: Array<() => void> = [], changes: Array<Record<string, unknown>> = [];
  const state = { credentialSaved: false, pending: 0, unknown: 0, platforms: [], inbox: [], outbox: [], config: structuredClone(SOCIALMEDIA_DEFAULTS) };
  mountSettings({
    root, signal: controller.signal,
    interval: (fn: () => void) => { polls.push(fn); return { dispose() {} }; },
    invoke: async (name: string, args: unknown[]) => {
      if (name === 'settings') { changes.push(args[0] as Record<string, unknown>); return { message: '已保存' }; }
      return state;
    },
  } as unknown as WebUiPanelContext);
  try {
    await vi.waitFor(() => expect(root.querySelector('.sm-active-hours')?.textContent).toContain('全天可活动'));
    const section = root.querySelector<HTMLDetailsElement>('.sm-active-hours')!;
    section.open = true;
    section.querySelector<HTMLInputElement>('input[type=checkbox]')!.click();
    const fields = section.querySelectorAll<HTMLInputElement>('input[type=time]');
    fields[0].value = '22:00'; fields[1].value = '07:30';
    fields[1].dispatchEvent(new Event('input'));
    for (const poll of polls) poll();
    await Promise.resolve();
    const tab = root.querySelector<HTMLButtonElement>('.sm-experiments button[data-platform="xiaohongshu"]')!;
    expect(tab.querySelector('.sm-risk-badge')?.textContent).toBe('易风控');
    tab.click();
    const panel = root.querySelector<HTMLElement>('[role="tabpanel"][data-platform="xiaohongshu"]')!;
    expect(panel.hidden).toBe(false);
    const activity = panel.querySelector('.sm-activity-settings')!;
    expect(activity.querySelector('.sm-active-hours')).toBe(section);
    expect(section.open).toBe(true);
    expect(activity.querySelector('.sm-platform-roaming summary')?.textContent).toContain('小红书活跃度');
    expect(root.querySelectorAll('.sm-active-hours')).toHaveLength(1);
    const risk = panel.querySelector('.sm-posting-risk')!;
    expect(risk.textContent).toContain('被限制发言');
    expect(panel.querySelector('input[aria-describedby="' + risk.id + '"]')).not.toBeNull();
    expect(fields[0].value).toBe('22:00');
    const save = panel.querySelector<HTMLButtonElement>('.sm-platform-savebar button')!;
    expect(save.textContent).toBe('保存时段');
    const other = root.querySelector<HTMLInputElement>('[aria-label="网页加载等待上限（秒）"]')!;
    other.value = '90';
    other.dispatchEvent(new Event('input', { bubbles: true }));
    const frames = root.querySelector<HTMLInputElement>('[aria-label="每次最多抽几帧视频"]')!;
    frames.value = '7';
    frames.dispatchEvent(new Event('input', { bubbles: true }));
    expect(save.textContent).toBe('保存这些修改');
    save.click();
    await vi.waitFor(() => expect(changes).toEqual([{
      'worlds.socialmedia.activeHours.enabled': true, 'worlds.socialmedia.activeHours.start': '22:00',
      'worlds.socialmedia.activeHours.end': '07:30',
      'worlds.socialmedia.media.maxVideoFrames': 7,
    }]));
    await vi.waitFor(() => expect(save.disabled).toBe(true));
    expect(other.value).toBe('90');
    expect(root.querySelector('[role="tab"][data-platform="douyin"]')?.getAttribute('data-edited')).toBe('true');
  } finally { controller.abort(); root.remove(); }
});

it('offers reference presets and preserves unsaved custom limits across refreshes', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const intervals: Array<() => void> = [],
    changes: Array<Record<string, unknown>> = [];
  const state = {
    credentialSaved: true,
    pending: 0,
    unknown: 0,
    platforms: [],
    inbox: [],
    outbox: [],
    roaming: {
      enabled: true,
      usedToday: 0,
      limits: structuredClone(SOCIALMEDIA_DEFAULTS.roaming),
      recent: [],
    },
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: (fn: () => void) => {
      intervals.push(fn);
      return { dispose() {} };
    },
    invoke: async (method: string, args: unknown[]) => {
      if (method === 'settings') {
        changes.push(args[0] as Record<string, unknown>);
        return { message: '已保存' };
      }
      return state;
    },
    setConfig: async () => '',
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const field = root.querySelector(
      '[aria-label="B站闲逛 · 连续空闲多久再闲逛（分钟）"]',
    ) as HTMLInputElement;
    field.value = '21';
    field.dispatchEvent(new Event('input'));
    intervals[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(field.value).toBe('21');
    const save = [...root.querySelectorAll('button')].find((b) => b.textContent === '保存B站设置')!;
    save.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(changes[0]['worlds.socialmedia.platforms.bilibili.roaming.idleMinutes']).toBe(21);
    const preset = root.querySelector<HTMLButtonElement>(
      '.sm-platform-card[data-platform="bilibili"] [data-roam-preset="light"]',
    )!;
    preset.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(changes[1]['worlds.socialmedia.platforms.bilibili.roaming.maxDailySessions']).toBe(4);
    expect(changes[1]).not.toHaveProperty('worlds.socialmedia.roaming.enabled');
  } finally {
    controller.abort();
    root.remove();
  }
});

it('collapses long historical comments and keeps expanded bodies open on refresh', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const intervals: Array<() => void> = [];
  const state = {
    credentialSaved: true,
    pending: 0,
    unknown: 0,
    platforms: [],
    inbox: [],
    outbox: [
      {
        id: 'long',
        platform: 'bilibili',
        accountId: '42',
        text: '这是一条很长的公开评论。'.repeat(30),
        target: { oid: '99', type: 1, root: '0', parent: '0' },
        createdAt: '2026-10-23T00:00:00Z',
        status: 'sent',
        receiptId: '123',
      },
    ],
  };
  mount({
    root,
    signal: controller.signal,
    invoke: async () => state,
    interval: (fn: () => void) => {
      intervals.push(fn);
      return { dispose() {} };
    },
    setConfig: async () => '',
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    await expandWorks(root);
    const body = root.querySelector<HTMLDetailsElement>('.sm-long-message');
    expect(body).not.toBeNull();
    expect(body!.open).toBe(false);
    body!.open = true;
    state.outbox[0].receiptId = '124';
    intervals[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector<HTMLDetailsElement>('.sm-long-message')!.open).toBe(true);
  } finally {
    controller.abort();
    root.remove();
  }
});

it('lets users fill their own owner and saves focus without losing other unsaved edits', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const intervals: Array<() => void> = [];
  const changes: Array<Record<string, unknown>> = [];
  const state = {
    credentialSaved: true,
    pending: 0,
    unknown: 0,
    platforms: [],
    inbox: [],
    outbox: [],
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: (fn: () => void) => {
      intervals.push(fn);
      return { dispose() {} };
    },
    setConfig: async () => '',
    invoke: async (method: string, args: unknown[]) => {
      if (method === 'settings') {
        const values = args[0] as Record<string, unknown>;
        changes.push(values);
        for (const [key, value] of Object.entries(values))
          if (key.startsWith('worlds.socialmedia.focus.'))
            (state.config.focus as unknown as Record<string, unknown>)[key.split('.').at(-1)!] =
              value;
        return { message: '已保存' };
      }
      return state;
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const owner = root.querySelector(
      '[aria-label="主人账号（UID、主页链接或昵称）"]',
    ) as HTMLInputElement;
    expect(owner.value).toBe('');
    owner.value = '同名';
    owner.dispatchEvent(new Event('input'));
    const quota = root.querySelector(
      '[aria-label="抖音每日普通发布上限"]',
    ) as HTMLInputElement | null;
    const other =
      quota ??
      [...root.querySelectorAll<HTMLInputElement>('input')].find(
        (i) =>
          i.getAttribute('aria-label')?.includes('每日') &&
          !i.getAttribute('aria-label')?.includes('关注'),
      )!;
    const savedOther = other.value;
    other.value = '67';
    other.dispatchEvent(new Event('input'));
    [...root.querySelectorAll('button')].find((b) => b.textContent === '保存B站设置')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(changes[0]['worlds.socialmedia.focus.account']).toBe('同名');
    expect(
      Object.keys(changes[0]).every(
        (k) => !k.includes('platforms.douyin'),
      ),
    ).toBe(true);
    expect(other.value).toBe('67');
    intervals[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(owner.value).toBe('同名');
    expect(other.value).not.toBe(savedOther);
  } finally {
    controller.abort();
    root.remove();
  }
});
it('shows pinned owner and literal recent-work titles while preserving the focus fold', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const intervals: Array<() => void> = [];
  const state = {
    credentialSaved: true,
    pending: 0,
    unknown: 0,
    platforms: [],
    inbox: [],
    outbox: [],
    focus: {
      enabled: true,
      input: '同名',
      limit: 12,
      binding: {
        accountId: '42',
        input: '同名',
        ownerId: '7',
        name: '同名',
        method: 'first-contact',
      },
      works: [
        {
          aid: '99',
          id: 'av99',
          title: '<img src=x onerror=alert(1)>',
          url: 'https://www.bilibili.com/video/av99/',
          updatedAt: '',
          participation: 'unseen',
          comments: 0,
        },
      ],
    },
  };
  mount({
    root,
    signal: controller.signal,
    interval: (fn: () => void) => {
      intervals.push(fn);
      return { dispose() {} };
    },
    setConfig: async () => '',
    invoke: async () => state,
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const card = root.querySelector<HTMLDetailsElement>('.sm-focus-card')!;
    expect(card.open).toBe(false);
    expect(card.textContent).toContain('UID 7');
    expect(card.querySelector('img')).toBeNull();
    card.open = true;
    state.focus.works[0].participation = 'accepted';
    intervals[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(card.open).toBe(true);
    expect(card.textContent).toContain('已发送');
  } finally {
    controller.abort();
    root.remove();
  }
});

it('promotes the existing Bilibili login controls only in official window mode and checks the bound account', async () => {
  const root = document.createElement('div'), controller = new AbortController();
  document.body.append(root);
  const intervals: Array<() => void> = [];
  const browser = { available: true, running: false, loginOpen: false, officialWindow: true, ordinaryEdgeAvailable: true, ordinaryLogin: false };
  const calls: [string, unknown[]][] = [];
  mountSettings({
    root, signal: controller.signal,
    interval: (fn: () => void) => { intervals.push(fn); return { dispose() {} }; },
    invoke: async (method: string, args: unknown[] = []) => {
      if (method === 'status') return {
        platforms: [{ id: 'bilibili', enabled: true, account: { id: '42', name: '测试账号' } }],
        publishing: { transport: 'browser', browser }, inbox: [], outbox: [], pending: 0, unknown: 0,
      };
      if (method === 'bilibiliLogin') browser.loginOpen = true;
      if (method === 'bilibiliClose' || method === 'bilibiliFinishLogin') browser.loginOpen = false;
      calls.push([method, args]);
      return { detail: '已核对' };
    },
  } as unknown as WebUiPanelContext);
  const button = (name: string) => [...root.querySelectorAll('button')].find(b => b.textContent === name)!;
  try {
    await vi.waitFor(() => expect(button('打开B站网页登录').closest('details')).toBeNull());
    const open = button('打开B站网页登录');
    const credentials = root.querySelector('textarea[aria-label="B站登录 Cookie"]')!.closest('details')!;
    expect(button('扫码登录').hidden).toBe(true);
    expect(credentials.hidden).toBe(true);
    expect(open.closest('.sm-login-desk')?.textContent).toContain('测试账号');
    expect(open.closest('.sm-login-desk')?.textContent).toContain('空闲时可直接关闭');
    const finish = button('完成B站网页登录');
    const close = button('关闭B站登录窗口');
    expect(finish.hidden).toBe(true);
    expect(close.hidden).toBe(true);
    for (const b of [open, finish, open, close]) {
      expect(b.hidden).toBe(false);
      b.click();
      await vi.waitFor(() => expect(b.disabled).toBe(false));
      expect(finish.hidden).toBe(!browser.loginOpen);
      expect(close.hidden).toBe(!browser.loginOpen);
      expect(open.textContent).toBe(browser.loginOpen ? '切回登录窗口' : '打开B站网页登录');
    }
    expect(calls).toEqual([['bilibiliLogin', []], ['bilibiliFinishLogin', ['42']], ['bilibiliLogin', []], ['bilibiliClose', []]]);
    expect(open.closest('.sm-login-desk')?.textContent).toContain('普通 Edge 独立窗口');
    const native = button('备用 Edge 登录');
    expect(native.hidden).toBe(false);
    browser.ordinaryLogin = true;
    native.click();
    await vi.waitFor(() => expect(button('取消登录核对')).toBeTruthy());
    expect(calls.at(-1)).toEqual(['bilibiliOrdinaryEdge', []]);
    expect(open.hidden).toBe(true);
    expect(open.closest('.sm-login-desk')?.textContent).toContain('关闭该独立窗口');
    browser.ordinaryLogin = false;
    browser.officialWindow = false;
    intervals.at(-1)!();
    await vi.waitFor(() => expect(button('扫码登录').hidden).toBe(false));
    expect(credentials.hidden).toBe(false);
    expect(native.hidden).toBe(true);
    expect(button('打开B站网页登录')).toBe(open);
    expect(open.closest('details')).not.toBeNull();
    open.click();
    await vi.waitFor(() => expect(finish.hidden).toBe(false));
    button('完成B站网页登录').click();
    expect(calls.at(-1)).toEqual(['bilibiliFinishLogin', []]);
  } finally { controller.abort(); root.remove(); }
});

it('retires superseded Bilibili QR codes and ignores a late QR response after changing login mode', async () => {
  const root = document.createElement('div'), controller = new AbortController();
  document.body.append(root);
  const intervals = new Map<number, () => void>();
  const config = structuredClone(SOCIALMEDIA_DEFAULTS);
  let requested = 0, polls = 0;
  let resolveLogin!: (value: { image: string }) => void;
  const late = new Promise<{ image: string }>(resolve => { resolveLogin = resolve; });
  const qr = { image: 'data:image/png;base64,AA==' };
  mountSettings({
    root, signal: controller.signal,
    interval: (fn: () => void, ms: number) => { intervals.set(ms, fn); return { dispose() {} }; },
    invoke: async (method: string) => {
      if (method === 'login') return ++requested === 1 ? qr : late;
      if (method === 'loginPoll') { polls++; return { status: 'superseded' }; }
      return { config, platforms: [], inbox: [], outbox: [], pending: 0, unknown: 0 };
    },
  } as unknown as WebUiPanelContext);
  try {
    const login = [...root.querySelectorAll('button')].find(b => b.textContent === '扫码登录')!;
    const box = root.querySelector<HTMLElement>('.sm-login')!;
    await vi.waitFor(() => expect(login.hidden).toBe(false));
    login.click();
    await vi.waitFor(() => expect(box.hidden).toBe(false));
    intervals.get(3000)!();
    await vi.waitFor(() => expect(box.hidden).toBe(true));
    intervals.get(3000)!();
    expect(polls).toBe(1);
    login.click();
    config.browser.officialWindow = true;
    intervals.get(10000)!();
    await vi.waitFor(() => expect(login.hidden).toBe(true));
    resolveLogin(qr);
    await vi.waitFor(() => expect(login.disabled).toBe(false));
    expect(box.hidden).toBe(true);
    expect(box.querySelector('img')!.hasAttribute('src')).toBe(false);
    intervals.get(3000)!();
    expect(polls).toBe(1);
  } finally { controller.abort(); root.remove(); }
});

it('shows per-button progress and durable login, browser and sync results near the controls', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const intervals: Array<() => void> = [];
  const state = {
    credentialSaved: true,
    pending: 0,
    unknown: 0,
    platforms: [
      {
        id: 'bilibili',
        enabled: true,
        monitor: true,
        posting: true,
        account: { id: '42', name: '测试账号' },
      },
    ],
    inbox: [],
    outbox: [],
  };
  let finish!: (v: unknown) => void;
  const connection = new Promise((resolve) => {
    finish = resolve;
  });
  mountSettings({
    root,
    signal: controller.signal,
    setConfig: async () => '',
    interval: (fn: () => void) => {
      intervals.push(fn);
      return { dispose() {} };
    },
    invoke: async (method: string) =>
      method === 'connect'
        ? connection
        : method === 'browserCheck'
          ? { detail: '官方评论组件已就绪；此检查没有发评论。' }
          : method === 'sync'
            ? {
                ...state,
                operation: {
                  status: 'completed',
                  detail: '同步完成：新增0条通知，当前0条待处理。',
                },
              }
            : state,
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const buttons = () => [...root.querySelectorAll('button')];
    const login = buttons().find((b) => b.textContent === '检查登录')!;
    login.click();
    expect(login.disabled).toBe(true);
    expect(root.textContent).toContain('正在核对登录');
    finish({ id: '42', name: '测试账号' });
    await new Promise((r) => setTimeout(r, 0));
    expect(root.textContent).toContain('登录有效');
    expect(root.textContent).toContain('测试账号');
    buttons()
      .find((b) => b.textContent === '检查网页发评')!
      .click();
    await new Promise((r) => setTimeout(r, 0));
    intervals[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector('.sm-connection-results')?.textContent).toContain(
      '官方评论组件已就绪',
    );
    buttons()
      .find((b) => b.textContent === '立即同步')!
      .click();
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector('.sm-connection-results')?.textContent).toContain('新增0条通知');
    expect(login.disabled).toBe(false);
  } finally {
    controller.abort();
    root.remove();
  }
});
it('keeps a failed diagnostic visible across automatic refreshes', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const intervals: Array<() => void> = [];
  const state = {
    credentialSaved: false,
    pending: 0,
    unknown: 0,
    platforms: [],
    inbox: [],
    outbox: [],
  };
  mountSettings({
    root,
    signal: controller.signal,
    setConfig: async () => '',
    interval: (fn: () => void) => {
      intervals.push(fn);
      return { dispose() {} };
    },
    invoke: async (method: string) => {
      if (method === 'connect') throw Error('登录已失效，请扫码登录');
      return state;
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    [...root.querySelectorAll('button')].find((b) => b.textContent === '检查登录')!.click();
    await new Promise((r) => setTimeout(r, 0));
    intervals[1]();
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector('.sm-connection-results')?.textContent).toContain('登录已失效');
  } finally {
    controller.abort();
    root.remove();
  }
});

it('shows separate Douyin controls and preserves feedback after a read-only check', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const calls: string[] = [];
  const state = {
    credentialSaved: false,
    pending: 0,
    unknown: 0,
    inbox: [],
    outbox: [],
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [
      { id: 'bilibili', enabled: true, posting: false, monitor: false },
      { id: 'douyin', enabled: true, posting: false, monitor: false },
    ],
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string) => {
      calls.push(method);
      return method === 'douyinCheck' ? { detail: '已读取 · 5条评论；未发送任何内容。' } : state;
    },
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  const input = root.querySelector<HTMLInputElement>('[aria-label="抖音读取测试的视频"]')!;
  expect(input).not.toBeNull();
  input.value = '7697799441646256819';
  const check = [...root.querySelectorAll('button')].find((b) => b.textContent === '测试抖音读取')!;
  check.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toContain('douyinCheck');
  expect(root.textContent).toContain('5条评论');
  expect(root.textContent).toContain('完整字幕和全站回复通知未接入');
  const intake = root.querySelector('.sm-intake-settings')!;
  expect(intake.querySelector('summary')?.textContent).toContain('评论 @ 与私信分享');
  expect(intake.textContent).toContain('只在本次运行有效');
  expect(intake.querySelectorAll('input[type=checkbox]')).toHaveLength(2);
  expect(root.querySelector('.sm-owner-chat-settings summary')?.textContent).toContain('未开启');
  expect(root.querySelector('.sm-owner-chat-settings')?.textContent).toContain('重启后关闭');
  expect(root.textContent).not.toContain('全站收到的 @、别人回复 Bot');
  controller.abort();
  root.remove();
});

it('saves Douyin focus independently without overwriting Bilibili owner settings', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const changes: any[] = [];
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [],
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string, args: any[]) => {
      if (method === 'settings') changes.push(args[0]);
      return state;
    },
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  expect(root.textContent).toContain('B站特别关注');
  expect(root.textContent).toContain('抖音特别关注');
  const input = root.querySelector<HTMLInputElement>(
    'input[aria-label="抖音主人账号（抖音号或主页链接）"]',
  )!;
  input.value = 'my_owner';
  input.dispatchEvent(new Event('input'));
  [...root.querySelectorAll('button')].find((b) => b.textContent === '保存抖音设置')!.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(changes.at(-1)['worlds.socialmedia.platforms.douyin.focus.account']).toBe('my_owner');
  expect(changes.at(-1)).not.toHaveProperty('worlds.socialmedia.focus.account');
  controller.abort();
  root.remove();
});

it('labels Douyin and Bilibili sends correctly together under All', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const records = ['bilibili', 'douyin'].map((platform, i) => ({
    id: platform,
    platform,
    accountId: 'bot',
    text: '发言' + i,
    status: 'sent',
    receiptId: '9',
    createdAt: new Date().toISOString(),
    target: { oid: String(77 + i), type: [1, 2, 5, 4][i], root: '0', parent: '0' },
  }));
  mount({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async () => ({ platforms: [], inbox: [], outbox: records, pending: 0, unknown: 0 }),
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  expect(root.querySelectorAll('.sm-video')).toHaveLength(2);
  expect(root.querySelector('[data-group-key="douyin:2:78"] .sm-eyebrow')?.textContent).toContain(
    '抖音',
  );
  expect(root.querySelector('[data-group-key="bilibili:1:77"] .sm-eyebrow')?.textContent).toContain(
    '哔哩哔哩',
  );
  controller.abort();
  root.remove();
});

it('checks the saved Douyin owner immediately without asking to post', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    calls: Array<[string, any[]]> = [];
  const cfg = structuredClone(SOCIALMEDIA_DEFAULTS);
  cfg.platforms.douyin.focus!.enabled = true;
  const state = { config: cfg, platforms: [], inbox: [], outbox: [], pending: 0, unknown: 0 };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string, args: any[] = []) => {
      calls.push([method, args]);
      return state;
    },
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  const input = root.querySelector<HTMLInputElement>(
    '[aria-label="抖音主人账号（抖音号或主页链接）"]',
  )!;
  input.value = '1234567890';
  input.dispatchEvent(new Event('input'));
  [...root.querySelectorAll('button')].find((b) => b.textContent === '保存抖音设置')!.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toContainEqual(['focusRefresh', ['douyin']]);
  expect(calls.some(([m]) => m === 'publish')).toBe(false);
  controller.abort();
  root.remove();
});

it('saves Xiaohongshu roaming without checking owner or overwriting other platform settings', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    calls: Array<[string, any[]]> = [];
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [],
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string, args: any[] = []) => {
      calls.push([method, args]);
      return state;
    },
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  const save = [...root.querySelectorAll('button')].find((b) => b.textContent === '保存小红书设置')!;
  save.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(calls.some(([m]) => m === 'settings')).toBe(false);
  const field = root.querySelector<HTMLInputElement>('[data-platform="xiaohongshu"] .sm-platform-roaming input[type="number"]')!;
  field.value = '31';
  field.dispatchEvent(new Event('input'));
  save.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(calls.some(([m]) => m === 'focusRefresh')).toBe(false);
  const saved = calls.find(([m]) => m === 'settings')![1][0];
  expect(Object.values(saved)).toEqual([31]);
  expect(
    Object.keys(saved).every(
      (k) =>
        k.startsWith('worlds.socialmedia.platforms.xiaohongshu.'),
    ),
  ).toBe(true);
  controller.abort();
  root.remove();
});

it('shows resource usage and invokes only the World-owned cache cleanup control', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    calls: string[] = [];
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [],
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
    resources: {
      todayCalls: 2,
      maxDailyVisualCalls: 20,
      publishedBytes: 1024,
      maxPublishedBytes: 536870912,
      cacheBytes: 1024,
      cacheEntries: 1,
      cacheDays: 7,
      history: { count: 0, sent: 0, bytes: 0, recent: 0, maxArchiveBytes: 536870912 },
    },
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string) => {
      calls.push(method);
      return method === 'clearMediaCache' ? { removed: 1 } : state;
    },
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  expect(root.textContent).toContain('今天已看 2 / 20 次');
  [...root.querySelectorAll('button')].find((b) => b.textContent === '清理图片缓存')!.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toContain('clearMediaCache');
  expect(root.textContent).toContain('历史附件与累计预算保留');
  expect(calls).not.toContain('publish');
  controller.abort();
  root.remove();
});

it('enables Xiaohongshu immediately like Douyin and does not require a separate settings save', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    calls: Array<[string, any[]]> = [];
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [],
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string, args: any[] = []) => {
      calls.push([method, args]);
      return state;
    },
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  const lab = root.querySelector('.sm-experiments')!;
  const input = [...lab.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find((i) =>
    i.parentElement?.textContent?.includes('启用小红书'),
  )!;
  expect(input).toBeDefined();
  input.checked = true;
  input.dispatchEvent(new Event('change'));
  await new Promise((r) => setTimeout(r, 0));
  expect(
    calls.some(
      ([m, a]) =>
        m === 'settings' && a[0]['worlds.socialmedia.platforms.xiaohongshu.enabled'] === true,
    ),
  ).toBe(true);
  controller.abort();
  root.remove();
});
it('keeps Xiaohongshu read errors visible inside its own section instead of leaving a loading message', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [{ id: 'xiaohongshu', enabled: true, posting: false }],
    publicPlatforms: { xiaohongshu: { ...SOCIALMEDIA_DEFAULTS.platforms.xiaohongshu, enabled: true } },
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string) => {
      if (method === 'expressionReadPost') throw Error('作品暂不可读');
      return state;
    },
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  const section = [...root.querySelectorAll('section')].find((s) =>
    s.querySelector('h3')?.textContent?.startsWith('小红书 ·'),
  )!;
  section.querySelector<HTMLInputElement>('[aria-label="小红书原帖链接"]')!.value =
    'https://www.xiaohongshu.com/explore/5d7fcb4500000001000190be';
  [...section.querySelectorAll('button')].find((b) => b.textContent === '读取原帖')!.click();
  await new Promise((r) => setTimeout(r, 0));
  expect(section.textContent).toContain('作品暂不可读');
  expect(section.textContent).not.toContain('正在读取原帖');
  controller.abort();
  root.remove();
});

it('groups each platform with its own folded focus, limits and connection settings', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const cfg = structuredClone(SOCIALMEDIA_DEFAULTS);
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async () => ({
      config: cfg,
      platforms: [],
      inbox: [],
      outbox: [],
      pending: 0,
      unknown: 0,
    }),
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const cards = root.querySelectorAll('.sm-platform-card');
    expect(cards).toHaveLength(4);
    for (const id of ['bilibili', 'douyin', 'xiaohongshu', 'tieba']) {
      const card = root.querySelector<HTMLElement>(
        '.sm-platform-card[data-platform="' + id + '"]',
      )!;
      const focus = card.querySelector<HTMLDetailsElement>('.sm-platform-focus')!;
      expect(focus).not.toBeNull();
      expect(focus.open).toBe(false);
      expect(card.querySelector('.sm-platform-roaming')).not.toBeNull();
      if (id === 'bilibili' || id === 'douyin') {
        expect(card.querySelector('.sm-platform-limits')).not.toBeNull();
        expect(card.querySelector('.sm-platform-advanced')).not.toBeNull();
      }
    }
    expect(
      root
        .querySelector('[aria-label="小红书主人个人主页完整链接"]')
        ?.closest('.sm-platform-card')
        ?.getAttribute('data-platform'),
    ).toBe('xiaohongshu');
    expect(
      root
        .querySelector('[aria-label="抖音主人账号（抖音号或主页链接）"]')
        ?.closest('.sm-platform-card')
        ?.getAttribute('data-platform'),
    ).toBe('douyin');
    const roamToggle = [...root.querySelectorAll('label.sm-toggle')].find((n) =>
      n.textContent?.includes('允许空闲时闲逛'),
    )!;
    expect(roamToggle.closest('.sm-roaming')).not.toBeNull();
  } finally {
    controller.abort();
    root.remove();
  }
});

it('gives all platform record groups and outgoing replies a platform identity for consistent colors', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const outbox = ['bilibili', 'douyin', 'xiaohongshu', 'tieba'].map((platform, i) => ({
    id: platform,
    platform,
    accountId: 'bot',
    text: '各自平台的回复',
    status: 'sent',
    receiptId: '12345',
    createdAt: new Date().toISOString(),
    target: { oid: String(100 + i), type: i + 1, root: '0', parent: '0' },
  }));
  mount({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async () => ({ platforms: [], inbox: [], outbox, pending: 0, unknown: 0 }),
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    await expandWorks(root);
    for (const id of ['bilibili', 'douyin', 'xiaohongshu']) {
      const group = root.querySelector('.sm-video[data-platform="' + id + '"]');
      expect(group).not.toBeNull();
      expect(group!.querySelector('.sm-outgoing')?.getAttribute('data-platform')).toBe(id);
      expect(group!.querySelector('.sm-platform-label')).not.toBeNull();
    }
  } finally {
    controller.abort();
    root.remove();
  }
});

it('distinguishes a known owner with an unread work list from no owner or no comments', () => {
  const state = {
    enabled: true,
    autoReplyNewComments: true,
    input: '12345',
    binding: { name: '主人', ownerId: 'owner' },
    check: { at: 123, error: '官网暂未返回作品列表' },
    works: [],
  } as unknown as FocusSnapshot;
  expect(focusStatus(state)).toMatchObject({ label: '账号已识别 · 暂未读到作品', tone: 'warning' });
  expect(focusStatus(state).detail).toContain('这不代表没有新评论');
  expect(focusStatus(state, false).label).toContain('平台未启用');
  expect(focusStatus({ ...state, check: undefined }).label).toContain('等待首次检查');
});

it('updates the focus summary when only the platform switch changes', () => {
  const controller = new AbortController();
  const view = focusView(async () => {}, controller.signal);
  const state = {
    enabled: true,
    autoReplyNewComments: true,
    input: '12345',
    binding: { name: '主人', ownerId: 'owner' },
    check: { at: 123 },
    works: [],
  } as unknown as FocusSnapshot;
  view.render(state, true);
  expect(view.element.textContent).toContain('自动回应已开启');
  view.render(state, false);
  expect(view.element.textContent).toContain('平台未启用');
  controller.abort();
});

it('offers free roaming per platform without changing another platform or public posting limits', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    changes: any[] = [];
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [],
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
  };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string, args: any[]) => {
      if (method === 'settings') changes.push(args[0]);
      return state;
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const card = root.querySelector('.sm-platform-card[data-platform="xiaohongshu"]')!;
    (card.querySelector('[data-roam-preset="free"]') as HTMLButtonElement).click();
    await new Promise((r) => setTimeout(r, 0));
    expect(changes[0]['worlds.socialmedia.platforms.xiaohongshu.roaming.mode']).toBe('free');
    expect(
      Object.keys(changes[0]).every((k) =>
        k.startsWith('worlds.socialmedia.platforms.xiaohongshu.roaming.'),
      ),
    ).toBe(true);
    expect(root.querySelectorAll('.sm-roaming [data-preset]')).toHaveLength(0);
  } finally {
    controller.abort();
    root.remove();
  }
});

it('keeps only one master switch and saves attention, roaming and limits together for the selected platform', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    changes: any[] = [];
  const cfg = structuredClone(SOCIALMEDIA_DEFAULTS);
  const state = { config: cfg, platforms: [], inbox: [], outbox: [], pending: 0, unknown: 0 };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string, args: any[]) => {
      if (method === 'settings') changes.push(args[0]);
      return state;
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector('.sm-roaming')?.textContent).toContain('闲逛总开关');
    expect(root.querySelectorAll('.sm-roaming input')).toHaveLength(1);
    expect(root.querySelectorAll('.sm-roaming [data-preset]')).toHaveLength(0);
    const owner = root.querySelector<HTMLInputElement>(
      '[aria-label="抖音主人账号（抖音号或主页链接）"]',
    )!;
    owner.value = 'owner-123';
    owner.dispatchEvent(new Event('input'));
    const idle = root.querySelector<HTMLInputElement>(
      '[aria-label="抖音闲逛 · 连续空闲多久再闲逛（分钟）"]',
    )!;
    idle.value = '13';
    idle.dispatchEvent(new Event('input'));
    [...root.querySelectorAll('button')].find((b) => b.textContent === '保存抖音设置')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(changes[0]['worlds.socialmedia.platforms.douyin.focus.account']).toBe('owner-123');
    expect(changes[0]['worlds.socialmedia.platforms.douyin.roaming.idleMinutes']).toBe(13);
    expect(
      Object.keys(changes[0]).every(
        (k) =>
          k.startsWith('worlds.socialmedia.platforms.douyin.') ||
          k.startsWith('worlds.socialmedia.douyinBrowser.'),
      ),
    ).toBe(true);
  } finally {
    controller.abort();
    root.remove();
  }
});

it('distinguishes saved settings from a failed optional focus check and does not recheck unchanged owners', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    calls: string[] = [];
  const cfg = structuredClone(SOCIALMEDIA_DEFAULTS);
  cfg.platforms.douyin.focus!.enabled = true;
  cfg.platforms.douyin.focus!.account = 'known-owner';
  const state = { config: cfg, platforms: [], inbox: [], outbox: [], pending: 0, unknown: 0 };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string) => {
      calls.push(method);
      if (method === 'focusRefresh') throw Error('官网暂未返回作品');
      return state;
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const save = [...root.querySelectorAll('button')].find(
      (b) => b.textContent === '保存抖音设置',
    )!;
    save.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).not.toContain('focusRefresh');
    const owner = root.querySelector<HTMLInputElement>(
      '[aria-label="抖音主人账号（抖音号或主页链接）"]',
    )!;
    owner.value = 'new-owner';
    owner.dispatchEvent(new Event('input'));
    save.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector('.sm-feedback')?.textContent).toContain('设置已保存；关注检查未完成');
    expect(root.querySelector<HTMLElement>('.sm-alert')!.hidden).toBe(true);
  } finally {
    controller.abort();
    root.remove();
  }
});

it('turns off automatic owner replies visibly when owner attention is disabled', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    changes: any[] = [];
  const cfg = structuredClone(SOCIALMEDIA_DEFAULTS);
  cfg.platforms.douyin.focus!.enabled = true;
  cfg.platforms.douyin.focus!.autoReplyNewComments = true;
  const state = { config: cfg, platforms: [], inbox: [], outbox: [], pending: 0, unknown: 0 };
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string, args: any[]) => {
      if (method === 'settings') changes.push(args[0]);
      return state;
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const enabled = root.querySelector<HTMLInputElement>(
        '[aria-label="优先关注抖音主人作品与评论区"]',
      )!,
      auto = root.querySelector<HTMLInputElement>('[aria-label="自动回应抖音主人评论区的新评论"]')!;
    enabled.checked = false;
    enabled.dispatchEvent(new Event('input'));
    expect(auto.checked).toBe(false);
    [...root.querySelectorAll('button')].find((b) => b.textContent === '保存抖音设置')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(changes[0]['worlds.socialmedia.platforms.douyin.focus.enabled']).toBe(false);
    expect(changes[0]['worlds.socialmedia.platforms.douyin.focus.autoReplyNewComments']).toBe(
      false,
    );
  } finally {
    controller.abort();
    root.remove();
  }
});

it('shows the actual Bilibili permission states on first render', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  mountSettings({
    root,
    signal: controller.signal,
    interval: () => ({ dispose() {} }),
    setConfig: async () => '',
    invoke: async () => ({
      credentialSaved: true,
      pending: 0,
      unknown: 0,
      inbox: [],
      outbox: [],
      platforms: [{ id: 'bilibili', enabled: true, monitor: true, posting: true }],
    }),
  } as unknown as WebUiPanelContext);
  await new Promise((r) => setTimeout(r, 0));
  const switches = [
    ...root.querySelectorAll<HTMLInputElement>(
      '.sm-platform-card[data-platform=bilibili] .sm-controls input',
    ),
  ];
  expect(switches.map((input) => input.checked)).toEqual([true, true, true]);
  controller.abort();
  root.remove();
});
it('requires a local preview before adopting a changed group binding', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const c = new AbortController(),
    calls: string[] = [];
  const state = {
    credentialSaved: false,
    pending: 0,
    unknown: 0,
    platforms: [],
    inbox: [],
    outbox: [],
    groupChat: {
      enabled: true,
      allowSend: true,
      activity: 'active',
      groups: [
        {
          id: '123456',
          name: '测试群',
          connected: false,
          connection: 'retrying',
          error: '账号变化',
          messages: [],
        },
      ],
      outbox: [],
    },
  };
  mountSettings({
    root,
    signal: c.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string) => {
      calls.push(method);
      if (method === 'groupPreview')
        return {
          token: 'preview',
          previous: { name: '旧群', accountId: 'old-account' },
          proposed: { name: '新群', accountId: 'new-account' },
        };
      return state;
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    [...root.querySelectorAll('button')].find((b) => b.textContent === '重新核对并绑定')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toContain('groupPreview');
    expect(calls).not.toContain('groupRebind');
    expect(root.textContent).toContain('旧群');
    expect(root.textContent).toContain('新群');
    [...root.querySelectorAll('button')].find((b) => b.textContent === '采用本次检查结果')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toContain('groupRebind');
  } finally {
    c.abort();
    root.remove();
  }
});

it('keeps dynamic switches simple and puts cadence controls behind a closed advanced section', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const c = new AbortController();
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [],
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
  };
  mountSettings({
    root,
    signal: c.signal,
    interval: () => ({ dispose() {} }),
    invoke: async () => state,
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const section = root.querySelector('.sm-bili-social')!,
      advanced = section.querySelector<HTMLDetailsElement>('.sm-bili-social-advanced')!;
    expect(advanced).not.toBeNull();
    expect(advanced.open).toBe(false);
    expect(advanced.textContent).toContain('每天最多主动动态数');
    expect(advanced.textContent).toContain('主动机会最短间隔');
    expect(section.textContent).toContain('空闲时主动发动态');
    const direct = [...section.children]
      .filter((el) => el !== advanced)
      .map((el) => el.textContent)
      .join('');
    expect(direct).not.toContain('每天最多主动动态数');
    expect(direct).toContain('允许发布纯文字动态');
  } finally {
    c.abort();
    root.remove();
  }
});

it('uses platform cards for groups and keeps open messages intact on polling-only refresh', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController(),
    intervals: Array<() => void> = [];
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [],
    inbox: [],
    outbox: [],
    groupChat: {
      enabled: true,
      allowSend: true,
      activity: 'active',
      proactiveEnabled: true,
      groups: [
        {
          id: '123456',
          name: '测试群',
          connection: 'online',
          connected: true,
          checkedAt: Date.now(),
          lastMessageAt: 1000,
          pending: 0,
          messages: [
            { id: 'm1', sender: '甲', text: '<script>原话</script>', time: 1000, own: false },
          ],
        },
      ],
      outbox: [
        {
          id: 'r1',
          groupId: '123456',
          time: 2000,
          text: '未提交的原文',
          status: 'not_submitted',
          detail: '输入前失败',
        },
      ],
    },
  };
  mount({
    root,
    signal: controller.signal,
    invoke: async () => structuredClone(state),
    interval: (fn: () => void) => {
      intervals.push(fn);
      return { dispose() {} };
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const card = root.querySelector<HTMLDetailsElement>('.sm-group-card')!;
    expect(card.dataset.platform).toBe('douyin');
    card.open = true;
    const message = card.querySelector('.sm-event');
    expect(root.textContent).toContain('未提交');
    expect(root.querySelector('script')).toBeNull();
    state.groupChat.groups[0].checkedAt += 1000;
    for (const f of intervals) f();
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector('.sm-group-card')).toBe(card);
    expect(card.open).toBe(true);
    expect(card.querySelector('.sm-event')).toBe(message);
  } finally {
    controller.abort();
    root.remove();
  }
});

it('separates actual replies, public visibility and native mentions from login and other accounts', () => {
  const state = {
    pending: 0,
    unknown: 0,
    credentialSaved: true,
    inbox: [],
    platforms: [{ id: 'bilibili', enabled: true, account: { id: '42', name: '本号' } }],
    outbox: [
      {
        platform: 'bilibili',
        accountId: '99',
        status: 'sent',
        receiptId: '1',
        target: { root: '7' },
        visibility: { status: 'public' },
        createdAt: '2026-10-28T00:00:00Z',
      },
      {
        platform: 'bilibili',
        accountId: '42',
        status: 'unknown',
        target: { root: '7' },
        createdAt: '2026-10-28T00:00:00Z',
      },
      {
        platform: 'bilibili',
        accountId: '42',
        status: 'sent',
        receiptId: '2',
        target: { root: '0' },
        createdAt: '2026-10-28T00:00:00Z',
      },
    ],
    dynamics: {
      posts: [
        {
          accountId: '42',
          status: 'sent',
          mention: { id: '8', name: '主人' },
          dynamicId: '3',
          createdAt: '2026-10-28T00:00:00Z',
        },
      ],
    },
  } as any;
  const rows = connectionEvidence(state, 'bilibili');
  expect(rows.find((r) => r.key === 'reply')?.state).toBe('pending');
  expect(rows.find((r) => r.key === 'visibility')?.state).toBe('pending');
  expect(rows.find((r) => r.key === 'comment')?.value).toBe('平台已受理');
  expect(rows.find((r) => r.key === 'mention')?.value).toBe('已提交含@内容');
  expect(rows.find((r) => r.key === 'mention')?.detail).toContain('通知');
});
it('records a comment read check without treating an empty list as proven comment reading', () => {
  const state = {
    pending: 0,
    unknown: 0,
    credentialSaved: false,
    platforms: [{ id: 'douyin', enabled: true, account: { id: 'dy', name: '本号' } }],
    inbox: [],
    outbox: [],
  } as any;
  expect(
    connectionEvidence(state, 'douyin', {
      accountId: 'dy',
      at: '2026-10-28',
      commentCount: 0,
    }).find((r) => r.key === 'read')?.state,
  ).toBe('pending');
  expect(
    connectionEvidence(state, 'douyin', {
      accountId: 'dy',
      at: '2026-10-28',
      commentCount: 3,
    }).find((r) => r.key === 'read')?.state,
  ).toBe('confirmed');
  expect(
    connectionEvidence(state, 'douyin', {
      accountId: 'old',
      at: '2026-10-28',
      commentCount: 3,
    }).find((r) => r.key === 'read')?.state,
  ).toBe('pending');
});

it('keeps the last Douyin failure collapsed, literal and copyable after a successful status poll', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const refreshers: Array<() => void> = [];
  const copied: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (t: string) => {
        copied.push(t);
      },
    },
  });
  const state: any = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [
      { id: 'douyin', enabled: true, posting: true, account: { id: '42', name: '测试' } },
    ],
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
    douyin: {
      running: false,
      loginOpen: false,
      detail: '随后读取已成功',
      lastFailure: {
        at: '2026-11-03T00:00:00Z',
        stage: '打开网页',
        reason: 'ERR_CONNECTION_RESET <img src=x onerror=alert(1)>',
        elapsedMs: 1544,
        waitSeconds: 120,
      },
    },
  };
  mountSettings({
    root,
    signal: controller.signal,
    invoke: async () => structuredClone(state),
    interval: (fn: () => void) => {
      refreshers.push(fn);
      return { dispose() {} };
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const box = root.querySelector<HTMLDetailsElement>(
      '.sm-platform-card[data-platform=douyin] .sm-browser-failure',
    )!;
    expect(box).not.toBeNull();
    expect(box.hidden).toBe(false);
    expect(box.open).toBe(false);
    expect(box.textContent).toContain('ERR_CONNECTION_RESET <img');
    expect(box.querySelector('img')).toBeNull();
    box.open = true;
    [...box.querySelectorAll('button')].find((b) => b.textContent === '复制失败信息')!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(copied[0]).toContain('耗时：1.5秒');
    expect(copied[0]).toContain('加载等待上限：120秒');
    state.douyin.running = true;
    state.douyin.detail = '已读取官网提供的评论';
    refreshers.forEach((fn) => fn());
    await new Promise((r) => setTimeout(r, 0));
    expect(box.textContent).toContain('ERR_CONNECTION_RESET');
    expect(box.open).toBe(true);
  } finally {
    controller.abort();
    root.remove();
    if (previous) Object.defineProperty(navigator, 'clipboard', previous);
    else delete (navigator as any).clipboard;
  }
});
it('does not show an empty browser-failure panel before any failure', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const c = new AbortController();
  mountSettings({
    root,
    signal: c.signal,
    invoke: async () => ({
      config: structuredClone(SOCIALMEDIA_DEFAULTS),
      platforms: [],
      inbox: [],
      outbox: [],
      pending: 0,
      unknown: 0,
    }),
    interval: () => ({ dispose() {} }),
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    expect(root.querySelector<HTMLElement>('.sm-browser-failure')?.hidden).toBe(true);
  } finally {
    c.abort();
    root.remove();
  }
});

it('puts a direct verification action beside a logged-in Douyin account and checks the background explicitly', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const c = new AbortController(),
    calls: string[] = [];
  const state = {
    config: structuredClone(SOCIALMEDIA_DEFAULTS),
    platforms: [
      { id: 'douyin', enabled: true, posting: true, account: { id: '42', name: '测试' } },
    ],
    inbox: [],
    outbox: [],
    pending: 0,
    unknown: 0,
    douyin: {
      running: false,
      loginOpen: false,
      detail: '等待处理',
      verification: {
        paused: true,
        at: '2026-11-04T00:00:00Z',
        pageTitle: '安全验证',
        browserMode: 'windowless',
      },
    },
  };
  mountSettings({
    root,
    signal: c.signal,
    interval: () => ({ dispose() {} }),
    invoke: async (method: string) => {
      calls.push(method);
      if (method === 'douyinLogin') state.douyin.loginOpen = true;
      return method === 'status'
        ? structuredClone(state)
        : { detail: '后台尚未恢复', backgroundReady: false };
    },
  } as unknown as WebUiPanelContext);
  try {
    await new Promise((r) => setTimeout(r, 0));
    const panel = root.querySelector<HTMLElement>('.sm-platform-card[data-platform=douyin]')!;
    const notice = panel.querySelector<HTMLElement>('.sm-verification')!;
    expect(notice.hidden).toBe(false);
    expect(notice.textContent).toContain('已登录');
    const open = [...panel.querySelectorAll('button')].find(
      (b) => b.textContent === '处理人工验证',
    )!;
    expect(root.querySelector('[role=tab][data-platform=douyin] small')?.textContent).toBe('需人工验证');
    const finish = [...panel.querySelectorAll('button')].find(b => b.textContent === '完成登录并检查后台')!;
    open.click();
    expect(open.getAttribute('aria-busy')).toBe('true');
    expect(panel.querySelector('.sm-login-desk .sm-summary')?.textContent).toContain('专用 Edge');
    expect(finish.disabled).toBe(true);
    finish.click();
    open.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls.filter(method => method === 'douyinLogin')).toHaveLength(1);
    expect(calls).not.toContain('douyinFinishLogin');
    expect(open.textContent).toBe('切回专用 Edge');
    expect(open.hasAttribute('aria-busy')).toBe(false);
    expect(finish.disabled).toBe(false);
    finish.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toContain('douyinFinishLogin');
    expect(panel.textContent).toContain('后台尚未恢复');
  } finally {
    c.abort();
    root.remove();
  }
});

it('separates uncertain delivery from uncertain visibility, filters platforms and loads notes only on expansion', async () => {
  const root = document.createElement('div');
  document.body.append(root);
  const controller = new AbortController();
  const outbox = ['unknown', 'sent', 'rejected', 'sent', 'sent'].map((status, i) => ({
    id: String(i),
    status,
    platform: i === 0 ? 'douyin' : 'bilibili',
    createdAt: new Date().toISOString(),
    text: '内容' + i,
    target: { type: 1, oid: String(i + 1), root: '0', parent: '0' },
    deferredPreparation: true,
    visibility:
      i > 2
        ? {
            status: i === 3 ? 'public' : 'self-only',
            checkedAt: new Date().toISOString(),
            detail: '说明',
          }
        : undefined,
  }));
  const invoke = vi.fn(async (method: string) =>
    method === 'preparation'
      ? { purpose: '按需加载成功', advice: [] }
      : {
          platforms: [{ id: 'douyin', enabled: true }],
          douyin: { verification: { paused: true } },
          inbox: [],
          outbox,
          pending: 0,
          unknown: 1,
        },
  );
  try {
    mount({
      root,
      signal: controller.signal,
      invoke,
      interval: () => ({ dispose() {} }),
    } as unknown as WebUiPanelContext);
    await new Promise((r) => setTimeout(r, 0));
    expect(root.textContent).toContain('处理人工验证');
    const daily = root.querySelector('.sm-rate-window')!;
    expect(daily.textContent).toContain('近 24 小时 · 全部平台');
    expect(daily.textContent).toContain('受理率 60%');
    expect(daily.textContent).toContain('公开率 50%');
    expect(daily.textContent).toContain('已核验 2 · 访客可见 1 · 仅自己可见 1');
    expect(daily.textContent).toContain('公开待核验 1');
    for (const kind of ['unknown', 'verify', 'failed', 'private', 'public']) {
      const b = root.querySelector<HTMLButtonElement>('.sm-counters [data-kind=' + kind + ']')!;
      expect(b.querySelector('strong')!.textContent).toBe('1');
      b.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(root.querySelectorAll('.sm-video')).toHaveLength(1);
    }
    await expandWorks(root);
    expect(invoke.mock.calls.some((c) => c[0] === 'preparation')).toBe(false);
    root.querySelector<HTMLDetailsElement>('.sm-receipt')!.open = true;
    await vi.waitFor(() => expect(root.textContent).toContain('按需加载成功'));
    const range = root.querySelector<HTMLSelectElement>('[aria-label="统计与记录时间范围"]')!;
    range.value = '7';
    range.dispatchEvent(new Event('change'));
    expect(root.querySelectorAll('.sm-video')).toHaveLength(1);
    await vi.waitFor(() => expect(root.textContent).toContain('按需加载成功'));
    expect(invoke.mock.calls.filter(([method]) => method === 'preparation')).toHaveLength(1);
    root.querySelector<HTMLButtonElement>('.sm-routes button')!.click();
    expect(root.querySelectorAll('.sm-video')).toHaveLength(0);
    expect(daily.textContent).toContain('近 24 小时 · 抖音');
    expect(daily.textContent).toContain('受理率 0%');
    expect(daily.querySelectorAll('strong:not([hidden])')).toHaveLength(1);
  } finally {
    controller.abort();
    root.remove();
  }
});

it('evicts failed preparation reads and refreshes the same id when the record changes', async () => {
  const root = document.body.appendChild(document.createElement('div'));
  const controller = new AbortController();
  const record = {
    id: 'receipt', platform: 'bilibili', status: 'sent', receiptId: '112',
    text: '我的回复', createdAt: new Date().toISOString(), deferredPreparation: true,
    target: {type: 1, oid: '11', root: '0', parent: '0'},
  };
  let reads = 0, revision = '1', poll = () => {};
  const invoke = async (method: string) => {
    if (method === 'status') return {
      recordsRevision: revision, platforms: [], inbox: [], outbox: [{...record}], pending: 0, unknown: 0,
    };
    if (method !== 'preparation') throw new Error('Unexpected ' + method);
    if (++reads === 1) throw new Error('temporary failure');
    return {purpose: '整理说明 ' + revision, advice: []};
  };
  try {
    mount({root, signal: controller.signal, invoke, interval: (fn: () => void, ms: number) => {
      if (ms === 10000) poll = fn;
      return {dispose() {}};
    }} as unknown as WebUiPanelContext);
    await vi.waitFor(() => expect(root.querySelector('.sm-video')).not.toBeNull());
    await expandWorks(root);
    const receipt = root.querySelector<HTMLDetailsElement>('.sm-receipt')!;
    receipt.open = true;
    await vi.waitFor(() => expect(receipt.textContent).toContain('读取失败'));
    receipt.open = false;
    receipt.open = true;
    await vi.waitFor(() => expect(receipt.textContent).toContain('整理说明 1'));
    revision = '2';
    poll();
    await vi.waitFor(() => expect(root.textContent).toContain('整理说明 2'));
    expect(reads).toBe(3);
  } finally { controller.abort(); root.remove(); }
});

it('saves public voice preferences independently and keeps edits across status refreshes', async () => {
  const controller = new AbortController();
  const changes: Record<string, unknown>[] = [];
  let fail = false;
  const editor = voiceSettings({
    signal: controller.signal,
    invoke: async (method: string, [patch]: [Record<string, unknown>]) => {
      expect(method).toBe('settings');
      if (fail) throw Error('保存失败');
      changes.push(patch);
    },
  } as unknown as WebUiPanelContext);
  const root = editor.box;
  document.body.append(root);
  const tick = () => new Promise(r => setTimeout(r, 0));
  const click = async (text: string) => {
    [...root.querySelectorAll('button')].find(b => b.textContent === text)!.click();
    await tick();
  };
  try {
    editor.render({});
    const [enabled, builtin] = root.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
    expect(enabled.checked).toBe(false);
    enabled.click();
    await tick();
    expect(changes.at(-1)).toEqual({ 'worlds.socialmedia.deFishEnabled': true });
    builtin.click();
    await tick();
    expect(changes.at(-1)).toEqual({ 'worlds.socialmedia.deFishDisabled': [VOICE_RULES[0].id] });
    const [phrase, advice] = root.querySelectorAll<HTMLInputElement>('input[type=text]');
    const template = root.querySelector<HTMLTextAreaElement>('[aria-label="给 Agent 的校准请求"]')!;
    expect(template.readOnly).toBe(true);
    expect(template.value).toContain('正常例外');
    expect(template.value).toContain('发言意愿');
    const saved = changes.length;
    advice.value = '永远不要用括号';
    advice.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.textContent).toContain('连合适的表达也避开');
    expect(changes).toHaveLength(saved);
    phrase.value = '我接住了';
    advice.value = '直接回应感受';
    advice.dispatchEvent(new Event('input', { bubbles: true }));
    expect(root.textContent).not.toContain('连合适的表达也避开');
    editor.render({ deFishEnabled: true, deFishDisabled: [VOICE_RULES[0].id] });
    expect(phrase.value).toBe('我接住了');
    await click('添加规则');
    expect(changes.at(-1)).toEqual({ 'worlds.socialmedia.deFishCustom': [{ phrase: '我接住了', advice: '直接回应感受' }] });
    const sample = root.querySelector<HTMLInputElement>('input[placeholder*="无限能源"]')!;
    const before = changes.length;
    sample.value = '我接住了';
    sample.dispatchEvent(new Event('input', {bubbles:true}));
    expect(root.textContent).toContain('仅本句参考，合适可保留。直接回应感受');
    expect(changes).toHaveLength(before);
    await click('编辑');
    advice.value = '接球除外';
    await click('保存修改');
    expect(root.textContent).toContain('接球除外');
    phrase.value = '我认';
    advice.value = '不用先表态';
    await click('添加规则');
    await click('上移');
    expect(changes.at(-1)?.['worlds.socialmedia.deFishCustom']).toEqual([
      { phrase: '我认', advice: '不用先表态' }, { phrase: '我接住了', advice: '接球除外' },
    ]);
    await click('删除');
    await click('确认删除');
    expect(changes.at(-1)?.['worlds.socialmedia.deFishCustom']).toEqual([{ phrase: '我接住了', advice: '接球除外' }]);
    fail = true;
    enabled.click();
    await tick();
    expect(enabled.checked).toBe(true);
    expect(root.textContent).toContain('保存失败');
  } finally { controller.abort(); root.remove(); }
});
