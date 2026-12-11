const path = require('node:path');
const { setTimeout: pause } = require('node:timers/promises');
const { logPriceEvent: log, toCents, isPlaceholder } = require('./price-history.cjs');
const { operation,waitForOperation,detailListing } = require('./goofish-response.cjs');
const { createSearchPacing,readRestriction,SEARCH_INTERVAL_MS } = require('./goofish-search-pacing.cjs');

const origin = 'https://www.goofish.com';
const detailOperation = 'mtop.taobao.idle.pc.detail';
const renderOperation = 'mtop.taobao.idle.trade.order.render';
const ids = [...new Set(process.argv.slice(2).filter(id => /^\d+$/.test(id)))];
const checkQuantity = process.argv.includes('--quantity');
const withDetails = process.argv.includes('--with-details');

function detailLabels(data) {
  const skus = data?.itemDO?.skuList ?? data?.itemDO?.idleItemSkuList ?? [];
  return new Map(skus.map(sku => [String(sku.skuId), (sku.propertyList ?? [])
    .map(property => property.actualValueText || property.valueText)
    .filter(Boolean).join(' / ')]));
}

function renderedOptions(data, labels) {
  const component = data?.components?.find(entry => entry.data?.skuInfoDetails)?.data;
  if (!component) return null;
  const selected = String(component.selectedSkuData?.skuId ?? '');
  const displayLabels = new Map((component.specificationInfoList ?? [])
    .flatMap(group => group.specificationList ?? [])
    .map(option => [String(option.id), option.value]));
  return Object.entries(component.skuInfoDetails).map(([key, sku]) => {
    const label = labels.get(String(sku.skuId)) || displayLabels.get(key) || null;
    const quantity = sku.quantity == null || sku.quantity === '' ? null : Number(sku.quantity);
    return {
      skuId: String(sku.skuId ?? key),
      label,
      price: /^\d+(?:\.\d{1,2})?$/.test(String(sku.skuPrice)) ? Number(sku.skuPrice) : null,
      selected: String(sku.skuId) === selected,
      soldOut: sku.soldOut === true || sku.soldOut === 'true' || quantity === 0,
      placeholder: isPlaceholder(label),
    };
  });
}

async function readPage(page) {
  return page.evaluate(() => {
    const lines = document.body.innerText.split('\n').map(line => line.trim()).filter(Boolean);
    const feeLabel = /^(?:商品金额|商品总价|商品小计|运费|配送费|实付款|应付金额|实付金额|合计|优惠后|券后)(?:\s*[:：]\s*|\s+|$)/;
    const numeric = /^(?:[¥￥]\s*)?\d+(?:\.\d{1,2})?(?:\s*元)?$/;
    const amounts = lines.flatMap((line,index) => {
      if (!feeLabel.test(line)) return [];
      const chunks = [line];
      let next = index + 1;
      if (/^[¥￥]$/.test(lines[next] || '')) chunks.push(lines[next++]);
      if (numeric.test(lines[next] || '') || /^(免运费|包邮)$/.test(lines[next] || '')) chunks.push(lines[next]);
      return [chunks.join(' ')];
    });
    const isVisible = element => Boolean(element.getClientRects().length && getComputedStyle(element).visibility !== 'hidden');
    const optionGroups = [...document.querySelectorAll('[class*="skuList--"],[class*="headSkuInfo--"],[class*="skuTitle--"]')]
      .filter(isVisible).map(element => element.innerText.trim()).filter(Boolean);
    const controls = [...document.querySelectorAll('button,[role="radio"],[role="combobox"],select')]
      .filter(isVisible).map(element => ({
        label:element.getAttribute('aria-label') || element.innerText.trim(),
        disabled:element.disabled || element.getAttribute('aria-disabled') === 'true',
      })).filter(control => control.label && /立即购买|付款|确认|应付|数量|面额|套餐|规格|配送/.test(control.label));
    const hasSafeLabel = /^(?:立即购买|确认购买|提交订单|确认订单|去付款|付款|立即支付|确认支付|包邮卖|无需物流|托管快递|选择规格|请选择规格|购买数量|数量|规格|面额|套餐|收货地址|价格|无法交易)$/;
    const safeStatus = /(?:联络|和卖家聊聊|宝贝被删掉|已卖出|已下架|非法访问|安全验证|滑动验证|请先登录|登录后|不支持网页|已售罄|请在闲鱼.*购买|扫码.{0,9}购买|无法购买|暂不可购买|存在风险)/;
    const previewAmounts = location.pathname === '/create-order'
      ? [...new Set(lines.filter(line => /^\s*[¥￥]\s*\d+(?:\.\d+)?\s*$/.test(line)))].slice(0,10) : [];
    const discountLines = location.pathname === '/create-order' ? lines.flatMap((line,index) => {
      if (line.length > 70 || !/(优惠|红包|鱼币|抵扣|立减|减免|折扣|降价|补贴)/.test(line)) return [];
      const next = lines[index+1] || '';
      return [line + (/^(?:[-−]\s*)?[¥￥]?\s*\d+(?:\.\d{1,2})?(?:\s*元)?$/.test(next) ? ' ' + next : '')];
    }) : [];
    const quantityLabel = [...document.querySelectorAll('span,label,div')].find(element =>
      element.children.length === 0 && element.textContent.trim() === '购买数量' && isVisible(element));
    const quantity = quantityLabel ? [...quantityLabel.parentElement.querySelectorAll('input,button,[role="button"],[class*="quantity"]')]
      .filter(isVisible).map(element=>({
        kind:element.tagName,
        value:element.getAttribute('value') ?? null,
        min:element.getAttribute('min'), max:element.getAttribute('max'),
        disabled:element.disabled || element.getAttribute('aria-disabled') === 'true' || /disabled/i.test(element.className),
        text:(element.innerText || '').replace(/\s+/g,'').slice(0,16),
      })) : [];
    const recommendation = lines.findIndex(line => /^(猜你喜欢|相关推荐|你可能还喜欢|相似宝贝)$/.test(line));
    const itemLines = recommendation < 0 ? lines : lines.slice(0,recommendation);
    const unavailable = itemLines.find(line => /^(宝贝已下架|已下架|已卖出|已售出|宝贝被删掉|商品已卖出|商品已下架|宝贝已售罄)$/.test(line));
    return {path:location.pathname, optionGroups:[...new Set(optionGroups)], amounts:[...new Set(amounts)],
      previewAmounts, discountLines, quantity, unavailable, controls, labels:[...new Set(lines.filter(line=>hasSafeLabel.test(line)))],
      hints:[...new Set(lines.filter(line=>line.length < 95 && safeStatus.test(line)))].slice(0,12)};
  });
}

function readFixedPrice(item, view) {
  if (!item || [item.skuList, item.idleItemSkuList].some(list => list && (!Array.isArray(list) || list.length))
    || view.optionGroups.length || view.discountLines.length
    || isPlaceholder(item.title) || /仅供咨询|只供咨询|勿直接拍|请勿直接拍|改价专拍|防下架|以.{0,8}(?:报价|咨询价)为准/.test(item.desc ?? '')) return null;
  const quantity = view.quantity.find(control => control.kind === 'INPUT')?.value;
  if (quantity != null && quantity !== '1') return null;
  const subtotal = view.amounts.map(line => line.match(/^(?:商品总价|商品小计|商品金额)\s*[:：]?\s*[¥￥]\s*(\d+(?:\.\d{1,2})?)$/)).find(Boolean);
  if (subtotal) return {label:'单一规格', price:subtotal[1]};
  const total = view.amounts.map(line => line.match(/^合计\s*[:：]?\s*[¥￥]\s*(\d+(?:\.\d{1,2})?)$/)).find(Boolean);
  if (!total) return null;
  const shipping = view.amounts.map(line => line.match(/^(?:运费|配送费)\s*[:：]?\s*(?:[¥￥]\s*(\d+(?:\.\d{1,2})?)|免运费|包邮)$/)).filter(Boolean);
  if (shipping.length !== 1) return null;
  const shippingCents = toCents(shipping[0][1] ?? 0);
  if (shippingCents === 0) return {label:'单一规格',price:total[1]};
  const merchandiseCents = toCents(item.soldPrice);
  // A freight-inclusive total proves the item price only when the components reconcile.
  if (quantity !== '1' || merchandiseCents === null || toCents(total[1]) !== merchandiseCents+shippingCents) return null;
  return {label:'单一规格',price:(merchandiseCents/100).toFixed(2),previewShipping:shippingCents/100};
}

function interrupted(pacing,id,phase,response,document,view) {
  const restriction = readRestriction(pacing,response,document,{
    login:view?.hints.some(hint=>/请先登录/.test(hint)),
    challenge:view?.hints.some(hint=>/非法访问|安全验证|滑动验证/.test(hint)),
  });
  if (!restriction) return false;
  log({stage:'purchase_interrupted',id,phase,...restriction});
  return true;
}

async function checkItem(page,id,pacing) {
  const url = new URL('/item',origin);
  url.searchParams.set('id',id);
  const detail = waitForOperation(page, detailOperation, url.href,9500 + SEARCH_INTERVAL_MS);
  const detailDocument = await page.goto(url.href,{waitUntil:'domcontentloaded',timeout:11500});
  if (interrupted(pacing,id,'detail',null,detailDocument)) return false;
  const buy = page.getByText('立即购买',{exact:true}).filter({visible:true}).first();
  const [itemResponse,visible] = await Promise.all([detail,
    buy.waitFor({timeout:5500 + SEARCH_INTERVAL_MS}).then(()=>true,()=>false)]);
  const item = itemResponse?.data?.itemDO;
  const currentItem = item?.itemId == null || String(item.itemId) === id ? item : null;
  if (interrupted(pacing,id,'detail',itemResponse,detailDocument)) return false;
  if (withDetails && currentItem && itemResponse?.code === 'SUCCESS') {
    log({stage:'detail',id,url:url.href,code:itemResponse.code,available:visible,listing:detailListing(itemResponse.data)});
  }
  if (!visible) {
    const state=await readPage(page);
    if (interrupted(pacing,id,'detail',itemResponse,detailDocument,state)) return false;
    if (!state.unavailable && state.hints.includes('已售罄')) state.unavailable = '已售罄';
    log({stage:'item_unavailable',id,...state});
    return true;
  }

  const entry = await buy.evaluate(element => {
    const anchor=element.closest('a');
    if (!anchor) return {kind:element.tagName,path:null,safe:false};
    const url = new URL(anchor.href);
    const safe = url.origin === 'https://www.goofish.com' && url.pathname === '/create-order';
    return {kind:'A',path:url.pathname,safe,href:safe ? url.href : null};
  });
  const {href, ...entryLog} = entry;
  log({stage:'purchase_entry',id,entry:entryLog});
  if (!entry.safe) {
    log({stage:'purchase_view',id,status:'unsupported_preview',matched:false,complete:false,codes:[],
      reason:entry.path === '/create-order-yhb' ? '验货宝专用购买入口' : '购买入口不提供普通网页核价'});
    return true;
  }

  const checkoutUrl = new URL(href);
  const targetId = checkoutUrl.searchParams.get('itemId') ?? checkoutUrl.searchParams.get('id');
  if (targetId && targetId !== id) throw new Error('购买入口与商品不一致');
  const render = waitForOperation(page, renderOperation, href,9500 + SEARCH_INTERVAL_MS);
  const purchaseDocument = await page.goto(href, {waitUntil:'domcontentloaded',timeout:11500});
  if (interrupted(pacing,id,'preview',null,purchaseDocument)) return false;
  const ready = page.locator('[class*="skuList--"]:visible').first().or(
    page.getByText(/实付款|确认购买|立即支付|提交订单|请先登录|非法访问|已下架|宝贝被删掉/).filter({visible:true}).first()
  ).first().waitFor({timeout:5500 + SEARCH_INTERVAL_MS}).catch(()=>{});
  const [orderResponse] = await Promise.all([render, ready]);
  const view=await readPage(page);
  if (interrupted(pacing,id,'preview',orderResponse,purchaseDocument,view)) return false;
  const codes = [orderResponse?.code].filter(Boolean);
  const purchaseOptions = orderResponse?.code === 'SUCCESS'
    ? renderedOptions(orderResponse.data, detailLabels({itemDO:currentItem})) : null;
  const matched = !view.unavailable && view.path === '/create-order'
    && codes[0] === 'SUCCESS' && Boolean(orderResponse.data);
  const fixedPrice = matched && purchaseOptions === null && itemResponse?.code === 'SUCCESS'
    ? readFixedPrice(currentItem, view) : null;
  const complete = matched && (Boolean(fixedPrice)
    || Boolean(purchaseOptions?.length && purchaseOptions.every(option => option.label && (option.price !== null || option.soldOut))));
  log({stage:'purchase_view',id,codes,purchaseOptions:matched ? purchaseOptions : null,matched,
    fixedPrice, complete, status:complete ? 'verified' : matched ? 'partial' : 'unknown',
    productLines:[currentItem?.title].filter(Boolean), ...view});
  if (!matched) return true;
  if (checkQuantity && view.path === '/create-order' && view.labels.includes('购买数量')) {
    const field=page.getByText('购买数量',{exact:true}).filter({visible:true}).first()
      .locator('xpath=..').locator('input:visible').first();
    if (await field.isEditable({timeout:1500}).catch(()=>false)) {
      await field.fill('2',{timeout:2000});
      await field.press('Tab',{timeout:2000});
      await pause(1300);
      log({stage:'quantity_preview',id,...await readPage(page)});
    } else {
      log({stage:'quantity_input_not_editable',id});
    }
  }

  const choices=page.locator('[class*="skuList--"]:visible [class*="skuItem--"]:visible');
  const count=await choices.count();
  for(let index=0; index<count; index++) {
    const control=choices.nth(index);
    const choice=await control.evaluate(node=>({
      text:node.innerText.trim(),
      disabled:/disabled|soldout|nostock/i.test(node.className) || node.getAttribute('aria-disabled') === 'true',
    }));
    if (choice.disabled || !choice.text) continue;
    const optionRender = waitForOperation(page,renderOperation,page.url(),3500 + SEARCH_INTERVAL_MS);
    await control.click({timeout:2200});
    const updated = await optionRender;
    if (interrupted(pacing,id,'option',updated,null)) return false;
    const selected = updated?.code === 'SUCCESS'
      ? renderedOptions(updated.data,detailLabels({itemDO:currentItem}))?.find(option=>option.selected) : null;
    const verified = selected?.label === choice.text;
    log({stage:'option_selected',id,index,choice:choice.text,status:verified?'verified':'unknown',
      verifiedPrice:verified ? selected.price : null});
  }
  return true;
}

async function main() {
  if (process.argv.slice(2).some(arg => !['--quantity','--with-details'].includes(arg) && !/^\d+$/.test(arg))) {
    throw new Error('商品 ID 需要数字');
  }
  if (!ids.length) throw new Error('需要输入商品 ID');
  const pacing = createSearchPacing(path.resolve('data/search-pacing.json'));
  const retryAt = pacing.retryAt();
  if (retryAt) {
    log({stage:'purchase_deferred',reason:'SEARCH_COOLDOWN',retryAt});
    process.exitCode=1;
    return;
  }
  const { chromium } = require(process.env.GOOFISH_PLAYWRIGHT_PATH);
  const context = await chromium.launchPersistentContext(path.resolve('chromium-login-profile'), {
    channel:'chromium',headless:false,args:['--ozone-platform=wayland'],serviceWorkers:'block',timeout:16000,
  });
  let renders=0;
  let blocked=0;
  try {
    await context.route('**/*',async route=>{
      const request=route.request();
      const url=new URL(request.url());
      const api=operation(url.href);
      if ((api===renderOperation || api===detailOperation) && /(^|\.)goofish\.com$/.test(url.hostname)) {
        const timing=await pacing.dispatch(()=>route.continue());
        if (!timing) return route.abort();
        if (api===renderOperation) renders++;
        log({stage:api===renderOperation ? 'preview_request' : 'detail_request',...timing});
        return;
      }
      if (/(^|\.)alipay\.com$/.test(url.hostname) || /(?:trade|order|cashier|checkout|payment|pay)/.test(api)
        || /\/(?:api|h5)\/[^?]*(?:trade|order|cashier|checkout|payment|pay)/i.test(url.pathname)
        || /^\/(?:cashier|payment|pay)(?:\/|$)/.test(url.pathname)
        || /^\/create-order(?:\/|$)/.test(url.pathname) && request.method() !== 'GET') {
        blocked++;
        return route.abort();
      }
      return route.continue();
    });
    const page=context.pages()[0] ?? await context.newPage();
    for (const id of ids) {
      const proceed=await checkItem(page,id,pacing).catch(error=>{
        log({stage:'item_error',id,error:error.name});
        return true;
      });
      if (!proceed) {
        process.exitCode=1;
        break;
      }
    }
  } finally {
    log({stage:'traffic_summary',renderRequests:renders,blockedRequests:blocked});
    await context.close();
  }
}

function run() {
  return main().catch(error=>{log({stage:'error',error:error.name});process.exitCode=1;});
}

if (require.main === module) run();
module.exports = { readFixedPrice, run };
