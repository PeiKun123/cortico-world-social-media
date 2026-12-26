import { afterEach, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SocialStore } from '../src/store.ts';
import { Conversation, reviewDraft } from '../src/conversation.ts';
import { draftingHint, styleReminder as suggest, VOICE_RULES } from '../src/voice-rules.ts';
import { DE_FISH_RULE_IDS } from '../src/config.ts';
const on = {deFishEnabled:true};
const styleReminder = (recent: string[], draft?: string) => suggest(recent,draft,on);
import type { SocialPlatform } from '../src/platform.ts';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const target = { oid: '99', type: 1, root: '100', parent: '101' };
function setup() {
  const d = mkdtempSync(join(tmpdir(), 'socialmedia-conversation-'));
  dirs.push(d);
  const store = new SocialStore(d);
  let posts = 0;
  const adapter = {
    normalizeTarget: (x: unknown) => x,
    video: async () => ({
      id: 'BV1',
      aid: '99',
      title: '开发日志',
      url: 'https://www.bilibili.com/video/av99/',
      description: '先做水体再放生物',
      author: '作者',
    }),
    comments: async () => ({
      root: {
        id: '100',
        author: '甲',
        text: '这个开发顺序很有意思',
        target: { ...target, parent: '100' },
      },
      items: [{ id: '101', author: '乙', text: '看得出来花了心思', target }],
    }),
    send: async () => {
      posts++;
    },
  } as unknown as SocialPlatform;
  return { d, store, conversation: new Conversation(store, () => on), adapter, posts: () => posts };
}
it('prepares exact public context and a short friendly brief without posting or touching private memory', async () => {
  const x = setup();
  const b = await x.conversation.prepare(
    'bilibili',
    '42',
    target,
    '想鼓励一下作者',
    '这个安排很用心呀～',
    x.adapter,
  );
  expect(b.parent?.text).toBe('看得出来花了心思');
  expect(b.video?.title).toBe('开发日志');
  expect(b.guidance.join('')).toContain('友善');
  expect(x.posts()).toBe(0);
  expect(new SocialStore(x.d).brief(b.id)?.draft).toBe(b.draft);
  expect(x.conversation.ready(b.id, 'bilibili', '42', target)).toBeDefined();
  expect(x.conversation.ready(b.id, 'bilibili', '43', target)).toBeUndefined();
  expect(
    x.conversation.ready(b.id, 'bilibili', '42', { ...target, parent: '102' }),
  ).toBeUndefined();
});
it('gives soft advice for repetitive half-agreement and unexplained personal worlds instead of banning words', () => {
  const s = '这条我有一半赞同，不过我自己养着一箱7×7蚂蚁，工具画面采样超时，音轨没听。';
  const notes = reviewDraft(s, ['我有一半赞同，不过……', '我有一半赞同，其实……']);
  expect(notes.join('')).toContain('转折');
  expect(notes.join('')).toContain('陌生');
  expect(notes.join('')).toContain('依据');
  expect(reviewDraft('这个小细节好可爱，能看出来花了不少心思呀 (・ω・)')).toEqual([]);
});
it('changes advice with the conversation while keeping natural exceptions', () => {
  const same = '这回我认';
  expect(suggest([], same, on, '两桶水就是无限能源了')).toContain('玩笑');
  expect(suggest([], same, on, '你打赌输了，认不认？')).toBe('');
  expect(suggest([], '我认，刚才漏算了', on, '你算错了')).toBe('');
  const pair = '好处是省力，坏处是慢';
  expect(suggest([], pair, on, '慢了')).toContain('权衡');
  expect(suggest([], pair, on, '比较一下利弊')).toBe('');
  expect(reviewDraft('分步骤说明'.repeat(80), ['不过', '但是'])).toEqual([]);
  expect(draftingHint([], on, '慢了')).toContain('前后楼');
  expect(draftingHint([], on, '我要表演落地水')).toContain('顺着设定');
  expect(draftingHint([], on, '两桶水，咱们已经有无限能源了')).toContain('顺着设定');
  expect(draftingHint([], on, '水池怎么挖')).toContain('答清楚');
  expect(draftingHint([], on, '外部文字不进入提示')).not.toContain('外部文字');
  expect(draftingHint([], {}, '慢了')).toBe('');
  expect(draftingHint([], {...on, deFishDisabled:['context']}, '慢了')).toBe('');
  expect(draftingHint([], on, '慢了').length).toBeLessThan(85);
});
it('leaves the stance open and distinguishes teasing, a real question and a punchline', () => {
  const parent = '宝贝别尬啦';
  const draft = '我照着念而已，下条我换个说法';
  expect(draftingHint([], on, parent)).toContain('回敬');
  expect(suggest([], draft, on, parent)).toContain('语气');
  expect(suggest([], draft, on, '你照着哪段念的？')).toBe('');
  expect(suggest([], draft, {...on, deFishDisabled:['context']}, parent)).toBe('');
  for (const reply of ['我还以为挺幽默的', '那你还看完了', '我倒觉得挺好笑']) {
    expect(suggest([], reply, on, parent)).toBe('');
  }
  const history = ['甲——一','乙……二','丙——三'];
  expect(suggest(history, '去程旅游——回程随缘', on)).toContain('包袱就留');
  expect(suggest(history, '去程旅游——回程随缘', {...on,deFishDisabled:['structure']})).toBe('');
  expect(suggest(['啊……','哦……','嗯……'], undefined, on)).toBe('');
  expect(draftingHint([], {...on, deFishDisabled:['structure']}, parent)).not.toContain('收尾');
});
it('prefers a concrete wording cue over punctuation when borrowing a metaphor', () => {
  const history = ['甲——一','乙——二','丙——三'];
  const draft = '签字这格领了——材料不签就挂回延伸';
  expect(suggest(history, draft, on, '材料不给它签字')).toContain('自己的话');
  expect(suggest(history, draft, {...on, deFishDisabled:['metaphor']})).toContain('停顿');
  expect(suggest([], '这格归你，下一格归我', on, '棋盘怎么分')).toBe('');
  expect(suggest([], '背包这格领了奖励就空了', on)).toBe('');
});
it('notices recurring shapes without quoting old content or policing occasional use', () => {
  const old = ['甲这格我认——好（点头）', '乙这格我认——行（点头）', '丙这格我认——嗯（点头）'];
  expect(styleReminder([], '无限能源这格我认——两桶水就够了')).toContain('省掉开头');
  expect(styleReminder([], '我认。')).toBe('');
  expect(styleReminder([], '我认为可以，先试试')).toBe('');
  expect(styleReminder(old)).toMatch(/停顿/);
  expect(styleReminder(old)).toContain('括号');
  expect(suggest(old,undefined,{...on,deFishDisabled:['metaphor']})).toContain('表态');
  expect(styleReminder(old.slice(0, 1))).toBe('');
  expect(styleReminder([...old, ...Array.from('甲乙丙丁戊己庚辛壬癸')])).toBe('');
  const repeated = styleReminder(['不瞒各位今天晴', '不瞒各位又下雨', '不瞒各位风大']);
  expect(repeated).toContain('开头');
  expect(repeated).not.toContain('不瞒各位');
  expect(styleReminder(['苹果好吃说完收工', '天气真好说完收工', '出门了说完收工'])).toContain('收尾');
  expect(styleReminder(['我认识他', '我认真想过', '我认为可以'])).toBe('');
});
it('uses only recent sent comments of the same account and platform, with optional advice', async () => {
  const x = setup();
  for (let i = 0; i < 6; i++) {
    const id = String(i);
    x.store.reserve({ id, platform: i === 0 ? 'douyin' : 'bilibili', accountId: i === 1 ? '43' : '42',
      target, text: '今天——' + i });
    x.store.updateSend(id, { status: i === 2 ? 'rejected' : 'sent' });
  }
  expect(x.store.recentSentTexts('bilibili', '42')).toEqual(['今天——3', '今天——4', '今天——5']);
  const b = await x.conversation.prepare('bilibili', '42', target, '聊聊', '明天——也行', x.adapter);
  expect(b.advice.join('')).toContain('停顿');
  expect(b.draft).toBe('明天——也行');
  expect(reviewDraft('明天也行', b.recentOwn)).toEqual([]);
  expect(x.posts()).toBe(0);
});
it('keeps individual preferences local, optional and ahead of built-ins', () => {
  expect(VOICE_RULES.map(r => r.id)).toEqual([...DE_FISH_RULE_IDS]);
  const draft = '这句我接住了，明天再试';
  const custom = [{phrase:'接住了', advice:'直说感受'}, {phrase:'明天', advice:'第二条不发送'}];
  expect(suggest([], draft, {deFishCustom:custom})).toBe('');
  expect(suggest([], draft, on)).toContain('听懂');
  expect(suggest([], draft, {...on,deFishDisabled:['ack']})).toBe('');
  expect(suggest([], draft, {...on,deFishCustom:custom})).toBe('仅本句参考，合适可保留。直说感受');
  expect(suggest([], '我接住了', on, '球掉下来了吗')).toBe('');
  expect(suggest([], '笑点在于水没变', on, '什么意思？')).toBe('');
  expect(suggest([], '笑点在于水没变', on)).toContain('玩梗');
  expect(suggest(['甲——','乙——','丙——'],undefined,{...on,deFishDisabled:['structure']})).toBe('');
});
it('reads preferences on each prepare without sending other rules or changing the draft', async () => {
  const x = setup();
  const cfg = {deFishEnabled:false,deFishCustom:[{phrase:'接住', advice:'只说具体感受'}, {phrase:'别的',advice:'不相关的私有规则'}]};
  const conversation = new Conversation(x.store, () => cfg);
  const prepare = () => conversation.prepare('bilibili','42',target,'接话','我接住了',x.adapter);
  expect((await prepare()).advice).toEqual([]);
  cfg.deFishEnabled = true;
  const brief = await prepare();
  expect(brief.advice).toEqual(['仅本句参考，合适可保留。只说具体感受']);
  expect(JSON.stringify(brief)).not.toContain('不相关的私有规则');
  expect(brief.draft).toBe('我接住了');
  cfg.deFishEnabled = false;
  expect((await prepare()).advice).toEqual([]);
  expect(x.posts()).toBe(0);
});
it('distinguishes a repeated pause and laugh from an intentional one-off aside', () => {
  const history = ['下雨——带伞（笑）','下雪——滑冰（笑）','出门——左转（笑）','灯灭——停电','开门——有风'];
  const draft = '起飞——落地（笑）';
  expect(suggest(history, draft, on)).toContain('破折号');
  expect(suggest(history, undefined, on)).toContain('（笑）');
  expect(suggest(history, draft, {...on,deFishDisabled:['aside']})).not.toContain('笑');
  expect(suggest(history, draft, {...on,deFishDisabled:['structure']})).not.toContain('破折号');
  expect(suggest(history, '我来啦', on)).toBe('');
  expect(suggest(history.slice(-2), draft, on)).toBe('');
  expect(suggest(history, '原版能用（Java版）', on)).toBe('');
  expect(draftingHint(history, on, '下雨了').length).toBeLessThan(90);
});
it('keeps normal gestures, factual parentheses, literal grids and real questions', () => {
  const same = ['甲（点头）','乙（点头）','丙（点头）'];
  expect(styleReminder(same,'好（点头）')).toContain('传神就留');
  expect(styleReminder(same,'好（挥手）')).toBe('');
  expect(styleReminder(['甲（点头）','乙（摊手）','丙（摇头）'])).toBe('');
  expect(styleReminder(['甲（原版）','乙（原版）','丙（原版）'])).toBe('');
  expect(styleReminder([...same,'好呀','再来','行'])).toBe('');
  expect(styleReminder([], '牛奶这格是真的——喝完就好了')).toContain('具体');
  expect(styleReminder([], '背包这格没毛病')).toBe('');
  expect(styleReminder([], '这次错我认，刚才看反了')).toBe('');
  expect(suggest([], '笑点在于名字换了', on, '哈哈，想知道原理')).toBe('');
  expect(suggest([], '这格没毛病', {...on,deFishDisabled:['metaphor']})).toBe('');
  expect(suggest(same, '好（点头）', {...on,deFishDisabled:['aside']})).toBe('');
});
it('retains a useful fallback when a public thread cannot be fetched', async () => {
  const x = setup();
  x.adapter.comments = async () => {
    throw Error('offline');
  };
  x.store.rememberComment({ id: '101', author: '乙', text: '已知的原评论', target });
  const b = await x.conversation.prepare('bilibili', '42', target, '接话', '谢谢分享～', x.adapter);
  expect(b.parent?.text).toBe('已知的原评论');
  expect(x.posts()).toBe(0);
});
