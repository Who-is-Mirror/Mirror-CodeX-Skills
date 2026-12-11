const { chromium } = require(process.env.GOOFISH_PLAYWRIGHT_PATH);
const { createHash } = require('node:crypto');
const { mkdirSync, writeFileSync, renameSync, existsSync, unlinkSync } = require('node:fs');
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

const screenshots = path.resolve('relogin-qr-capture');
const status = path.resolve('goofish-relogin-status.json');
const refreshRequest = path.resolve('goofish-relogin-refresh');
const search = 'https://www.goofish.com/search?q=Switch%20OLED';
const testId = Date.now().toString();
const verificationPrompt = /身份验证|安全验证|账号验证|安全校验|扫码验证|风险验证|账号保护|请.{0,12}完成验证/;
const trustedSite = /(^|\.)(goofish\.com|taobao\.com|alicdn\.com|alipay\.com|alibaba\.com)$/;

function report(state, details = {}) {
  const payload = { state, at: new Date().toISOString(), ...details };
  writeFileSync(status + '.tmp', JSON.stringify(payload), { mode: 0o600 });
  renameSync(status + '.tmp', status);
  console.log(JSON.stringify(payload));
}

async function readFrame(frame) {
  if (!frame.url()) return null;
  const { hostname } = new URL(frame.url());
  if (!trustedSite.test(hostname)) return null;
  const text = await frame.locator('body').innerText({ timeout: 800 }).catch(() => '');
  const labels = text.replace(/手机扫码安全登录/g, '');
  const login = /手机扫码安全登录|闲鱼APP扫码|扫码登录/.test(text);
  const verification = verificationPrompt.test(labels);
  if (!login && !verification) return null;
  const kind = verification ? 'verification' : 'login';
  const nodes = await frame.locator('canvas:visible, img:visible, svg:visible').all();
  for (const node of nodes) {
    const qr = await node.evaluate(element => {
      const box = element.getBoundingClientRect();
      const label = [element.id, element.getAttribute('class'), element.getAttribute('alt'),
        element.parentElement?.id, element.parentElement?.getAttribute('class')]
        .filter(Boolean).join(' ');
      return box.width >= 98 && box.height >= 98 && Math.abs(box.width - box.height) < 14
        && (/qr|扫码|二维码/i.test(label) || element.tagName === 'CANVAS')
        && (element.tagName !== 'IMG' || element.complete && element.naturalWidth > 0);
    }, undefined, { timeout: 650 }).catch(() => false);
    if (qr) {
      const expired = /二维码.{0,6}(已过期|已失效|已失效|失效|过期)|点击刷新二维码/.test(text);
      return { kind, node, expired };
    }
  }
  return { kind, node: null, expired: /二维码.{0,6}(失效|过期)/.test(text) };
}

async function checkResults(page) {
  const text = await page.locator('body').innerText({ timeout: 1500 }).catch(() => '');
  if (text.includes('请先登录') || text.includes('立即登录') || text.includes('非法访问')) return 0;
  return page.locator('a[href*="/item?"]').evaluateAll(links => links.filter(
    link => /switch|任天堂|oled/i.test(link.innerText)
  ).length).catch(() => 0);
}


const orderUrl = 'https://www.goofish.com/bought';
const orderApi = 'mtop.idle.web.trade.bought.list';

function isOrderResponse(response) {
  const url = new URL(response.url());
  return trustedSite.test(url.hostname) &&
    (url.pathname.toLowerCase().includes('/' + orderApi + '/') ||
      url.searchParams.get('api')?.toLowerCase() === orderApi);
}

async function verifyOrders(page) {
  let settle;
  const verified = new Promise(resolve => { settle = resolve; });
  let lastCode = null;
  async function onResponse(response) {
    if (!isOrderResponse(response)) return;
    const body = await response.text().catch(() => '');
    const code = body.match(/\b(SUCCESS|FAIL_[A-Z0-9_]+)::/)?.[1];
    if (code) lastCode = code;
    if (code === 'SUCCESS') settle(new Date().toISOString());
  }
  page.on('response', onResponse);
  try {
    await page.goto(orderUrl, {waitUntil:'domcontentloaded', timeout:16000}).catch(() => {});
    const confirmedAt = await Promise.race([verified, pause(8000, null, {ref:false})]);
    return { confirmedAt, orderCode: lastCode };
  } finally {
    page.off('response', onResponse);
  }
}

async function main() {
  mkdirSync(screenshots, { recursive: true });
  report('opening');
  const context = await chromium.launchPersistentContext(path.resolve('chromium-login-profile'), {
    channel: 'chromium', headless: false, viewport: null,
    args: ['--ozone-platform=wayland'], timeout: 16000,
  });
  try {
    const page = context.pages()[0] || await context.newPage();
    await page.goto(search, { waitUntil: 'domcontentloaded', timeout: 16000 });
    const sent = {};
    let missingSince = null;
    let triedLoginEntry = false;
    let lastState = 'opening';
    const setState = (state, props) => {
      lastState = state;
      report(state, props);
    };
    const deadline = Date.now() + 390000;
    while (Date.now() < deadline) {
      if (existsSync(refreshRequest)) {
        unlinkSync(refreshRequest);
        await page.reload({ waitUntil: 'domcontentloaded', timeout: 14000 }).catch(() => {});
      }
      const frames = (await Promise.all(page.frames().map(readFrame))).filter(Boolean);
      const challenge = frames.find(frame => frame.kind === 'verification' && frame.node && !frame.expired)
        ?? frames.find(frame => frame.kind === 'login' && frame.node && !frame.expired);
      if (challenge) {
        missingSince = null;
        const png = await challenge.node.screenshot({ timeout: 3000 }).catch(() => null);
        if (png) {
          const digest = createHash('sha256').update(png).digest('hex');
          if (sent[challenge.kind] !== digest) {
            const box = await challenge.node.boundingBox().catch(() => null);
            if (box) {
              const file = path.join(screenshots, `goofish-relogin-${challenge.kind}-${testId}-${Date.now()}.png`);
              const panel = await page.screenshot({ timeout: 4500, scale: 'css' });
              writeFileSync(file, panel, { mode: 0o600 });
              sent[challenge.kind] = digest;
              setState(challenge.kind + '_qr', { file, box });
            }
          }
        }
      } else if (frames.some(frame => frame.expired)) {
        missingSince = null;
        if (lastState !== 'qr_expired') setState('qr_expired');
      } else if (frames.length === 0) {
        const total = await checkResults(page);
        const mainText = await page.locator('body').innerText({ timeout: 1100 }).catch(() => '');
        if (sent.login || sent.verification) missingSince ??= Date.now();
        if (total > 0 || (missingSince && Date.now() - missingSince > 6000 && !verificationPrompt.test(mainText))) {
          const result = await verifyOrders(page);
          if (result.confirmedAt) {
            setState('confirmed', { ...result, verificationQRPublished: Boolean(sent.verification) });
            return;
          }
          if (!['FAIL_SYS_SESSION_EXPIRED', 'FAIL_SYS_LOGIN_REQUIRED'].includes(result.orderCode)) {
            setState('unconfirmed', result);
            process.exitCode = 22;
            return;
          }
          await page.goto(search, {waitUntil:'domcontentloaded', timeout:16000}).catch(() => {});
          missingSince = null;
        } else if (!sent.login && !triedLoginEntry && /请先登录|立即登录/.test(mainText)) {
          triedLoginEntry = true;
          await page.getByText(/^(立即登录|登录)$/).filter({visible:true}).first().click({timeout:2000}).catch(() => {});
        }
      }
      await pause(1100);
    }
    setState('timed_out', { loginQRPublished: Boolean(sent.login), verificationQRPublished: Boolean(sent.verification) });
    process.exitCode = 22;
  } finally {
    await context.close();
  }
}

main().catch(error => {
  report('error', { error: error.name });
  process.exitCode = 1;
});
