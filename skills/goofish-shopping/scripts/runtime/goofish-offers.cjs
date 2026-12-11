const { chromium } = require(process.env.GOOFISH_PLAYWRIGHT_PATH);
const { setTimeout: pause } = require('node:timers/promises');
const path = require('node:path');
const { logPriceEvent: describe } = require('./price-history.cjs');
const { operation, waitForOperation, detailListing } = require('./goofish-response.cjs');
const { createSearchPacing, readRestriction, SEARCH_INTERVAL_MS } = require('./goofish-search-pacing.cjs');

const origin = 'https://www.goofish.com';
const mainSearch = 'mtop.taobao.idlemtopsearch.pc.search';
const isDetail = name => /mtop\..*(?:item\.detail|detail\.item|\.pc\.detail)$/.test(name);
const directItems = process.argv.slice(2).filter(id => /^\d+$/.test(id));
const regionalOnly = process.argv.includes('--regional');
const followRelated = process.argv.includes('--related');
const includeBusiness = process.argv.includes('--include-business');
const pageLimit = process.argv.includes('--all-pages')
  ? Infinity : Number(process.argv.find(arg => arg.startsWith('--pages='))?.slice('--pages='.length));
const extraKeywords = process.argv.slice(2).filter(arg => arg.startsWith('--keyword='))
  .map(arg => arg.slice('--keyword='.length));

function isMainSearch(message) {
  const url = new URL(message.url());
  return /(^|\.)goofish\.com$/.test(url.hostname) && operation(url.href) === mainSearch;
}

async function waitForSearch(page, invoke, pacing) {
  const expected = page.waitForResponse(isMainSearch, {timeout: 8000 + SEARCH_INTERVAL_MS}).catch(() => null);
  await invoke();
  const response = await expected;
  const body = response ? await response.text().catch(() => '') : '';
  const code = body.match(/\b(SUCCESS|FAIL_[A-Z0-9_]+|RGV587_ERROR)::/)?.[1] ?? null;
  const http = response?.status() ?? null;
  const restriction = readRestriction(pacing,{http,code,retryAfter:response?.headers()['retry-after']});
  if (restriction) {
    const error = new Error(http === 429 ? 'SEARCH_HTTP_429' : code ?? restriction.reason);
    error.retryAt = restriction.retryAt;
    error.http = http;
    throw error;
  }
  await pause(650);
  const request = response?.request();
  const query = request ? new URL(request.url()).searchParams : new URLSearchParams();
  const post = new URLSearchParams(request?.postData() || '');
  let filters = {};
  let shenzhenTag = false;
  try {
    const body = JSON.parse(query.get('data') || post.get('data') || '{}');
    filters = Object.fromEntries(Object.entries(body).filter(([key]) =>
      /^(filter|filterValue|propValueStr|personal|personalOnly|publishType|division|area|city|searchFilter|pageNumber|pageSize)$/i.test(key)));
    const filterData = JSON.stringify(body, (key, value) => /^(q|kw|query|keyword|searchKeyword|searchText)$/i.test(key) ? undefined : value);
    shenzhenTag = /深圳|%E6%B7%B1%E5%9C%B3|440300/i.test(filterData);
  } catch {}
  return { code, http, shenzhenTag, filters };
}

async function readSearch(page) {
  return page.evaluate(() => {
    const lines = document.body.innerText.split('\n').map(line => line.trim()).filter(Boolean);
    const recommendation = Array.from(document.querySelectorAll('p,span,div')).find(element =>
      element.children.length === 0 && element.textContent.trim() === '猜你喜欢' && element.getClientRects().length);
    const visibleItemLinks = [...document.querySelectorAll('a[href*="/item?"]')].filter(link => link.getClientRects().length);
    const listingLines = new Map();
    const cards = visibleItemLinks.flatMap(link => {
      const parts = link.innerText.split('\n').map(line => line.trim()).filter(Boolean);
      for (const line of parts) listingLines.set(line, (listingLines.get(line) ?? 0) + 1);
      if (recommendation?.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING) return [];
      const href = new URL(link.href);
      const id = href.searchParams.get('id');
      const priceIndex = parts.indexOf('¥');
      const price = priceIndex > 0 ? parts[priceIndex + 1] + (/^\.\d+$/.test(parts[priceIndex + 2] || '') ? parts[priceIndex + 2] : '') : null;
      return id && parts.length ? [{id, url:href.href, title:parts[0], price}] : [];
    });
    const pageLines = lines.filter(line => {
      const occurrences = listingLines.get(line);
      if (!occurrences) return true;
      listingLines.set(line, occurrences - 1);
      return false;
    });
    const controls = [...document.querySelectorAll('button')].filter(node => node.getClientRects().length)
      .map(node => ({text:node.textContent.trim(), label:node.getAttribute('aria-label'), disabled:node.disabled}));
    const currentPage = pageLines.find(line => /^\d+\/\d+$/.test(line)) ?? null;
    return {empty:pageLines.some(line => /小闲鱼没有找到|减少筛选内容/.test(line)),
      login:pageLines.some(line => /请先登录，再继续使用|需要登录/.test(line)),
      challenge:pageLines.some(line => /非法访问|滑动验证|请完成安全验证/.test(line)),
      currentPage, controls, cards};
  });
}

async function enablePersonal(page, baseline, requestSearch) {
  const option = page.getByText('个人闲置',{exact:true}).filter({visible:true}).first();
  await option.waitFor({timeout:4500});
  const state = () => option.evaluate(element => {
    const checkbox = element.closest('label,[role="checkbox"],[class*="search-checkbox-item-container"]') ?? element.parentElement;
    return {elementClass:element.className, containerClass:checkbox?.className,
      childClasses:[...checkbox.querySelectorAll('[class]')].slice(0,6).map(node=>node.getAttribute('class')),
      checked:checkbox?.querySelector('input')?.checked ?? checkbox?.getAttribute('aria-checked')};
  });
  const selected = snapshot => snapshot.checked === true || snapshot.checked === 'true'
    || [snapshot.containerClass,...snapshot.childClasses].some(name =>
      /(?:^|\s)(?:search-checkbox-(?:item-)?)?(?:active|checked|selected)--/.test(name ?? ''));
  const before = await state();
  const alreadyChecked = selected(before) || JSON.stringify(baseline.filters).includes('filterPersonal');
  const result = alreadyChecked ? baseline : await requestSearch(() => option.click({timeout:3500}));
  const after = await state();
  const personalConfirmed = selected(after) || JSON.stringify(result.filters).includes('filterPersonal');
  if (!personalConfirmed) throw new Error('SEARCH_PERSONAL_FILTER_UNCONFIRMED');
  return {before, after, ...result};
}

async function chooseShenzhen(page, requestSearch) {
  const trigger = page.getByText('区域',{exact:true}).filter({visible:true}).first();
  await trigger.click({timeout:3500});
  const area = page.locator('[class*="areaWrap"]:visible').first();
  await area.waitFor({timeout:4000});
  const columns = area.locator(':scope > div');
  await columns.nth(0).getByText(/^广东省?$/).filter({visible:true}).first().click({timeout:3500});
  await columns.nth(1).getByText(/^深圳市?$/).filter({visible:true}).first().click({timeout:3500});
  const popover = page.locator('div.ant-popover:visible').filter({has:area}).last();
  const submit = popover.getByText(/查看\s*(?:\d+\+?|全部)\s*件宝贝/).filter({visible:true}).last();
  const caption = await submit.innerText({timeout:5000});
  if (/查看\s*0\s*件/.test(caption) && !await submit.isEnabled()) return {caption, zero:true};
  return {caption, ...await requestSearch(() => submit.click({timeout:3500}))};
}

async function takePages(page, scope, result, maxPages, requestSearch) {
  let pagesRead = 0;
  for (;;) {
    const state = await readSearch(page);
    if (state.login || state.challenge) throw new Error(state.login ? 'SEARCH_LOGIN_REQUIRED' : 'SEARCH_VERIFICATION_REQUIRED');
    if (result.code !== 'SUCCESS' || scope.region === '广东·深圳' && !result.shenzhenTag) {
      throw new Error('SEARCH_RESULT_SCOPE_UNCONFIRMED');
    }
    const pageNumber = Number(result.filters?.pageNumber);
    const [current, last] = state.currentPage?.split('/').map(Number) ?? [];
    if (state.currentPage && (current !== pagesRead + 1 || current > last || pageNumber && current !== pageNumber)) {
      describe({stage:'pagination_stopped',scope,currentPage:state.currentPage,pagesRead,reason:'page_sequence_unconfirmed'});
      return;
    }
    describe({stage:'search_results',scope,...result,...state});
    pagesRead += 1;
    if (pagesRead === 1 && state.empty && !state.cards.length) {
      describe({stage:'search_complete',scope,currentPage:state.currentPage,pagesRead,empty:true});
      return;
    }
    if (!state.currentPage || state.empty || !state.cards.length) {
      describe({stage:'pagination_stopped',scope,currentPage:state.currentPage,pagesRead,reason:'page_unconfirmed'});
      return;
    }
    if (current === last) {
      describe({stage:'search_complete',scope,currentPage:state.currentPage,pagesRead});
      return;
    }
    if (current >= maxPages) {
      describe({stage:'pagination_limit',scope,currentPage:state.currentPage,pagesRead});
      return;
    }
    const pageMark = page.getByText(state.currentPage,{exact:true}).filter({visible:true}).first();
    const pager = pageMark.locator('xpath=../..');
    const next = pager.locator('button').last();
    if (!await next.isEnabled({timeout:2000})) {
      describe({stage:'pagination_stopped',scope,currentPage:state.currentPage,pagesRead,reason:'next_page_disabled'});
      return;
    }
    result = await requestSearch(() => next.click({timeout:3500}));
  }
}

async function search(page, term, selectRegion, requestSearch) {
  const url = new URL('/search', origin);
  url.searchParams.set('q', term);
  const baseline = await requestSearch(() => page.goto(url.href, {waitUntil:'domcontentloaded',timeout:13000}));
  if (baseline.code !== 'SUCCESS') throw new Error('SEARCH_RESULT_UNCONFIRMED');
  const filter = includeBusiness ? baseline : await enablePersonal(page, baseline, requestSearch);
  if (filter.code !== 'SUCCESS') throw new Error('SEARCH_RESULT_SCOPE_UNCONFIRMED');
  describe({stage:'personal_filter',term,baseline,filter,personal:!includeBusiness});
  const scope = {term,region:selectRegion ? '广东·深圳' : '不限区域',personal:!includeBusiness};
  let result = filter;
  if (selectRegion) {
    result = await chooseShenzhen(page, requestSearch);
    describe({stage:'city_filter',term,city:result});
    if (result.zero) {
      describe({stage:'search_complete',scope,pagesRead:0,empty:true});
      return;
    }
  }
  await takePages(page,scope,result,pageLimit || (selectRegion ? 10 : 6),requestSearch);
}

async function readDetail(page,id,pacing) {
  const url = new URL('/item',origin);
  url.searchParams.set('id',id);
  const detail = waitForOperation(page,isDetail,url.href,9500 + SEARCH_INTERVAL_MS);
  const doc = await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:13000}).catch(() => null);
  const response = await detail;
  const data = response?.data ?? {};
  const item = data.itemDO ?? data.item ?? {};
  const mismatch = item.itemId != null && String(item.itemId) !== id;
  const code = mismatch ? null : response?.code ?? null;
  const listing = code === 'SUCCESS' ? detailListing(data) : {};
  await pause(800);
  const view = await page.evaluate(() => {
    const lines = document.body.innerText.split('\n').map(line=>line.trim()).filter(Boolean);
    const cutoff = lines.findIndex(line => /^(猜你喜欢|相关推荐|你可能还喜欢|相似宝贝)$/.test(line));
    const head = lines.slice(0,cutoff >= 0 ? cutoff : 110);
    const price = head.findIndex(line=>line==='¥');
    const descriptions = [...document.querySelectorAll('[class*="item-description"],[class*="itemDesc"],[class*="description--"]')]
      .filter(el=>el.getClientRects().length).map(el=>el.innerText.trim()).filter(Boolean);
    const optionText = [...document.querySelectorAll('[class*="skuList--"],[class*="headSkuInfo--"]')]
      .filter(el=>el.getClientRects().length).map(el=>el.innerText.trim()).filter(Boolean);
    const related = [...document.querySelectorAll('a[href*="/item?"]')].flatMap(link => {
      const title = link.innerText.trim().split('\n')[0];
      const id = new URL(link.href).searchParams.get('id');
      return id && title && link.getClientRects().length ? [{id,title}] : [];
    });
    return {title:document.title, sold:head.some(line=>/^(宝贝已下架|已卖出|已售出|宝贝被删掉|商品已卖出|商品已下架)$/.test(line)),
      available:head.some(line=>/^(立即购买|我想要|加入购物车)$/.test(line)),
      login:head.some(line=>/请先登录，再继续使用|需要登录/.test(line)),
      challenge:head.some(line=>/非法访问|滑动验证|请完成安全验证/.test(line)),
      prices:price>=0 ? head.slice(price,price+5) : [],
      descriptions:[...new Set(descriptions)],optionText,related,
      lines:head.filter(line=>/[¥￥]|元|规格|型号|配件|成色|磨损|邮费|运费|包邮|到付|自提|发货|套餐|代金券|营业执照|企业|个人闲置|门店|期限|有效|限制|核销|领取|预订|预约|通用|转让|立即购买|已卖|请先登录/i.test(line)).slice(0,50)};
  });
  if (mismatch) throw new Error('DETAIL_ITEM_MISMATCH');
  describe({stage:'detail',id,url:url.href,http:doc?.status(),code,listing,...view});
  const restriction = readRestriction(pacing,response,doc,view);
  if (restriction) {
    describe({stage:'detail_interrupted',id,...restriction});
    throw new Error('DETAIL_ACCESS_INTERRUPTED');
  }
  return view.related;
}

async function main() {
  if (process.argv.slice(2).some(arg => !arg.startsWith('--') && !/^\d+$/.test(arg))) {
    throw new Error('商品 ID 需要数字');
  }
  if (!directItems.length && (!extraKeywords.length || extraKeywords.some(term => !term.trim()))) {
    throw new Error('需要输入商品 ID 或非空关键词');
  }
  const pacing = createSearchPacing(path.resolve('data/search-pacing.json'));
  const retryAt = pacing.retryAt();
  if (retryAt) {
    describe({stage:directItems.length ? 'detail_deferred' : 'search_deferred',reason:'SEARCH_COOLDOWN',retryAt});
    process.exitCode = 1;
    return;
  }
  const context = await chromium.launchPersistentContext(path.resolve('chromium-login-profile'),{
    channel:'chromium',headless:false,viewport:null,args:['--ozone-platform=wayland'],timeout:16000,
  });
  try {
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      const endpoint = url.pathname + ' ' + (url.searchParams.get('api') ?? '');
      if (/(^|\.)alipay\.com$/.test(url.hostname)
        || /(?:trade|order|pay)[.\/-](?:create|cancel|close|submit|confirm|update|modify|dopay)/i.test(endpoint)
        || /^\/(?:create-order|cashier)(?:\/|$)/.test(url.pathname)) return route.abort();
      const searchRequest = isMainSearch(route.request());
      const detailRequest = /(^|\.)goofish\.com$/.test(url.hostname) && isDetail(operation(url.href));
      if (searchRequest || detailRequest) {
        const timing = await pacing.dispatch(() => route.continue());
        if (!timing) return route.abort();
        describe({stage:searchRequest ? 'search_request' : 'detail_request',...timing});
        return;
      }
      return route.continue();
    });
    const page = context.pages()[0] ?? await context.newPage();
    if (directItems.length) {
      const relatedIds = new Set();
      for (const id of [...new Set(directItems)]) {
        const suggestions = await readDetail(page,id,pacing);
        for (const item of suggestions) if (!directItems.includes(item.id)) relatedIds.add(item.id);
      }
      if (followRelated) {
        describe({stage:'related_candidates',ids:[...relatedIds]});
        for (const id of relatedIds) await readDetail(page,id,pacing);
      }
      return;
    }
    const scopes = extraKeywords.map((term,index) => [term, process.argv.includes('--shenzhen')
      || regionalOnly || index === 0 && process.argv.includes('--region-first')]);
    const requestSearch = invoke => waitForSearch(page, invoke, pacing);
    for (const [term,region] of regionalOnly ? scopes.slice(0,1) : scopes) {
      try {
        await search(page,term,region,requestSearch);
      } catch(error) {
        const retryAt = error.retryAt ?? (error.message === 'SEARCH_VERIFICATION_REQUIRED' ? pacing.suspend() : undefined);
        describe({stage:'search_interrupted',term,error:error.message.split('\n')[0],http:error.http,retryAt});
        process.exitCode = 1;
        if (retryAt || /LOGIN_REQUIRED|FAIL_SYS_SESSION_EXPIRED/.test(error.message)) break;
      }
    }
  } finally {
    await context.close();
  }
}

main().catch(error=>{describe({stage:'error', error:error.message.split('\n')[0]});process.exitCode=1;});
