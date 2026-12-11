const { DatabaseSync } = require('node:sqlite');
const { mkdirSync } = require('node:fs');
const path = require('node:path');

const runtime = process.env.GOOFISH_RUNTIME || process.cwd();
const databasePath = process.env.GOOFISH_PRICE_DB || path.join(runtime, 'data', 'price-history.sqlite3');
const sources = new Set(['listing', 'specification', 'seller_quote']);

function isPlaceholder(text) {
  const label = String(text ?? '').replace(/(?:介意|完美主义者?|不能接受|外地|异地|非本地)\s*(?:的)?\s*(?:勿拍|不要拍|勿下单)/g,'');
  return /勿拍|不要拍|勿下单|不要直接拍|仅供咨询|只供咨询|咨询专拍|门店咨询\s*$|占位|改价专拍|防下架|以.{0,8}(?:报价|咨询价)为准/.test(label)
    || /^(?:咨询|补差价?|改价)(?:链接|专拍)?$/.test(label.trim());
}

function clean(value) {
  return String(value ?? '').normalize('NFKC').trim().replace(/\s+/g, '');
}

function specificationKey(label) {
  const value = clean(label);
  const voucher = value.match(/^(\d+(?:\.\d{1,2})?)(?:元)?(?:代金)?[券劵]$/);
  return voucher && toCents(voucher[1]) !== null ? ['voucher', toCents(voucher[1])] : ['label', value];
}

function sameSpecification(leftSku, leftLabel, rightSku, rightLabel) {
  if (leftSku || rightSku) return Boolean(leftSku && rightSku && String(leftSku) === String(rightSku));
  if (!clean(leftLabel) || !clean(rightLabel)) return false;
  return JSON.stringify(specificationKey(leftLabel)) === JSON.stringify(specificationKey(rightLabel));
}

function sellerEvidence(evidence) {
  if (typeof evidence !== 'string') return {reply:''};
  try {
    const parsed = JSON.parse(evidence);
    if (parsed && typeof parsed === 'object') {
      return {question:typeof parsed.question === 'string' ? parsed.question : '',
        reply:typeof parsed.reply === 'string' ? parsed.reply.trim() : ''};
    }
  } catch {
    // Older quote records store the raw reply as text.
  }
  return {reply:evidence.trim()};
}

function observedAt(value) {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error('价格记录需要有效的观测时间');
  return new Date(timestamp).toISOString();
}

function toCents(value) {
  const text = String(value ?? '').trim().replace(/^[¥￥]\s*/, '');
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null;
  const cents = Math.round(Number(text) * 100);
  return Number.isSafeInteger(cents) ? cents : null;
}

const sellerRefusal = /不适用|不可用|不支持|不能用|用不了|不通用/;

function confirmedAmount(question, reply, specification) {
  if (sellerRefusal.test(reply) || /不是|不能|不按|不卖|不再卖|没在卖|停止出售/.test(reply)) return null;
  const yes = /^(?:是的?|对的?|没错|可以|没问题)[。！～!~]*$/.test(reply);
  const text = yes ? question ?? '' : reply;
  const face = clean(specification).match(/^(\d+(?:\.\d{1,2})?)(?:元)?(?:代金|优惠)?[券劵](?:$|[^\d])/);
  const faceValue = face ? toCents(face[1]) : null;
  const prices = new Set();
  const voucherPrices = new Set();
  let hasVoucherPairs = false;
  for (const clause of text.normalize('NFKC').split(/[,，。；;！？?]/)) {
    const current = clause.split(/现在|目前/).at(-1);
    if (/之前|原来|以前|原价/.test(current)) continue;
    const pairs = current.matchAll(/(?<![\d.])(\d+(?:\.\d{1,2})?)\s*元?\s*[代抵]\s*(\d+(?:\.\d{1,2})?)(?![\d.万])/g);
    for (const pair of pairs) {
      hasVoucherPairs = true;
      if (faceValue !== null && toCents(pair[2]) === faceValue) voucherPrices.add(toCents(pair[1]));
    }
    if (/面额|面值/.test(current)) continue;
    const matches = [...current.matchAll(/(?:报价|售价|现价|价格|单价|卖价|包邮价|(?:一|每)[张份台件个套只]|卖|拍|按)\s*(?:[:：是]\s*)?[¥￥]?\s*(\d+(?:\.\d{1,2})?)(?![\d.])/g),
      ...current.matchAll(/(?<![\d.])(\d+(?:\.\d{1,2})?)\s*元?\s*(?:一|每)[张份台件个套只]/g)];
    const bare = yes ? null : current.match(/^\s*(?:是\s*)?[¥￥]?\s*(\d+(?:\.\d{1,2})?)\s*元?\s*(?:包邮)?\s*$/);
    for (const match of [...matches,...(bare ? [bare] : [])]) prices.add(toCents(match[1]));
  }
  const applicablePrices = hasVoucherPairs ? voucherPrices : prices;
  return applicablePrices.size === 1 ? [...applicablePrices][0] : null;
}

function openDatabase(filename) {
  mkdirSync(path.dirname(filename), { recursive: true });
  const database = new DatabaseSync(filename);
  database.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS price_observations (
      id INTEGER PRIMARY KEY,
      observed_at TEXT NOT NULL,
      item_id TEXT NOT NULL,
      source TEXT NOT NULL,
      sku_id TEXT NOT NULL,
      specification TEXT NOT NULL,
      store TEXT NOT NULL,
      terms TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      eligible INTEGER NOT NULL,
      evidence TEXT NOT NULL,
      UNIQUE (observed_at, item_id, source, sku_id, specification, store, terms,
              price_cents, eligible, evidence)
    );
    CREATE INDEX IF NOT EXISTS price_observations_item_time
      ON price_observations (item_id, observed_at);
    CREATE TABLE IF NOT EXISTS price_availability (
      id INTEGER PRIMARY KEY,
      observed_at TEXT NOT NULL,
      item_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      evidence TEXT NOT NULL,
      UNIQUE (observed_at, item_id, scope, evidence)
    );
    CREATE INDEX IF NOT EXISTS price_availability_item_time ON price_availability (item_id, observed_at);
    CREATE TABLE IF NOT EXISTS price_quote_receipts (
      item_id TEXT NOT NULL, quote_id TEXT NOT NULL, PRIMARY KEY (item_id, quote_id)
    );
  `);
  return database;
}

function recordPrices(records, filename = databasePath, availability = [], receipt = null) {
  const normalized = records.map(record => {
    const price = toCents(record.price);
    if (!/^\d+$/.test(String(record.itemId)) || !sources.has(record.source)
      || price === null) {
      throw new Error('价格记录需要商品 ID、价格来源、明确金额和观测时间');
    }
    const specification = String(record.specification ?? '');
    const verified = record.source === 'seller_quote' ? record.eligible === true : record.eligible !== false;
    if (record.source === 'seller_quote') {
      const {question,reply} = sellerEvidence(record.evidence);
      if (!clean(specification) || !reply) {
        throw new Error('商家报价需要对应规格和回复原文');
      }
      if (verified && confirmedAmount(question,reply,specification) !== price) {
        throw new Error('卖家尚未确认具体报价');
      }
    }
    const eligible = verified && !isPlaceholder(specification);
    return [observedAt(record.observedAt), String(record.itemId), record.source,
      String(record.skuId ?? ''), specification, String(record.store ?? ''),
      String(record.terms ?? ''), price, Number(eligible), String(record.evidence ?? '')];
  });
  if (!normalized.length && !availability.length) return;

  const database = openDatabase(filename);
  try {
    const insert = database.prepare(`
      INSERT OR IGNORE INTO price_observations
        (observed_at, item_id, source, sku_id, specification, store, terms,
         price_cents, eligible, evidence)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertAvailability = database.prepare(`
      INSERT OR IGNORE INTO price_availability (observed_at, item_id, scope, evidence) VALUES (?, ?, ?, ?)
    `);
    database.exec('BEGIN IMMEDIATE');
    try {
      if (receipt) {
        const saved = database.prepare('INSERT OR IGNORE INTO price_quote_receipts VALUES (?,?)').run(receipt.itemId, receipt.id);
        if (!saved.changes) {
          database.exec('ROLLBACK');
          return;
        }
      }
      for (const values of normalized) insert.run(...values);
      for (const state of availability) {
        if (!/^\d+$/.test(String(state.itemId))) throw new Error('可用状态需要商品 ID');
        insertAvailability.run(observedAt(state.observedAt), String(state.itemId), state.scope, JSON.stringify(state.evidence));
      }
      database.exec('COMMIT');
    } catch (error) {
      database.exec('ROLLBACK');
      throw error;
    }
  } finally {
    database.close();
  }
}

function recordPriceEvent(event, filename = databasePath) {
  const base = { observedAt: event.observedAt };
  let records = [];
  const availability = [];
  const state = (scope, evidence) => availability.push({...base,itemId:event.id,scope,evidence});
  if (event.stage === 'search_results' && event.code === 'SUCCESS'
    && !event.login && !event.challenge) {
    records = (event.cards ?? []).filter(card => toCents(card.price) !== null)
      .map(card => ({ ...base, itemId: card.id, source: 'listing', price: card.price,
        eligible: !isPlaceholder(card.title),
        evidence: JSON.stringify({page:event.currentPage,scope:event.scope,title:card.title}) }));
  }
  if (event.stage === 'detail' && event.code === 'SUCCESS'
    && !event.login && !event.challenge && toCents(event.listing?.soldPrice) !== null) {
    records = [{ ...base, itemId: event.id, source: 'listing', price: event.listing.soldPrice,
      eligible: !event.sold && event.available === true
        && !isPlaceholder(event.listing.title),
      evidence: JSON.stringify({page:'detail',title:event.listing.title,status:event.listing.itemStatusStr}) }];
  }
  if ((event.stage === 'detail' && event.sold && !event.login && !event.challenge)
    || (['item_unavailable','purchase_view'].includes(event.stage) && event.unavailable
      && !(event.hints ?? []).some(hint=>/非法访问|安全验证|请先登录/.test(hint)))) {
    state('item', {reason:event.unavailable ?? '已售出或下架'});
  }
  if (event.stage === 'purchase_view' && event.codes?.at(-1) === 'SUCCESS'
    && (event.matched === true || event.complete === true)) {
    const options = event.purchaseOptions ?? (event.fixedPrice ? [event.fixedPrice] : []);
    records = options.filter(option => option.label
      && toCents(option.price) !== null).map(option => ({ ...base, itemId: event.id,
      source: 'specification', skuId: option.skuId, specification: option.label,
      price: option.price, eligible: !option.placeholder && !option.soldOut,
      evidence: JSON.stringify({page:'purchase_view',label:option.label,price:option.price,
        soldOut:Boolean(option.soldOut),placeholder:Boolean(option.placeholder)}) }));
    for (const option of options.filter(option => option.soldOut && (option.skuId || option.label))) {
      state('specification', {skuId:option.skuId ?? '',label:option.label,reason:'规格已售罄'});
    }
    if (event.complete) {
      state('specifications', {options:options.map(option => ({skuId:option.skuId ?? '',label:option.label,
        eligible:!option.placeholder && !option.soldOut}))});
    }
  }
  if (event.stage === 'seller_quote') {
    if (typeof event.reply !== 'string' || !event.reply.trim() || !clean(event.specification)) {
      throw new Error('商家报价需要对应规格和非空的卖家回复原文');
    }
    const reply = event.reply.trim();
    const evidence = {question:event.question,reply:event.reply.trim(),messageId:event.messageId};
    if (event.applicable === false) {
      if (event.confirmed !== true || !clean(event.store) || !sellerRefusal.test(reply)) {
        throw new Error('需要明确的门店不适用回复');
      }
      state('quote', {...evidence,reason:'卖家确认门店不适用',skuId:event.skuId,
        specification:event.specification,store:event.store,terms:event.terms});
    }
    if (event.price != null) {
      records = [{ ...base, itemId:event.id, source:'seller_quote', skuId:event.skuId,
        specification:event.specification, store:event.store, terms:event.terms, price:event.price,
        evidence:JSON.stringify(evidence), eligible:event.confirmed === true && event.applicable === true }];
    } else if (event.applicable !== false) {
      throw new Error('有效报价需要明确金额');
    }
  }
  const receipt = event.stage === 'seller_quote' && event.quoteId ? {itemId:event.id,id:event.quoteId} : null;
  recordPrices(records, filename, availability, receipt);
}

function logPriceEvent(value) {
  const event = { ...value, observedAt: new Date().toISOString() };
  console.log(JSON.stringify(event));
  try {
    recordPriceEvent(event);
  } catch (error) {
    console.error(JSON.stringify({ stage: 'price_history_error', message: error.message }));
  }
}

function invalidates(state, row) {
  const evidence = state.evidence;
  if (state.scope === 'item') return true;
  if (state.scope === 'quote') {
    return row.source === 'seller_quote' && clean(evidence.store) === clean(row.store)
      && (!clean(evidence.terms) || clean(evidence.terms) === clean(row.terms))
      && sameSpecification(evidence.skuId,evidence.specification,row.sku_id,row.specification);
  }
  if (state.scope === 'specification' && row.source !== 'listing') {
    return sameSpecification(evidence.skuId,evidence.label,row.sku_id,row.specification);
  }
  return state.scope === 'specifications' && (row.source === 'specification' || row.source === 'seller_quote' && row.sku_id)
    && !evidence.options.some(option => option.eligible
      && sameSpecification(option.skuId,option.label,row.sku_id,row.specification));
}

function summarizeSeries(rows, availability) {
  const latest = rows.at(-1);
  const valid = rows.filter(row => row.eligible);
  const unavailable = availability.findLast(state => state.observed_at >= latest.observed_at && invalidates(state, latest));
  const currentlyEligible = latest.eligible && !unavailable;
  const totals = valid.reduce((summary, row) => ({
    minimum: Math.min(summary.minimum, row.price_cents),
    maximum: Math.max(summary.maximum, row.price_cents),
    sum: summary.sum + row.price_cents,
  }), { minimum: Infinity, maximum: -Infinity, sum: 0 });
  const lastValid = valid.at(-1);
  const previous = valid.at(-2);
  const change = currentlyEligible && previous ? latest.price_cents - previous.price_cents : null;
  const daily = new Map();
  for (const row of valid) {
    const day = new Date(Date.parse(row.observed_at) + 8 * 3600000).toISOString().slice(0, 10);
    const entry = daily.get(day) ?? { day, minimum: row.price_cents / 100,
      maximum: row.price_cents / 100, last: row.price_cents / 100, observations: 0 };
    entry.minimum = Math.min(entry.minimum, row.price_cents / 100);
    entry.maximum = Math.max(entry.maximum, row.price_cents / 100);
    entry.last = row.price_cents / 100;
    entry.observations++;
    daily.set(day, entry);
  }
  return { source: latest.source, skuId: latest.sku_id, specification: latest.specification,
    store: latest.store, terms: latest.terms, current: currentlyEligible ? latest.price_cents / 100 : null,
    lastValidPrice: lastValid ? lastValid.price_cents / 100 : null, lastValidAt: lastValid?.observed_at ?? null,
    minimum: valid.length ? totals.minimum / 100 : null, maximum: valid.length ? totals.maximum / 100 : null,
    average: valid.length ? Math.round(totals.sum / valid.length) / 100 : null,
    changeAmount: change === null ? null : change / 100,
    changePercent: change !== null && previous.price_cents > 0
      ? Math.round(change / previous.price_cents * 10000) / 100 : null,
    observations: valid.length, lastObservedAt: latest.observed_at,
    evidence: lastValid?.evidence ?? null, latestEvidence: latest.evidence,
    latestStatus: unavailable ? {at:unavailable.observed_at,
      reason:unavailable.evidence.reason ?? '规格已撤下或售罄', evidence:unavailable.scope === 'specifications' ? null : unavailable.evidence}
      : {at:latest.observed_at,reason:currentlyEligible ? '已观测' : '占位、售罄或未确认'}, daily: [...daily.values()] };
}

function readHistory(itemId, filename = databasePath) {
  const database = openDatabase(filename);
  try {
    const rows = database.prepare(`
      SELECT * FROM price_observations WHERE item_id = ? ORDER BY observed_at, id
    `).all(String(itemId));
    const availability = database.prepare(`
      SELECT observed_at,scope,evidence FROM price_availability WHERE item_id = ? ORDER BY observed_at,id
    `).all(String(itemId)).map(state => ({...state,evidence:JSON.parse(state.evidence)}));
    const groups = new Map();
    for (const row of rows) {
      const identity = row.sku_id ? ['sku', row.sku_id] : specificationKey(row.specification);
      const key = JSON.stringify([row.source, identity, clean(row.store), clean(row.terms)]);
      const group = groups.get(key) ?? [];
      group.push(row);
      groups.set(key, group);
    }
    return { itemId: String(itemId), timezone: 'Asia/Shanghai',
      availability: availability.filter(state => state.scope !== 'specifications'),
      series: [...groups.values()].map(group => summarizeSeries(group, availability)) };
  } finally {
    database.close();
  }
}

module.exports = { recordPrices, recordPriceEvent, readHistory, logPriceEvent, toCents, isPlaceholder };

if (require.main === module) {
  const itemId = process.argv[2];
  if (!/^\d+$/.test(itemId ?? '')) {
    console.error('用法 node price-history.cjs <商品ID>');
    process.exitCode = 1;
  } else {
    console.log(JSON.stringify(readHistory(itemId), null, 2));
  }
}
