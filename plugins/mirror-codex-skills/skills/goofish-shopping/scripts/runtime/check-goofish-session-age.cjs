const { chromium } = require(process.env.GOOFISH_PLAYWRIGHT_PATH);
const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');

function host(url) {
  const u = new URL(url);
  return { host:u.hostname, path:u.pathname };
}

function operation(url) {
  const u = new URL(url);
  return (u.pathname.match(/\b(mtop\.[a-z.]+)/i)?.[1] || u.searchParams.get('api') || '').toLowerCase();
}

function responseSummary(body) {
  const found = [...body.matchAll(/\b(FAIL_SYS_[A-Z0-9_]+|FAIL_BIZ_[A-Z0-9_]+|RGV587_ERROR|SUCCESS)(?=::|"|\\")/g)].map(x=>x[1]);
  return [...new Set(found)].slice(0,8);
}

async function run() {
  const ordersOnly = process.argv.includes('--orders-only');
  const context = await chromium.launchPersistentContext(path.resolve('chromium-login-profile'), {
    channel:'chromium',headless:false,args:['--ozone-platform=wayland'],serviceWorkers:'block',timeout:14000,
  });
  try {
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      const name = operation(url.href);
      const transactionalMutation = /(?:order|trade|pay)[.\/-](?:create|confirm|cancel|close|submit|update|modify|dopay)/.test(name)
        || /(^|\.)alipay\.com$/.test(url.hostname);
      return transactionalMutation ? route.abort() : route.continue();
    });
    const page = context.pages()[0] || await context.newPage();
    const observed = [];
    const pending = new Set();
    let phase = 'orders';
    page.on('response', response => {
      const name = operation(response.url());
      if (!/mtop\..*(bought\.list|login|user\.getusersimple|session|search)/.test(name)) return;
      const scope = phase;
      const job = (async () => {
        const body = await response.text().catch(()=>'');
        const cookies = (await response.request().headerValue('cookie').catch(()=>'')) || '';
        const names = new Set(cookies.split(';').map(c=>c.split('=')[0].trim()));
        observed.push({phase:scope,operation:name,status:response.status(),codes:responseSummary(body),
          sessionCookieSent:names.has('cookie2'),signingCookieSent:names.has('_m_h5_tk'),
          verificationHint:/安全验证|_____tmd_____\/punish|FAIL_SYS_USER_VALIDATE/.test(body),
          sessionExpiredHint:/登录失效|请先登录|FAIL_SYS_SESSION_EXPIRED|FAIL_SYS_LOGIN_REQUIRED|SESSION_EXPIRED/i.test(body)});
      })();
      pending.add(job);
      job.finally(()=>pending.delete(job));
    });
    const orders = page.waitForResponse(r=>operation(r.url())==='mtop.idle.web.trade.bought.list',{timeout:8500}).catch(()=>null);
    const orderDoc=await page.goto('https://www.goofish.com/bought',{waitUntil:'domcontentloaded',timeout:11000}).catch(()=>null);
    if (ordersOnly) {
      await orders;
    } else {
      await Promise.race([orders,page.getByText(/请先登录|请登录后|未登录|扫码登录|非法访问/).filter({visible:true}).first().waitFor({timeout:7000}).catch(()=>null)]);
    }
    await pause(1000);
    const orderPage = await page.evaluate(()=>{
      const text=document.body?.innerText||'';
      return {ordersTitle:/我买到的|全部订单|待付款/.test(text),
        loginPrompt:/请先登录|请登录后|未登录|扫码登录|登录后查看更多/.test(text),
        securityPrompt:/非法访问|请完成验证|安全验证|滑动验证/.test(text)};
    }).catch(()=>({}));
    await Promise.race([Promise.allSettled([...pending]),pause(750)]);
    const responses = observed.filter(row => row.phase === 'orders');
    const orderResponses = responses.filter(row => row.operation === 'mtop.idle.web.trade.bought.list');
    const codes = orderResponses.flatMap(row => row.codes);
    const sessionStatus = orderPage.securityPrompt || orderResponses.some(row => row.verificationHint)
      || codes.some(code => /USER_VALIDATE|RGV587|RGV_/.test(code)) ? 'verification_required'
      : codes.includes('SUCCESS') ? 'valid'
      : orderPage.loginPrompt || orderResponses.some(row => row.sessionExpiredHint) ? 'expired' : 'unknown';
    console.log(JSON.stringify({phase:'orders',checkedAt:new Date().toISOString(),...host(page.url()),documentStatus:orderDoc?.status(),...orderPage,
      sessionStatus,responses}));
    if (ordersOnly) return;

    phase = 'search';
    const searchDoc=await page.goto('https://www.goofish.com/search?q=Switch%20OLED',{waitUntil:'domcontentloaded',timeout:10500}).catch(()=>null);
    await pause(3400);
    const searchPage = await page.evaluate(()=>{
      const text=document.body?.innerText||'';
      const results=[...document.querySelectorAll('a[href*="/item?"]')].filter(a=>/switch|任天堂|oled/i.test(a.innerText));
      return {matchingItemLinks:results.length,loginPrompt:/请先登录|请登录后|扫码登录/.test(text),
        securityPrompt:/非法访问|请完成验证|安全验证|滑动验证/.test(text)};
    }).catch(()=>({}));
    await Promise.race([Promise.allSettled([...pending]),pause(750)]);
    console.log(JSON.stringify({phase:'search',checkedAt:new Date().toISOString(),...host(page.url()),documentStatus:searchDoc?.status(),...searchPage,
      responses:observed.filter(r=>r.phase==='search')}));
  } finally {
    await context.close();
  }
}
run().catch(error=>{console.log(JSON.stringify({error:error.name}));process.exitCode=1;});
