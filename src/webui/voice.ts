import type { WebUiPanelContext } from 'cortico/web/shared/client-panel.ts';
import type { SocialMediaConfigSection } from '../config.ts';
import { VOICE_RULES, draftingHint, styleReminder } from '../voice-rules.ts';

type Rule = { phrase: string; advice: string };
type Settings = Pick<SocialMediaConfigSection, 'deFishEnabled' | 'deFishDisabled' | 'deFishCustom'>;

export function voiceSettings(ctx: WebUiPanelContext) {
  function el<K extends keyof HTMLElementTagNameMap>(tag: K, text = '') {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    return node;
  }
  function button(title: string, click: () => void) {
    const b = el('button', title);
    b.type = 'button';
    b.onclick = click;
    return b;
  }
  function check(title: string, change: (on: boolean) => void) {
    const row = el('label');
    const input = el('input');
    input.type = 'checkbox';
    input.onchange = () => change(input.checked);
    row.append(input, ' ' + title);
    return { row, input };
  }
  const box = el('fieldset');
  box.className = 'sm-voice';
  box.disabled = true;
  const status = el('p');
  status.setAttribute('role', 'status');
  const badge = el('small');
  let config: Settings = {};
  let saving = false;
  let rendered = '';
  let editing: Rule | undefined;
  async function save(patch: Settings, done?: () => void) {
    if (saving) return;
    saving = box.disabled = true;
    status.textContent = '正在保存…';
    try {
      const values = Object.fromEntries(
        Object.entries(patch).map(([key, value]) => ['worlds.socialmedia.' + key, value]),
      );
      await ctx.invoke('settings', [values]);
      config = { ...config, ...patch };
      done?.();
      status.textContent = '已保存';
    } catch (error) {
      status.textContent = error instanceof Error ? error.message : '未能保存，请重试。';
    } finally {
      saving = false;
      render(config);
    }
  }
  const enabled = check('去腥处理', (on) => void save({ deFishEnabled: on }));
  const head = el('div');
  head.className = 'sm-voice-head';
  head.append(enabled.row, badge);
  const builtins = el('details');
  const count = el('summary');
  builtins.append(count, el('p', '随扩展更新。取消勾选后，这条规则就不再提醒。'));
  const checks = VOICE_RULES.map((rule) => {
    const choice = check(rule.title, (on) => {
      const disabled = new Set(config.deFishDisabled);
      if (on) disabled.delete(rule.id);
      else disabled.add(rule.id);
      void save({ deFishDisabled: [...disabled] });
    });
    const row = el('article');
    row.append(
      choice.row,
      el('p', rule.description),
      el('small', rule.example),
      el('small', rule.exception),
    );
    builtins.append(row);
    return { id: rule.id, input: choice.input };
  });
  const custom = el('details');
  const total = el('summary');
  const rows = el('div');
  function field(title: string, placeholder: string, max: number) {
    const row = el('label', title);
    const input = el('input');
    input.type = 'text';
    input.placeholder = placeholder;
    input.maxLength = max;
    row.append(input);
    return { row, input };
  }
  const phrase = field('遇到这种说法', '例如「我接住了」，填写时不用引号', 24);
  const advice = field('提醒它怎么说', '例如「直接回应对方的感受，接球时照常说」', 36);
  const help = el('details');
  const template = el('textarea');
  template.readOnly = true;
  template.rows = 5;
  template.style.width = '100%';
  template.setAttribute('aria-label', '给 Agent 的校准请求');
  template.value =
    '对方说【脱敏原话】，角色回【回复】，我觉得【哪里别扭】。请结合前后楼，判断有没有误解、主语别扭或后半句跑题。' +
    '先判断是否值得加规则。若值得，给我一个短语（24 字内）和一句提醒（36 字内），写清适用场景和正常例外。' +
    '各举一例说明何时适合调整、何时应保留。保留角色的语气和发言意愿，不限制回复次数或长度。只给建议，由我决定是否保存。';
  const copy = button('复制求助模板', async () => {
    try {
      await navigator.clipboard.writeText(template.value);
      copied.textContent = '已复制。补上脱敏例子后，自行发给你的 Agent。';
    } catch {
      template.focus();
      template.select();
      copied.textContent = '已选中模板，请手动复制。';
    }
  });
  const copied = el('small');
  copied.setAttribute('role', 'status');
  help.append(
    el('summary', '建议先请自己的 Agent 帮忙校准'),
    el('p', '让它同时举出该改和该保留的例子，再用「试一句」对照。这里只复制空白模板，不读取聊天或自动发送。自行咨询会使用你的模型额度。'),
    template,
    copy,
    copied,
  );
  const caution = el('small');
  caution.setAttribute('role', 'status');
  function checkTone() {
    caution.textContent = /永远|一律|一概|绝对|禁止|严禁|不许|不准|必须|只能|不得|杜绝|不要再|少说|别说|不再用|每次都|总是|一概不|never\b|always\b/iu.test(advice.input.value)
      ? '这句可能让角色连合适的表达也避开。可以写明只在什么情况下调整，什么时候照常说。仍可按原意保存。'
      : '';
  }
  advice.input.oninput = checkTone;
  const editor = el('form');
  const submit = el('button', '添加规则');
  submit.type = 'submit';
  const cancel = button('取消编辑', () => edit());
  function edit(rule?: Rule) {
    editing = rule;
    phrase.input.value = rule?.phrase ?? '';
    advice.input.value = rule?.advice ?? '';
    checkTone();
    submit.textContent = rule ? '保存修改' : '添加规则';
    cancel.hidden = !rule;
    if (rule) phrase.input.focus();
  }
  edit();
  editor.append(phrase.row, advice.row, submit, cancel);
  editor.append(caution);
  editor.onsubmit = (e) => {
    e.preventDefault();
    const rule = { phrase: phrase.input.value.trim(), advice: advice.input.value.trim() };
    const next = [...(config.deFishCustom ?? [])];
    const index = editing
      ? next.findIndex((r) => r.phrase === editing!.phrase && r.advice === editing!.advice)
      : -1;
    if (!rule.phrase || !rule.advice) status.textContent = '请填写说法和提醒。';
    else if (editing && index < 0) status.textContent = '这条规则已变动，请重新选择编辑。';
    else if (next.some((r, i) => i !== index && r.phrase === rule.phrase))
      status.textContent = '已有相同说法，请编辑原规则。';
    else if (index < 0 && next.length >= 30)
      status.textContent = '最多保存 30 条，请先整理已有规则。';
    else {
      next[index < 0 ? next.length : index] = rule;
      void save({ deFishCustom: next }, () => edit());
    }
  };
  custom.append(
    total,
    el(
      'p',
      '草稿出现指定说法时，优先按列表顺序提醒。说法最多 24 字，提醒最多 36 字。提醒会交给当前模型，请勿填写隐私。',
    ),
    el('small', '尽量写清场景和例外。比如改成“同一动作连续出现时可换种表达，合乎语气就保留”，避免角色从此不用动作。'),
    help,
    editor,
    rows,
  );
  const preview = el('details');
  const draft = field('想试的回复', '例如「无限能源这格我认——两桶水就够了」', 1000);
  const parent = field('对方原话（可选）', '用于区分接梗、提问或具体动作', 500);
  const history = el('label', '之前的回复（可选，每行一条，取最后十条）');
  const lines = el('textarea');
  lines.rows = 3;
  lines.maxLength = 10000;
  lines.style.width = '100%';
  lines.placeholder = '试重复句式时填这里，不自动读取聊天记录';
  history.append(lines);
  const result = el('p');
  result.setAttribute('role', 'status');
  result.setAttribute('aria-label', '试句提醒');
  const before = el('p');
  function inspect() {
    const hint = draftingHint(lines.value.split(/\r?\n/).filter(s => s.trim()),
      { ...config, deFishEnabled: true }, parent.input.value);
    before.textContent = hint || '没有拟稿提醒。';
    const value = draft.input.value.trim();
    result.textContent = value
      ? styleReminder(
          lines.value.split(/\r?\n/).filter((s) => s.trim()),
          value,
          { ...config, deFishEnabled: true },
          parent.input.value,
        ) || '这句没有触发提醒。'
      : '';
  }
  preview.append(
    el('summary', '试一句'),
    el('p', '模拟开启后的提醒，使用已保存的规则。只在本页检查，不保存、不发评、不调用模型。'),
    el('small', '对照试试。同一句“这回我认”，分别配“你打赌输了，认不认？”和“两桶水就是无限能源了”。'),
    parent.row,
    draft.row,
    history,
    el('strong', '拟稿前'),
    before,
    el('strong', '检查草稿'),
    result,
    el('small', '这里只显示文字线索触发的建议。真正回复时由角色结合上下文判断。'),
  );
  preview.oninput = inspect;
  box.append(
    head,
    el('p', '给公开评论去去 AI 味。先看这句话放在楼里顺不顺，玩笑、认真解释和角色自己的口头禅都可以留。'),
    el(
      'small',
      '拟稿和检查草稿沿用原有请求。开启后按场景最多参考一条表达素材。提示会占少量输入，不另调模型，不自动改稿，不改人格或私聊。',
    ),
    builtins,
    custom,
    preview,
    status,
  );
  function render(next?: Settings) {
    if (saving || !next) return;
    config = next;
    inspect();
    box.disabled = false;
    enabled.input.checked = !!next.deFishEnabled;
    badge.textContent = (next.deFishEnabled ? '已开启' : '已关闭') + ' · 重启后保留';
    const disabled = new Set(next.deFishDisabled);
    for (const c of checks) c.input.checked = !disabled.has(c.id);
    count.textContent =
      '内置规则 · 已选 ' + checks.filter((c) => c.input.checked).length + ' / ' + checks.length;
    const rules = next.deFishCustom ?? [];
    total.textContent = '我的规则 · ' + rules.length + ' / 30';
    const key = JSON.stringify(rules);
    if (key === rendered) return;
    rendered = key;
    rows.replaceChildren();
    rules.forEach((rule, index) => {
      const row = el('article');
      row.append(
        el('strong', rule.phrase),
        el('p', rule.advice),
        button('编辑', () => edit(rule)),
      );
      if (index > 0)
        row.append(
          button('上移', () => {
            const reordered = [...rules];
            [reordered[index - 1], reordered[index]] = [rule, reordered[index - 1]];
            void save({ deFishCustom: reordered });
          }),
        );
      row.append(
        button('删除', () => {
          if (row.querySelector('.sm-voice-confirm')) return;
          const confirm = el('span', '删除这条规则？ ');
          confirm.className = 'sm-voice-confirm';
          confirm.append(
            button(
              '确认删除',
              () =>
                void save({ deFishCustom: rules.filter((_, i) => i !== index) }, () => {
                  if (editing?.phrase === rule.phrase) edit();
                }),
            ),
            button('取消', () => confirm.remove()),
          );
          row.append(confirm);
        }),
      );
      rows.append(row);
    });
  }
  return { box, render };
}
