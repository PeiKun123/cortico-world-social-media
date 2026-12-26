import type { SocialMediaConfigSection, DE_FISH_RULE_IDS } from './config.ts';

type Id = (typeof DE_FISH_RULE_IDS)[number];
type Options = Pick<SocialMediaConfigSection, 'deFishEnabled' | 'deFishDisabled' | 'deFishCustom'>;

// Examples explain the rules to the operator. Never feed them back as model templates.
export const VOICE_RULES: {
  id: Id;
  title: string;
  description: string;
  example: string;
  exception: string;
}[] = [
  {
    id: 'verdict',
    title: '什么时候说“我认”',
    description: '这句话通常有件事要认，比如输了、说错了，或终于被说服。别人随口开个玩笑，突然说“我认”就像两人之前在争论。',
    example: '朋友说“两桶水就有无限能源了”，可以接“那咱俩谁去装水轮机？”',
    exception: '朋友翻出赌约问“这下服了吧”，回“行，这把我认”就很顺。',
  },
  {
    id: 'ack',
    title: '回应对方说的事',
    description: '用具体回应代替宣布自己听懂了、接住了。',
    example: '“这句话我接住了”之后，真正想回应的是哪一点？',
    exception: '接球、接人等具体动作照常说。',
  },
  {
    id: 'structure',
    title: '看后半句接得上吗',
    description: '连续几条都在中途停顿再补一段时，看看后半段有没有新意思。聊得投机就展开，话说完了可以停，不用把其他楼和简介都讲一遍。',
    example: '别人说“我也想坐热气球”，回“带我一个，回来的车我叫”就接上了。再列一遍优缺点容易岔开。',
    exception: '真在比较方案时，两面都讲很有用。停顿、反转和长句都可以留。',
  },
  {
    id: 'aside',
    title: '保留有语气的动作',
    description: '同一个动作或语气标记反复出现才提醒，比如句句带“（笑）”。看这次的语气，适合就留。',
    example: '连续几条都以“（点头）”收尾。',
    exception: '不同动作分别计数，括号里的事实说明不算动作。',
  },
  {
    id: 'repeat',
    title: '让每条回复贴合当下',
    description: '在同账号最近十条已发送评论中找重复开头、首句结尾和收尾。',
    example: '每次都用“不瞒各位”开头，换个角度直接说。',
    exception: '话题名、人名或有意接龙可以重复。',
  },
  {
    id: 'explain',
    title: '给玩笑留点余地',
    description: '留意先复述再解释笑点的写法。',
    example: '有人把水叫 H₂O，可以接“换个名字突然就贵了”。',
    exception: '玩笑里也可能有真问题，想问原因就讲清楚，篇幅随内容。',
  },
  {
    id: 'metaphor',
    title: '把抽象的“格”说具体',
    description: '如果顺着对方的比喻越说越绕，试着用自己的话说明具体指什么。',
    example: '“牛奶这格是真的”可以顺着聊喝牛奶能解除哪些效果。',
    exception: '方块、背包格、分镜、表格等本来就在谈格子，照常说。',
  },
  {
    id: 'context',
    title: '顺着原话往下聊',
    description: '先分清对方是在讨论事情、开玩笑，还是在说你刚才的语气。怎么接由角色自己决定。',
    example: '有人说“别尬啦”，也许在逗你。可以自嘲，也可以回敬一句。突然解释游戏机制、保证下次改，容易答偏。',
    exception: '真问怎么落地就讲操作。有人说“慢了”，也可能是自己来晚了，看看前后楼再判断。',
  },
];

// The original comment is already in the event. Only return fixed cues, never quote it as instructions.
const concession = (s: string) =>
  /认错|认输|服不服|服了吧|认不认|打赌|赌约|愿赌|你输了|算错|说错|看错|记错|弄错|怪你|谁的锅|道歉|说服|反驳|不同意|争论|你承认|明明可以/u.test(s);

// A cue to check what the other person meant. It never determines stance or permission.
const toneFeedback = (s: string) =>
  /别尬|好尬|太尬|尬聊|尴尬|说话.{0,6}(?:怪|硬|自然|奇怪)|像(?:个)?(?:客服|机器人|人机)|(?:ai|人机|机器|翻译|客服)味|说人话|别装|用力过猛|语气.{0,5}(?:冲|怪|硬)/iu.test(s);

export function draftingHint(recent: string[], cfg: Options, parent = '') {
  if (!cfg.deFishEnabled) return '';
  const repeated = styleReminder(recent, undefined, cfg);
  if (cfg.deFishDisabled?.includes('context')) return repeated;
  const line = parent.trim();
  const cue = toneFeedback(line)
    ? '听听对方是在调侃你的口气还是问事实。按你的脾气接，赞同、回敬都行。'
    : concession(line)
      ? '看清争的是哪一点，认错或反驳都随你。'
      : asks(line)
        ? '分清打趣和求解。真问就把有把握的内容答清楚。'
        : line && [...line].length <= 8 && !/[我你他她咱]/u.test(line)
          ? '结合前后楼听语气，意思不明就留余地。'
          : '当面会怎么接这位？玩梗可顺着设定，真问就答清楚。';
  const flow = cfg.deFishDisabled?.includes('structure') || repeated
    ? '' : '用自己的口气。别楼只作背景，有话展开，说完就停。';
  return '若发评，' + cue + flow + repeated;
}

const figurative = (s: string) =>
  /[这那]格(?:我认|我服|没毛病|是真的|倒是|算是|对[，。！—]|机制|倒不算|领了|收下|归你|归我|认了|说定)/u.test(s) &&
  !/(?:方块|背包|格子|表格|分镜|画格|棋盘|物品栏|坐标|单元格)/u.test(s);
const asks = (s: string) =>
  /[?？]|为什么|怎么|解释|啥意思|什么意思|求解|原理|请教|能否|想知道|说说看/u.test(s);
const physical = (s: string) => /球|抛|扔|接力|掉下来|接人|接到|掉下去|接稳/u.test(s);
const firstClause = (s: string) => s.trim().split(/[，,。！!？?：:；;…—\n]/u, 1)[0];
function opener(s: string): 'verdict' | 'ack' | 'explain' | undefined {
  const first = firstClause(s);
  const more = s
    .trim()
    .slice(first.length)
    .replace(/^[\s，,。！!？?：:；;…—]+/u, '');
  if (
    more &&
    /^.{0,14}(?:我认|我服|我认可|这格对|这点说得对)$/u.test(first) &&
    !/(?:错|责任|认输|罚|锅|赌|输赢|账单)/u.test(first)
  )
    return 'verdict';
  if (
    /^(?:这(?:句(?:话)?|个梗|个情绪|份心意|个点|个话茬)|你的(?:话|情绪|梗))?我(?:算是|可算|已经|真的|先|稳稳地?)?接住了(?:啊|呀|哈|啦)?$/u.test(
      first,
    ) &&
    !/(?:球|抛|扔|接力|掉下来|接人)/u.test(s)
  )
    return 'ack';
  if (
    /(?:这(?:个)?梗的意思是|笑点(?:其实)?(?:就在于|在于|是)|这个梗好笑(?:就)?在|这个笑话的意思是)/u.test(
      s,
    )
  )
    return 'explain';
}

// Count once per message. Return fixed labels only, never old comments.
function patterns(text: string) {
  const s = text.trim().replace(/[。！？!?～~\s]+$/u, '');
  const first = firstClause(s);
  const out: [Id, string, string][] = [];
  if (/\S\s*(?:——|--|…{2}|\.{3})\s*\S/u.test(s))
    out.push(['structure', 'pause', '中途停顿再补一段']);
  const actions = new Set(
    Array.from(
      s.matchAll(
        /[（(]((?:轻轻|疯狂|猛|使劲|认真)?(?:点头|摇头|摊手|捂脸|挠头|歪头|拍手|鼓掌|挥手|眨眼|偷笑|叉腰|探头|叹气|扶额|笑哭|笑|鞠躬|比心|抱抱))[）)]/gu,
      ),
      (m) => m[1],
    ),
  );
  for (const action of actions) out.push(['aside', 'action:' + action, '括号里的“' + action + '”']);
  if (/(?:好处是|优点是).{1,120}(?:坏处是|缺点是)/u.test(s))
    out.push(['structure', 'balance', '分好坏两面']);
  if (figurative(s)) out.push(['metaphor', 'metaphor', '用“格”概括观点']);
  const stance = opener(text);
  if (stance)
    out.push([stance, stance, { verdict: '先表态', ack: '空泛接话', explain: '解释笑点' }[stance]]);
  for (const [label, part] of [
    ['相同开头', s.match(/^[\p{L}]{4}/u)?.[0]],
    ['相同收尾', s.match(/[\p{L}]{4}$/u)?.[0]],
    ['首句套话', first !== s && first.match(/[\p{L}]{4}$/u)?.[0]],
  ])
    if (part) out.push(['repeat', label + part, String(label)]);
  return out;
}

export function styleReminder(
  recent: string[],
  draft: string | undefined,
  cfg: Options = {},
  parent = '',
) {
  if (cfg.deFishEnabled !== true) return '';
  const off = new Set(cfg.deFishDisabled ?? []);
  if (draft) {
    const custom = cfg.deFishCustom?.find((r) => r.phrase && draft.includes(r.phrase));
    if (custom) return '仅本句参考，合适可保留。' + custom.advice;
    if (!off.has('context') && toneFeedback(parent) && !asks(parent) &&
        /(?:我只是|我照着|我不过是|下(?:次|条)我|以后我|我保证|明明是|写着的)/u.test(draft))
      return '对方在说语气还是质疑事实？想回敬就照说，看看解释或承诺是否接得上。';
    const id = opener(draft) ?? (parent.trim() && /^.{0,12}我认[。！!]*$/u.test(draft.trim()) ? 'verdict' : undefined);
    if (id === 'verdict' && !off.has(id)) {
      if (concession(parent + ' ' + draft) || /我认(?:了)?[，。！—]*(?:是我|怪我|我输|算我的)|这把我认/u.test(draft)) return '';
      return '这里有争执、输赢或让你改口的事吗？有就照说。若只是接玩笑，可省掉开头的表态，顺着玩。';
    }
    if (!off.has('metaphor') && figurative(draft) &&
        !/方块|背包|表格|分镜|格子|棋盘|物品栏/.test(parent))
      return '若借比喻反而绕了，用自己的话说清具体意思即可。真在说格子或有意接梗就留。';
    if (!off.has('structure') && !asks(parent) && !/比较|优缺点|利弊|对比|好坏/u.test(parent) &&
        /(?:好处是|优点是).{1,120}(?:坏处是|缺点是)/u.test(draft))
      return '对方在权衡吗？若只是随口感叹，看看两面都接得上吗。有意反转也可以留。';
    if (id && !off.has(id)) {
      if (id === 'ack' && !physical(parent + draft))
        return '若只是在表示听懂了，可以顺着原话接话。真有动作或情绪就保留。';
      if (id === 'explain' && !asks(parent))
        return '对方在玩梗可以顺着接。玩笑里有真问题也照常答清楚。';
    }
  }
  const current = draft === undefined ? undefined : new Set(patterns(draft).map(([, key]) => key));
  const counts = new Map<string, number>();
  const labels = new Set<string>();
  const history = recent.slice(-10).map(patterns);
  for (const [i, row] of history.entries()) {
    for (const [id, key, label] of row) {
      if (off.has(id) || (current && !current.has(key))) continue;
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      if (draft !== undefined && ['ack', 'explain', 'metaphor', 'verdict'].includes(id)) continue;
      if (
        i >= history.length - 3 &&
        n >= 3 &&
        (n >= 5 ||
          history.length <= 5 ||
          history.slice(-5).filter((row) => row.some(([, k]) => k === key)).length >= 3)
      )
        labels.add(label);
    }
  }
  if (!labels.size) return '';
  const last = recent.slice(-5);
  if (labels.has('中途停顿再补一段') && last.length === 5 &&
      last.every(t => /\S\s*——\s*\S/u.test(t)) && (!draft || draft.includes('——'))) {
    const aside = labels.has('括号里的“笑”') ? '，还常加“（笑）”' : '';
    return '刚才连着五条都用破折号停顿再补一句' + aside + '。这次直接聊最想说的那句，有必要再展开。';
  }
  const used = [...labels].slice(0, 3).join('、');
  if (draft && labels.has('中途停顿再补一段'))
    return '近期有重复（' + used + '）。试着读到停顿处，后面还想聊吗？新意或包袱就留。';
  return '近期有重复（' + used + '）' + (used.includes('括号') ? '，动作传神就留。' : '，合适就留。');
}
