import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { chromium, type Browser } from 'playwright-core';
import { findBrowserExecutable } from '../src/platforms/bilibili-browser.ts';
import { newDouyinReceipts, parseDouyinMention, readDouyinOwnerMessages, replyDouyinOwner } from '../src/platforms/douyin-incoming.ts';

describe('Douyin incoming content', () => {
  const notice = {
    id: '7717000000000000001', video: '7717000000000000002', time: 1700000000,
    link: 'aweme://aweme/detail/7717000000000000002?cid=7717000000000000003', sender: 'MS4wLjABAAAA_Test',
  };
  it('requires the exact native comment and independently matched video', () => {
    expect(parseDouyinMention(notice)).toEqual({
      id: notice.id, oid: notice.video, at: notice.time, cid: '7717000000000000003', sender: notice.sender,
    });
    expect(parseDouyinMention({ ...notice, video: '8' })).toBeUndefined();
    expect(parseDouyinMention({ ...notice, link: notice.link.split('?')[0] })).toBeUndefined();
    expect(parseDouyinMention({ ...notice, sender: 'display-name' })).toBeUndefined();
    expect(parseDouyinMention({ ...notice, link: notice.link + '&cid=9' })).toBeUndefined();
  });
  it('deduplicates on exact IDs, including within one second, and excludes stale rows', () => {
    const now = notice.time;
    const a = { id: '7717000000000000001', at: now };
    const b = { id: '7717000000000000002', at: now };
    const c = { id: '7717000000000000003', at: now };
    expect(newDouyinReceipts([c, a, b, c, { id: '3', at: now - 1801 }, { id: '4', at: now + 31 }],
      { time: now, id: a.id }, now)).toEqual([b, c]);
  });
});

describe.skipIf(!findBrowserExecutable())('one-to-one Douyin browser reply', () => {
  let browser: Browser;
  const binding = { account: 'bot', peer: 'owner', conversation: '0:1:12:34', messageId: '12345' };
  beforeAll(async () => { browser = await chromium.launch({ executablePath: findBrowserExecutable(), headless: true }); });
  afterAll(async () => { await browser?.close(); });

  async function fixture() {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.route('https://www.douyin.com/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: `
      <button data-e2e="something-button" id="messages"><span>消息</span></button>
      <div id="panel" hidden><input aria-label="搜索">
      <button class="conversationConversationItemwrapper" id="other">同名</button>
      <button class="conversationConversationItemwrapper" id="owner">同名</button></div>
      <section id="chat" hidden><h2 class="StackChatHeadertitle">同名</h2>
      <div id="list">
      <div class="messageMessageBoxmessageBox" id="incoming">试一下</div></div>
      <div contenteditable="true" style="min-height:18px"></div>
      <svg id="emojiButton" class="messageMsgInputiconAction" width="20" height="20"></svg>
      <div id="emojiPicker" class="emojiPanel" hidden><button id="idea" class="emojiEmojiItememojiItem"><img src="/obj/face/idea.png" alt="">灵机一动</button></div></section>
      <script>
      window.submits=0;
      const q = s => document.querySelector(s);
      q('#messages').onclick=()=>{q('#panel').hidden=!q('#panel').hidden;};
      q('#other').__reactFiberTest={memoizedProps:{conversation:{id:'0:2:12:99',toParticipantSecUserId:'owner'}}};
      q('#other').onclick=()=>{window.wrong=true};
      q('#owner').__reactFiberTest={memoizedProps:{conversation:{id:'0:1:12:34',toParticipantSecUserId:'owner'}}};
      q('#owner').onclick=()=>{setTimeout(()=>{q('#chat').hidden=false;},125);};
      const row = (serverId, secSender, text) => ({memoizedProps:{message:{
        serverId,secSender,conversationId:'0:1:12:34',conversationType:1,
        createdAt:new Date(),_parsedContent:{text},serverStatus:0
      }}});
      q('#incoming').__reactFiberTest=row('12345','owner','试一下');
      window.sticker=(id,sender)=>{
        const node=document.createElement('div');
        node.className='messageMessageBoxmessageBox';
        node.innerHTML='<span class="MessageItemEmojiemojiBox"><img src="/obj/face/idea.png?signature=example" width="20" height="20" alt=""></span>';
        node.__reactFiberTest=row(id,sender,undefined);
        q('#list').append(node);
      };
      q('#emojiButton').addEventListener('click',()=>{q('#emojiPicker').hidden=false;});
      q('#idea').onclick=()=>{window.submits++;q('#emojiPicker').hidden=true;window.sticker('12347','bot');};
      document.addEventListener('keydown',e=>{if(e.key==='Escape')q('#emojiPicker').hidden=true;});
      q('[contenteditable]').onkeydown=e=>{
        if(e.key!=='Enter')return;
        e.preventDefault();
        window.submits++;
        const n=document.createElement('div');
        n.className='messageMessageBoxmessageBox';
        n.textContent=e.target.innerText;
        n.__reactFiberTest=row('12346','bot',n.textContent);
        q('#list').append(n);
        e.target.innerText='';
      };
      </script>` }));
    await page.goto('https://www.douyin.com/jingxuan');
    return page;
  }

  it('reads only the bound account, and confirms a new own message in the original chat', async () => {
    const p = await fixture();
    try {
      const batch = await readDouyinOwnerMessages(p, binding.peer);
      expect(batch.conversation).toBe(binding.conversation);
      expect(batch.messages).toMatchObject([{ id: binding.messageId, text: '试一下' }]);
      let reserved = false;
      expect(await replyDouyinOwner(p, binding, '收到', () => { reserved = true; }))
        .toEqual({ status: 'sent', messageId: '12346' });
      expect(reserved).toBe(true);
      expect(await p.evaluate('window.submits')).toBe(1);
      expect(await p.evaluate('!!window.wrong')).toBe(false);
    } finally { await p.close(); }
  });

  it('reads a native Douyin emoji name and sends through the picker exactly once', async () => {
    const p = await fixture();
    try {
      await p.evaluate("window.sticker('12348','owner')");
      const batch = await readDouyinOwnerMessages(p, binding.peer);
      expect(batch.messages.find(m => m.id === '12348')).toMatchObject({ emoji: '灵机一动' });
      expect(await p.evaluate('window.submits')).toBe(0);
      const reserve = vi.fn();
      await expect(replyDouyinOwner(p, binding, '[灵机一动]', reserve))
        .resolves.toEqual({ status: 'sent', messageId: '12347', nativeEmoji: '灵机一动' });
      expect(reserve).toHaveBeenCalledOnce();
      expect(await p.evaluate('window.submits')).toBe(1);
      expect(await p.locator('[contenteditable]').innerText()).toBe('');
    } finally { await p.close(); }
  });

  it('preserves an existing draft and refuses a mismatched conversation', async () => {
    const p = await fixture();
    try {
      await readDouyinOwnerMessages(p, binding.peer);
      await p.locator('[contenteditable]').fill('原有草稿');
      const rejectReserve = () => { throw Error('should not reserve'); };
      await expect(replyDouyinOwner(p, { ...binding, conversation: '0:1:12:99' }, '测试', rejectReserve))
        .rejects.toThrow(/会话与来信不符/);
      await expect(replyDouyinOwner(p, binding, '测试', rejectReserve)).rejects.toThrow(/已有草稿/);
      expect(await p.locator('[contenteditable]').innerText()).toBe('原有草稿');
      expect(await p.evaluate('window.submits')).toBe(0);
    } finally { await p.close(); }
  });
});
