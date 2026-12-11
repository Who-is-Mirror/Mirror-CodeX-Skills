const { setTimeout: pause } = require('node:timers/promises');

function operation(url) {
  const parsed = new URL(url);
  return (parsed.searchParams.get('api') ?? parsed.pathname.match(/\bmtop\.[a-z.]+/i)?.[0] ?? '').toLowerCase();
}

// Bind requests when they start. Late responses cannot be attributed to a
// different item merely because it is open when the response arrives.
function waitForOperation(page, name, documentUrl, timeout = 9500) {
  const deadline = Date.now() + timeout;
  const requests = new WeakSet();
  const match = typeof name === 'string' ? operationName => operationName === name : name;
  const onRequest = request => {
    const url = new URL(request.url());
    if (!/(^|\.)goofish\.com$/.test(url.hostname) || !match(operation(url.href))) return;
    try {
      const frame = request.frame();
      if (frame === page.mainFrame() && frame.url().split('#')[0] === documentUrl.split('#')[0]) {
        requests.add(request);
      }
    } catch {
      // Detached frames and service workers cannot identify the item.
    }
  };
  page.on('request', onRequest);
  return page.waitForResponse(response => requests.has(response.request()), {timeout})
    .then(async response => {
      const http = response.status();
      const retryAfter = response.headers()['retry-after'];
      if (http === 429) return {http, retryAfter, code:null};
      const body = await Promise.race([response.text(),pause(Math.max(0,deadline-Date.now()),null,{ref:false})]);
      if (body == null) return null;
      const code = body.match(/\b(SUCCESS|FAIL_[A-Z0-9_]+|RGV587_ERROR)::/)?.[1] ?? null;
      if (!code) return null;
      const start = body.indexOf('{');
      const end = body.lastIndexOf('}');
      const payload = start >= 0 ? JSON.parse(body.slice(start,end+1)) : {};
      return {code,data:payload.data,http,retryAfter};
    })
    .catch(() => null)
    .finally(() => page.off('request', onRequest));
}

function detailListing(data) {
  const item = data?.itemDO ?? data?.item ?? {};
  const seller = data?.sellerDO ?? data?.seller ?? {};
  const offerFields = new Set(['title','desc','description','itemStatus','itemStatusStr','status','soldStatus',
    'soldPrice','price','currentPrice','priceText','priceUnit','defaultPrice','originalPrice','pcSupportTrade',
    'quantity','stock','sold','tradeType','transportFee','postFee','freeShip','skuList','deliveryType']);
  const listing = Object.fromEntries(Object.entries(item).filter(([key,value]) =>
    offerFields.has(key) && ['string','number','boolean'].includes(typeof value)));
  listing.itemKeys = Object.keys(item).filter(key => /price|spec|sku|desc|status|quantity|state|stock|trade/i.test(key));
  listing.sellerType = Object.fromEntries(Object.entries(seller).filter(([key,value]) =>
    /sellerType|userType|accountType|shopType|businessType|isEnterprise|isMerchant/i.test(key)
    && ['string','number','boolean'].includes(typeof value)));
  listing.gallery = (Array.isArray(item.imageInfos) ? item.imageInfos : [])
    .map(image => image.url || image.picUrl || image.imageUrl).filter(Boolean);
  return listing;
}

module.exports = {operation,waitForOperation,detailListing};
