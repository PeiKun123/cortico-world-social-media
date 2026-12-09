import { expect, it } from 'vitest';
import { settingsPatch } from '../src/settings.ts';
import { SOCIALMEDIA_DEFAULTS, ROAMING_PRESETS } from '../src/config.ts';
it('keeps public wording guidance opt-in and separate from retired online practice', () => {
  const key = 'worlds.socialmedia.deFishEnabled';
  expect(SOCIALMEDIA_DEFAULTS.deFishEnabled).toBe(false);
  for (const enabled of [true, false])
    expect(settingsPatch({ [key]: enabled })).toEqual({ deFishEnabled: enabled });
  expect(() => settingsPatch({ [key]: 'true' })).toThrow();
  for (const flag of ['practice', 'training'])
    expect(() => settingsPatch({ ['worlds.socialmedia.experiments.' + flag]: true })).toThrow();
});
it('validates private wording lists and supports clearing them without changing unrelated settings', () => {
  const custom = 'worlds.socialmedia.deFishCustom';
  const disabled = 'worlds.socialmedia.deFishDisabled';
  const row = { phrase: '我接住了', advice: '直接接话' };
  expect(settingsPatch({
    [custom]: [{ ...row, phrase: ' 我接住了 ', advice: ' 直接接话 ' }],
    [disabled]: ['ack', 'repeat'],
    'worlds.socialmedia.deFishEnabled': true,
  })).toEqual({ deFishCustom: [row], deFishDisabled: ['ack', 'repeat'], deFishEnabled: true });
  expect(settingsPatch({ [custom]: [], [disabled]: [] })).toEqual({ deFishCustom: [], deFishDisabled: [] });
  expect(settingsPatch({ 'worlds.socialmedia.experiments.practice': false })).toEqual({ experiments: { practice: false } });
  for (const invalid of [null, {}, [null], [row, row], Array(31).fill(row), [{ ...row, phrase: ' ' }],
    [{ ...row, advice: 'a\nb' }], [{ ...row, advice: 'a\u0000b' }], [{ ...row, phrase: 'a\u202eb' }],
    [{ ...row, advice: '字'.repeat(37) }], [{ ...row, phrase: '字'.repeat(25) }]])
    expect(() => settingsPatch({ [custom]: invalid })).toThrow();
  for (const invalid of ['ack', ['unknown'], ['ack', 'ack'], [1]])
    expect(() => settingsPatch({ [disabled]: invalid })).toThrow();
  expect(settingsPatch({ [custom]: [{ ...row, advice: '正常 内空格' }] }).deFishCustom?.[0].advice).toBe('正常 内空格');
});
it('accepts only explicit integer owner notification quotas', () => {
  const key = 'worlds.socialmedia.focus.outsideReplyLimit';
  for (const n of [-1, 0, 1, 100]) expect(settingsPatch({ [key]: n }).focus?.outsideReplyLimit).toBe(n);
  for (const n of [-2, -1.5, 1.5, 101]) expect(() => settingsPatch({ [key]: n })).toThrow();
});
it('only persists validated local World settings', () => {
  expect(settingsPatch({ 'worlds.socialmedia.roaming.maxDailyComments': 60 })).toEqual({
    roaming: { maxDailyComments: 60 },
  });
  for (const value of [
    { 'worlds.other.enabled': true },
    { 'worlds.socialmedia.__proto__.x': 1 },
    { 'worlds.socialmedia.roaming.enabled': 'true' },
    { 'worlds.socialmedia.roaming.maxDailySessions': 999 },
  ])
    expect(() => settingsPatch(value)).toThrow();
});

it('accepts free roaming and independent platform policies without changing public posting limits', () => {
  expect(
    settingsPatch({
      'worlds.socialmedia.roaming.mode': 'free',
      'worlds.socialmedia.platforms.xiaohongshu.roaming.idleMinutes': 3,
    }),
  ).toEqual({
    roaming: { mode: 'free' },
    platforms: { xiaohongshu: { roaming: { idleMinutes: 3 } } },
  });
});
it('validates the local Douyin group allowlist separately from posting and focus settings', () => {
  expect(
    settingsPatch({
      'worlds.socialmedia.platforms.douyin.chat.groups': '123456|测试群',
      'worlds.socialmedia.platforms.douyin.chat.enabled': true,
    }),
  ).toEqual({ platforms: { douyin: { chat: { groups: '123456|测试群', enabled: true } } } });
  expect(() =>
    settingsPatch({ 'worlds.socialmedia.platforms.douyin.chat.groups': 'QQ:123456' }),
  ).toThrow();
});

it('accepts immediate browser release as an independent Douyin option', () => {
  expect(settingsPatch({ 'worlds.socialmedia.douyinBrowser.releaseAfterTask': true })).toEqual({
    douyinBrowser: { releaseAfterTask: true },
  });
});

it('accepts compatible background only as a separate explicit local option', () => {
  expect(settingsPatch({ 'worlds.socialmedia.douyinBrowser.compatibilityWindow': true })).toEqual({
    douyinBrowser: { compatibilityWindow: true },
  });
});

it('starts new installations at active intensity while retaining explicit sending and monitoring opt-ins', () => {
  expect(SOCIALMEDIA_DEFAULTS.roaming).toEqual({ enabled: false, ...ROAMING_PRESETS.active });
  const chat = SOCIALMEDIA_DEFAULTS.platforms.douyin.chat!;
  expect(chat).toMatchObject({
    activity: 'active',
    enabled: false,
    allowSend: false,
    proactiveEnabled: false,
    proactiveIdleMinutes: 5,
    proactiveIntervalMinutes: 60,
    proactiveMaxDaily: 4,
  });
  expect(SOCIALMEDIA_DEFAULTS.platforms.douyin.posting.enabled).toBe(false);
});

it('validates the adjustable Douyin page wait without changing release or publishing permissions', () => {
  expect(settingsPatch({ 'worlds.socialmedia.douyinBrowser.pageWaitSeconds': 90 })).toEqual({
    douyinBrowser: { pageWaitSeconds: 90 },
  });
  for (const n of [0, 121, 'forever'])
    expect(() =>
      settingsPatch({ 'worlds.socialmedia.douyinBrowser.pageWaitSeconds': n }),
    ).toThrow();
});
