import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import type { WorldContext } from 'cortico/world.ts';
import { SOCIALMEDIA_DEFAULTS } from '../src/config.ts';
import { ExpressionLog } from '../src/expression.ts';
import { SocialStore } from '../src/store.ts';
import { SocialMediaWorld } from '../src/world.ts';
import { Roaming } from '../src/roaming.ts';

const directories: string[] = [];
afterEach(() => {
  for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'socialmedia-expression-'));
  directories.push(dir);
  const cfg = structuredClone(SOCIALMEDIA_DEFAULTS);
  cfg.enabled = true;
  const ctx = {
    cfg, dataDir: dir, timezone: 'UTC', secret: () => '',
    persist: (patch: Partial<typeof cfg>) => {
      if (patch.experiments) Object.assign(cfg.experiments!, patch.experiments);
    },
  } as unknown as WorldContext<typeof cfg>;
  const world = new SocialMediaWorld(ctx, async () => { throw Error('Unexpected social request'); });
  const events: Array<{ text: string }> = [];
  const range = vi.fn<() => Array<{ type: string; meta?: { ownerComment: boolean } }>>(() => []);
  Object.assign(world, { host: { store: { range }, pushEvent: async (event: { text: string }) => { events.push(event); } } });
  const invoke = world.webUi().invoke!;
  const tool = async (args: Record<string, unknown>, instance = world) => {
    const result = await instance.tools().find(entry => entry.name === 'socialmedia_expression')!.handler(args, {} as never);
    return typeof result === 'string' ? { text: result } : result;
  };
  return { cfg, ctx, invoke, tool, events, range, world };
}
it('requires explicit platform opt-in even when legacy public-post settings were enabled', async () => {
  const { cfg, invoke, tool, world } = setup();
  Object.assign(cfg.experiments!, { tieba: true, xiaohongshu: true });
  const expression = world.tools().find(entry => entry.name === 'socialmedia_expression')!;
  expect(JSON.stringify(expression.parameters)).toMatch(/publicSearch/);
  for (const platform of ['tieba', 'xiaohongshu']) {
    await expect(tool({ action: 'publicSearch', platform, query: '试读' })).resolves.toMatchObject({ failed: true });
    await expect(invoke('settings', 'expressionPublicLogin', [platform])).rejects.toThrow('公开阅读已关闭');
    await expect(invoke('settings', 'expressionReadPost', [platform])).rejects.toThrow('公开阅读已关闭');
  }
});
it('keeps exact public samples while retiring all teacher actions even with stale settings', async () => {
  const {cfg, ctx, invoke, tool, world, events} = setup();
  const store = new SocialStore(join(ctx.dataDir, 'socialmedia'));
  store.rememberVideo({ aid: '9', id: '9', title: '样片话题', url: 'https://www.bilibili.com/video/av9' });
  const target = { oid: '9', type: 1, root: '7', parent: '7' };
  store.rememberComment({ id: '7', author: '公开作者', target, text: '这里停了一秒才转身，很有意思。' });
  const sampleArgs = { action: 'save', platform: 'bilibili', target, quote: '停了一秒才转身', note: '私人备忘不出站' };
  expect(await tool(sampleArgs)).toMatchObject({ failed: true });
  cfg.experiments!.corpus = true;
  expect(await tool({ ...sampleArgs, quote: '模型编造的句子' })).toMatchObject({ failed: true });
  const sample = JSON.parse((await tool(sampleArgs)).text).item;
  expect(sample.quote).toBe('停了一秒才转身');
  Object.assign(cfg.experiments!, {practice:true, training:true});
  for (const action of ['chat','continue','reflect','assess','practice','handbook'])
    expect(await tool({action})).toMatchObject({failed:true});
  expect(world.chatExpressionCue('你好')).toBeNull();
  expect(events).toEqual([]);
});
it('uses existing roaming counts while diversifying replies and recognizing a cross-platform duplicate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'socialmedia-diversity-'));
  directories.push(dir);
  const cfg = structuredClone(SOCIALMEDIA_DEFAULTS);
  cfg.roaming.enabled = true;
  cfg.roaming.maxCommentsPerVideo = 3;
  delete cfg.platforms.bilibili.roaming;
  delete cfg.platforms.douyin.roaming;
  cfg.platforms.douyin.enabled = true;
  const store = new SocialStore(dir);
  const roaming = new Roaming(cfg, store, 'UTC');
  const a = roaming.offer('bilibili')!;
  const title = '这是一个足够具体而且可以识别的我的世界作品标题';
  roaming.recordVideo(a.id, { id: '1', aid: '1', url: 'https://www.bilibili.com/video/av1', title }, '主动搜索');
  const rows = [
    { id: 'best', text: '平台原来的首条' },
    { id: 'older', text: '这一条只是比较早的普通回复。', createdAt: 1 },
    { id: 'context', text: '这条评论的前后还有值得了解的细节。', replies: [{ id: 'nested' }] },
    { id: 'newer', text: '这一条来自刚刚进入评论区的新读者。', createdAt: 10 },
  ];
  const result = roaming.comments(a.id, '1', { items: rows }, true);
  expect(result.items.map(item => item.id)).toEqual(['best', 'newer', 'context']);
  expect(result.readingRemaining).toBe(0);
  roaming.finish(a.id, '完成');
  const b = roaming.offer('douyin')!;
  expect(roaming.duplicate(b.id, title + ' #游戏')).toBe(true);
  expect(roaming.duplicate(b.id, '另一个不同的话题')).toBe(false);
  roaming.search(b.id, '相邻主题');
  expect(() => roaming.search(b.id, '相邻主题')).toThrow('机会已用完');
});

it('archives reviewed conversations, preserves searchable lessons after reopening and frees a full log', () => {
  const dir = mkdtempSync(join(tmpdir(), 'socialmedia-expression-'));
  directories.push(dir);
  const file = join(dir, 'expression.json');
  const log = new ExpressionLog(file);
  const row = log.begin('lesson');
  log.update({ ...row, status: 'review', reflection: { lesson: '具体', choice: '保留', newAnswer: '台灯', newQuestion: '新题' } });
  for (let i = 1; i < 300; i++) log.begin('pending');
  expect(() => log.begin('full')).toThrow('300');
  expect(log.archiveReviewed()).toBe(0);
  log.assess(row.id, 'keep', '可用');
  expect(log.archiveReviewed()).toBe(1);
  expect(log.archiveReviewed()).toBe(0);
  const reopened = new ExpressionLog(file);
  expect(reopened.practicePage(1, true).practices[0].original).toBe('lesson');
  expect(reopened.handbook('台灯')[0].id).toBe(row.id);
  reopened.setAccountNotice('Gemini 要求人工验证');
  expect(new ExpressionLog(file).accountNotice).toBe('Gemini 要求人工验证');
  reopened.setAccountNotice(undefined);
  expect(new ExpressionLog(file).accountNotice).toBeUndefined();
  reopened.begin('new');
  expect(reopened.practicePage(1).activeTotal).toBe(300);
});

it('pages all saved practices newest first and clamps stale page numbers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'socialmedia-expression-'));
  directories.push(dir);
  const log = new ExpressionLog(join(dir, 'expression.json'));
  for (let i = 1; i <= 34; i++) log.begin('topic ' + i);
  expect(log.practicePage(1)).toMatchObject({
    practiceTotal: 34, practicePage: 1, practicePages: 12,
    practices: ['topic 34', 'topic 33', 'topic 32'].map(original => expect.objectContaining({ original })),
  });
  expect(log.practicePage(99)).toMatchObject({
    practiceTotal: 34, practicePage: 12, practices: [expect.objectContaining({ original: 'topic 1' })],
  });
  expect(log.practicePage(-1).practicePage).toBe(1);
});

it('honors corpus weight and stops returning retained samples from a disabled platform', () => {
  const dir = mkdtempSync(join(tmpdir(), 'socialmedia-corpus-weight-'));
  directories.push(dir);
  const log = new ExpressionLog(join(dir, 'expression.json'));
  log.saveSample({ quote: '要点', topic: '讨论', platform: 'tieba', url: 'https://tieba.baidu.com/p/1', note: '先讲理由' });
  log.saveSample({ quote: '具体', topic: '讨论', platform: 'bilibili', url: 'https://www.bilibili.com/video/av2', note: '从细节开始' });
  expect(log.references(id => id === 'tieba' ? 3 : 1).map(row => row.platform)).toEqual(['tieba', 'bilibili']);
  expect(log.references(id => id === 'tieba' ? 0 : 1).map(row => row.platform)).toEqual(['bilibili']);
  expect(log.samples()).toHaveLength(2);
});

it('with a parent, borrows at most one relevant note with its source and never injects a fixed script', () => {
  const dir = mkdtempSync(join(tmpdir(), 'socialmedia-context-'));
  directories.push(dir);
  const log = new ExpressionLog(join(dir, 'expression.json'));
  const sample = { topic: '小作品', quote: '旧引文', url: 'https://tieba.baidu.com/p/1', platform: 'tieba' as const };
  const note = '对方道谢时，可以告诉他究竟是哪一步帮上了忙。';
  log.saveSample({ ...sample, note });
  log.saveSample({ ...sample, platform: 'bilibili', url: 'https://www.bilibili.com/video/av2', note: '别人道谢时，熟人之间也可以开玩笑。' });
  for (const [i, bad] of ['道谢时先领情，再回夸，最后收口', '收到感谢必须回复', '道谢格＝领情＋实物', '讲解原理时可从他们卡住的步骤讲起'].entries())
    log.saveSample({ ...sample, quote: String(i), note: bad });
  const weight = (id: string) => id === 'tieba' ? 2 : 1;
  expect(log.references(weight, 'bilibili', '多亏你了，谢谢！')).toEqual([
    { platform: sample.platform, topic: sample.topic, url: sample.url, lesson: note },
  ]);
  expect(log.references(id => Number(id === 'bilibili'), 'tieba', '谢谢啦')[0]?.platform).toBe('bilibili');
  expect(log.references(weight, 'tieba', '能解释一下原理吗')[0]?.lesson).toContain('卡住');
  for (const parent of ['', '慢了', '谢谢，能解释一下原理吗', '他说“谢谢”'])
    expect(log.references(weight, 'tieba', parent)).toEqual([]);
  expect(log.references(weight, 'tieba')).toHaveLength(3);
  expect(log.samples()).toHaveLength(6);
});

it('keeps previous exercises readable without applying them to private chats', async () => {
  const {ctx, invoke, world} = setup();
  const log = new ExpressionLog(join(ctx.dataDir,'socialmedia','expression.json'));
  log.begin('保留旧记录');
  expect(await invoke('settings','expressionList',[])).toMatchObject({practices:[{original:'保留旧记录'}]});
  await expect(invoke('settings','expressionBind',[])).rejects.toThrow();
  expect(world.chatExpressionCue('谢谢')).toBeNull();
});
