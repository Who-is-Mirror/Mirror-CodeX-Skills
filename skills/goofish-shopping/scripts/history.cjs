const { readFileSync } = require('node:fs');
const history = require('./runtime/price-history.cjs');
const [action, argument] = process.argv.slice(2);
if (action === 'record') {
  const records = JSON.parse(readFileSync(argument,'utf8'));
  if (!Array.isArray(records)) throw new Error('需要价格观测记录数组');
  history.recordPrices(records);
  console.log(JSON.stringify({saved:records.length}));
} else if (action === 'quote') {
  const quote = JSON.parse(readFileSync(argument,'utf8'));
  if (quote.stage !== 'seller_quote') throw new Error('需要 seller_quote 报价记录');
  history.recordPriceEvent(quote);
  console.log(JSON.stringify(history.readHistory(quote.id)));
} else if (action === 'history' && /^\d+$/.test(argument ?? '')) {
  console.log(JSON.stringify(history.readHistory(argument),null,2));
} else {
  throw new Error('需要 history 商品ID 或 quote 报价文件');
}
