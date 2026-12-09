import { POST_PLATFORMS, profileId, tiebaForumNames } from './public-post-policy.ts';
import { parseGroupList } from './group-policy.ts';
import { parseFocusAccount } from './focus.ts';
import { coerceGroupValues, setByPath } from 'cortico/core/config-schema.ts';
import { clockTime, DE_FISH_RULE_IDS, SOCIALMEDIA_CONFIG_GROUP, type SocialMediaConfigSection } from './config.ts';

function ruleText(value: unknown, limit: number) {
  if (typeof value !== 'string' || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) ||
      !value.trim() || Array.from(value.trim()).length > limit)
    throw Error('短语和建议须为单行文字，短语最多 24 字，建议最多 36 字。');
  return value.trim();
}

// Cortico's generic array editor accepts only numeric pairs. Validate these lists
// in the World panel and persist ordinary arrays so an empty list clears old entries.
function takeStyleLists(raw: Record<string, unknown>): Partial<SocialMediaConfigSection> {
  const patch: Partial<SocialMediaConfigSection> = {};
  const disabled = 'worlds.socialmedia.deFishDisabled';
  const custom = 'worlds.socialmedia.deFishCustom';
  if (Object.hasOwn(raw, disabled)) {
    const ids = raw[disabled];
    if (!Array.isArray(ids) || ids.length > DE_FISH_RULE_IDS.length ||
        new Set(ids).size !== ids.length || !ids.every(id => DE_FISH_RULE_IDS.includes(id)))
      throw Error('请选择有效且不重复的去腥规则。');
    patch.deFishDisabled = [...ids];
    delete raw[disabled];
  }
  if (Object.hasOwn(raw, custom)) {
    const rows = raw[custom];
    if (!Array.isArray(rows) || rows.length > 30) throw Error('自定义去腥规则最多 30 条。');
    const seen = new Set<string>();
    patch.deFishCustom = rows.map(row => {
      const phrase = ruleText(row?.phrase, 24);
      const advice = ruleText(row?.advice, 36);
      if (seen.has(phrase)) throw Error('同一短语只需填写一次。');
      seen.add(phrase);
      return { phrase, advice };
    });
    delete raw[custom];
  }
  return patch;
}

export function settingsPatch(input: unknown): Partial<SocialMediaConfigSection> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('设置格式无效');
  const raw = { ...input } as Record<string, unknown>,
    props = SOCIALMEDIA_CONFIG_GROUP.schema.properties;
  const patch: Record<string, unknown> = takeStyleLists(raw);
  // Old installs can still have these flags set. Permit the startup reset only.
  for (const name of ['practice', 'training']) {
    const key = 'worlds.socialmedia.experiments.' + name;
    if (raw[key] === false) {
      setByPath(patch, 'experiments.' + name, false);
      delete raw[key];
    }
  }
  for (const [key, value] of Object.entries(raw)) {
    if (!Object.hasOwn(props, key)) throw Error('不允许修改此设置：' + key);
    const p = props[key];
    if (key === 'worlds.socialmedia.focus.outsideReplyLimit' && !Number.isInteger(value))
      throw Error('主人通知回复额度须为 0–100 的整数，或 -1 表示不限次数。');
    if (['worlds.socialmedia.activeHours.start', 'worlds.socialmedia.activeHours.end'].includes(key) &&
        (typeof value !== 'string' || !clockTime.test(value))) throw Error('活跃时段请输入 24 小时制的 HH:mm');
    if (
      (p.type === 'boolean' && typeof value !== 'boolean') ||
      (p.type === 'string' && (typeof value !== 'string' || value.length > 2000))
    )
      throw Error(p.title + '格式无效');
  }
  const owner = raw['worlds.socialmedia.focus.account'];
  if (typeof owner === 'string' && owner.trim()) parseFocusAccount(owner);
  const douyinOwner = raw['worlds.socialmedia.platforms.douyin.focus.account'];
  if (typeof douyinOwner === 'string' && douyinOwner.trim())
    parseFocusAccount(douyinOwner, 'douyin');
  for (const platform of POST_PLATFORMS) {
    const field = 'worlds.socialmedia.platforms.' + platform + '.focus.account';
    const address = raw[field];
    if (typeof address === 'string' && address.trim()) {
      const profile = profileId(platform, address);
      if (!profile) throw Error('请贴平台官网的完整个人主页链接。');
      raw[field] = profile.url.href;
    }
  }
  const forums = raw['worlds.socialmedia.platforms.tieba.roaming.forums'];
  if (typeof forums === 'string') tiebaForumNames(forums);
  const groups = raw['worlds.socialmedia.platforms.douyin.chat.groups'];
  if (typeof groups === 'string') parseGroupList(groups);
  const checked = coerceGroupValues(SOCIALMEDIA_CONFIG_GROUP, raw);
  if ('error' in checked) throw Error(checked.error);
  for (const [key, value] of Object.entries(checked.values))
    setByPath(patch, key.slice('worlds.socialmedia.'.length), value);
  return patch;
}
