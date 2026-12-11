const { chromium } = require(process.env.GOOFISH_PLAYWRIGHT_PATH);
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { setTimeout: pause } = require('node:timers/promises');

const itemId = process.argv[2];
const messageFile = process.argv[3];
const question = messageFile ? readFileSync(messageFile, 'utf8').trim() : null;
const origin = 'https://www.goofish.com';
let sendStarted = false;

async function messages(page) {
  return page.evaluate(() => [...document.querySelectorAll(
    '[class*="messageList"] [class*="message-text--"],[class*="chatMessageList"] [class*="message-text--"],'
    + '[class*="message-list"] [class*="message-text--"],[class*="msgList"] [class*="message-text--"]')]
    .filter(node => node.getClientRects().length)
    .map(node => ({ direction: /message-text-right--/.test(node.className) ? 'outgoing' : 'incoming',
      text: node.innerText.trim(), messageId:node.closest('[data-message-id]')?.getAttribute('data-message-id') ?? null }))
    .filter(message => message.text).slice(-80));
}

async function main() {
  if (!/^\d+$/.test(itemId ?? '') || question !== null && (!question.trim() || question.length > 1000)) {
    throw new Error('需要商品 ID，咨询文字限 1 到 1000 字');
  }
  const context = await chromium.launchPersistentContext(path.resolve('chromium-login-profile'), {
    channel: 'chromium', headless: false, args: ['--ozone-platform=wayland'], timeout: 16000,
  });
  try {
    const page = context.pages()[0] ?? await context.newPage();
    await page.goto(origin + '/item?id=' + itemId, {waitUntil:'domcontentloaded',timeout:15000});
    const link = page.locator('a').filter({hasText:'聊一聊'}).filter({visible:true}).first();
    const url = new URL(await link.getAttribute('href',{timeout:9000}), page.url());
    const peer = url.searchParams.get('peerUserId');
    if (url.origin !== origin || url.pathname !== '/im' || url.searchParams.get('itemId') !== itemId || !peer) {
      throw new Error('商品聊天入口不匹配');
    }
    await page.goto(url.href, {waitUntil:'domcontentloaded',timeout:15000});
    const editor = page.getByPlaceholder('请输入消息，按Enter键发送或点击发送按钮发送', {exact:true});
    await editor.waitFor({state:'visible',timeout:10000});
    const sameConversation = () => {
      const current = new URL(page.url());
      return current.origin === origin && current.pathname === '/im'
        && current.searchParams.get('peerUserId') === peer;
    };
    if (!sameConversation()) throw new Error('聊天对象不匹配');
    await pause(1200);
    let status = 'read';
    let sentMessage = null;
    if (question !== null) {
      const before = (await messages(page)).filter(message => message.direction === 'outgoing' && message.text === question).length;
      await editor.fill(question);
      sendStarted = true;
      await editor.press('Enter', {timeout:5000});
      await pause(1500);
      await page.reload({waitUntil:'domcontentloaded',timeout:12000});
      await editor.waitFor({state:'visible',timeout:9000});
      if (!sameConversation()) throw new Error('刷新后聊天对象不匹配');
      await pause(1500);
      const after = (await messages(page)).filter(message => message.direction === 'outgoing' && message.text === question);
      status = after.length > before ? 'sent_verified' : 'send_unconfirmed';
      if (status === 'sent_verified' && (after.at(-1).messageId || after.length === 1)) {
        sentMessage = after.at(-1);
      }
    }
    console.log(JSON.stringify({stage:'conversation',id:itemId,status,conversationScope:'seller',
      sellerKey:createHash('sha256').update(peer).digest('hex'),sentMessage,
      observedAt:new Date().toISOString(),messages:await messages(page)}));
  } finally {
    await context.close();
  }
}
main().catch(error => {
  console.log(JSON.stringify({stage:'chat_error',id:itemId,sendStarted,error:error.message.split('\n')[0]}));
  process.exitCode = 1;
});
