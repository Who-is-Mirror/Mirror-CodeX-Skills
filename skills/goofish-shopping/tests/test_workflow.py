import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch


SKILL = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('goofish_workflow', SKILL / 'scripts' / 'goofish.py')
workflow = importlib.util.module_from_spec(spec)
spec.loader.exec_module(workflow)
WORKERS = workflow.WORKERS
NOW = '2026-11-24T09:00:00Z'


class WorkflowTests(unittest.TestCase):
    def test_fresh_install_stores_config_and_history_outside_skill(self):
        with tempfile.TemporaryDirectory() as temporary:
            scratch = Path(temporary)
            state = scratch / 'state'
            environment = dict(os.environ, GOOFISH_STATE_DIR=str(state))
            environment.pop('GOOFISH_PRICE_DB', None)
            command = [sys.executable, str(SKILL/'scripts/goofish.py')]

            def invoke(*arguments):
                result = subprocess.run([*command, *arguments], cwd=scratch,
                                        env=environment, capture_output=True, text=True, timeout=20)
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                return json.loads(result.stdout)

            self.assertEqual(invoke('channels'), [{'name': 'local', 'type': 'local', 'ready': True}])
            self.assertFalse((state/'settings.json').exists())
            invoke('channel-add', '--name', 'test', '--type', 'local')
            self.assertEqual([channel['name'] for channel in invoke('channels')], ['local', 'test'])
            self.assertTrue((state/'settings.json').is_file())
            invoke('history', '--item', '123')
            self.assertTrue((state/'runtime/data/price-history.sqlite3').is_file())

    def test_manual_entry_passes_each_keyword_and_item(self):
        inputs = [(['search','--include-business','--keyword','dnf点卷'],
                   'goofish-offers.cjs',['--all-pages','--keyword=dnf点卷','--include-business']),
                  (['search','--keyword','游戏机','--keyword','咖啡券','--pages','1'],
                   'goofish-offers.cjs',['--pages=1','--keyword=游戏机','--keyword=咖啡券']),
                  (['prices','--item','123','--item','456'],
                   'goofish-purchase-options.cjs',['123','456'])]
        for argv, script, arguments in inputs:
            with self.subTest(command=argv[0]), patch.object(sys,'argv',['goofish.py',*argv]), \
                 patch.object(workflow,'browser',return_value=[]) as browser:
                workflow.main()
                self.assertEqual(browser.call_args.args[1].name,script)
                self.assertEqual(browser.call_args.args[2],arguments)

    def test_quote_matches_exact_model_and_amount(self):
        self.assertTrue(workflow.matches_quoted_specification('Switch OLED', 'Switch OLED 1286 元包邮吗？'))
        self.assertTrue(workflow.matches_quoted_specification('MX Master 3S石墨黑', 'MX MASTER 3S 石墨黑多少钱？'))
        self.assertFalse(workflow.matches_quoted_specification('iPhone 15 Pro', 'iPhone 15 Pro Max 的壳多少钱？'))
        self.assertTrue(workflow.matches_quoted_specification('100元券', '100 元代金券周末能用吗？'))
        self.assertFalse(workflow.matches_quoted_specification('周末100元券', '工作日可用的100元券多少钱？'))
        self.assertTrue(workflow.reply_confirms_amount('', '一台1286元', 1286, 'Switch OLED'))
        self.assertTrue(workflow.reply_confirms_amount('', '189包邮', 189, 'MX Master 3S'))
        self.assertFalse(workflow.reply_confirms_amount('', '189包邮', 180, 'MX Master 3S'))
        self.assertTrue(workflow.reply_confirms_amount('', '70代100，135代200', 70, '100元券'))
        self.assertFalse(workflow.reply_confirms_amount('', '70代100，135代200', 135, '100元券'))

    def test_candidates_rotate_and_special_entry_is_reported(self):
        cards = [{'id':str(i)} for i in range(1,7)]
        visited = []
        plan = dict(items=[], keywords=['二手游戏机'], pages=1, candidate_limit=5, shenzhen=False,
                    include_business=False, read_replies=False, approved_chat={})

        def browser(settings, script, args, timeout, **kwargs):
            if script.name == 'check-goofish-session-age.cjs':
                return [{'phase':'orders','sessionStatus':'valid'}]
            if args[0].startswith('--pages='):
                return [{'stage':'search_results','scope':{},'cards':cards,'currentPage':'1/1'}]
            if script.name == 'goofish-offers.cjs':
                return [{'stage':'detail','id':args[0],'code':'SUCCESS'}]
            self.assertEqual(script.name,'goofish-purchase-options.cjs')
            visited.append(args[0])
            return [{'stage':'purchase_view','status':'unsupported_preview','complete':False,
                     'reason':'验货宝专用购买入口'}]

        with tempfile.TemporaryDirectory() as tmp, patch.object(workflow,'browser',browser), \
             patch.object(workflow,'node_history',return_value={}):
            settings = {'runtime':tmp}
            workflow.collect_task(settings,plan,'first')
            self.assertEqual(visited,list('12345'))
            second = workflow.collect_task(settings,plan,'first')
            self.assertEqual(visited[5],'6')
            self.assertIn('商品 6 验货宝专用购买入口',second['partial'])
            workflow.collect_task(settings,plan,'independent')
            self.assertEqual(visited[-5:],list('12345'))

    def test_notice_uses_available_sku_price(self):
        options = [{'label':'咨询占位','price':1,'placeholder':True},
                   {'label':'红色磁吸','price':10,'soldOut':True},
                   {'skuId':'3','label':'蓝色磁吸','price':15.5}]
        observations = {'items':[{'id':'34','prices':[{'stage':'purchase_view','complete':True,
                         'codes':['SUCCESS'],'observedAt':NOW,'purchaseOptions':options}]}]}
        offers = workflow.collect_notice_offers(observations)
        self.assertEqual([offer['skuId'] for offer in offers],['3'])
        requests = [{'source':'specification','index':0,'body':'¥1.00'},
                    {'source':'specification','index':1}]
        notices = workflow.render_task_notices(requests,offers,{},[])
        self.assertEqual(len(notices),1)
        self.assertIn('蓝色磁吸，¥15.50',notices[0]['body'])

    def test_physical_quote_requires_matching_conversation(self):
        question = {'direction':'outgoing','messageId':'sent','text':'MX Master 3S 石墨黑多少钱？'}
        reply = {'direction':'incoming','messageId':'answer','text':'189包邮'}
        quote = dict(item_id='3', specification='MX Master 3S石墨黑', sku_id='', store='', terms='',
                     price=189, question=question['text'], reply=reply['text'], applicable=True)
        data = {'items':[{'id':'3', 'sentProvenance':{'sellerKey':'seller','message':question},
                          'conversation':{'sellerKey':'seller','messages':[question,reply],'observedAt':NOW}}]}
        with patch.object(workflow,'node_history') as store_quote:
            accepted = workflow.save_reviewed_quotes({},data,[{**quote,'price':180},quote])
            self.assertEqual(list(accepted),[1])
            self.assertEqual(accepted[1]['store'],'')
            store_quote.assert_called_once()

    def test_search_pacing_survives_a_new_process(self):
        script = r'''
const assert = require('node:assert/strict');
const path = require('node:path');
const { createSearchPacing, readRestriction } = require(path.join(process.argv[1], 'goofish-search-pacing.cjs'));
const stateFile = process.argv[2];
let current = Date.parse('2026-11-25T06:00:00Z');
const clock = {now: () => current, wait: async delay => { current += delay; }};
async function test() {
  const pacing = createSearchPacing(stateFile, clock);
  const sent = [];
  const send = async () => { sent.push(current); };
  const three = await Promise.all([pacing.dispatch(send), pacing.dispatch(send), pacing.dispatch(send)]);
  assert.deepEqual(three.map(item => item.intervalMs), [null, 5000, 5000]);
  const restarted = createSearchPacing(stateFile, clock);
  assert.equal((await restarted.dispatch(send)).intervalMs, 5000);
  const requested = new Date(current + 900000).toUTCString();
  const detailRestriction = readRestriction(restarted,{http:429,retryAfter:requested});
  assert.equal(detailRestriction.reason, 'HTTP_429');
  const retryAt = detailRestriction.retryAt;
  assert.equal(Date.parse(retryAt) - current, 900000);
  const nextRun = createSearchPacing(stateFile, clock);
  assert.equal(nextRun.retryAt(), retryAt);
  assert.equal(await nextRun.dispatch(send), null);
  assert.equal(sent.length, 4);
  current = Date.parse(retryAt);
  assert.equal(nextRun.retryAt(), null);
  await nextRun.dispatch(send);
  assert.equal(sent.length, 5);
  assert.deepEqual(readRestriction(nextRun,{code:'FAIL_SYS_SESSION_EXPIRED'}),
    {reason:'LOGIN_REQUIRED',http:undefined});
  assert.equal(nextRun.retryAt(), null);
  assert.equal(Date.parse(readRestriction(nextRun,{code:'RGV587_ERROR'}).retryAt) - current, 600000);
}
test().catch(error => { console.error(error); process.exitCode = 1; });
'''
        with tempfile.TemporaryDirectory() as tmp:
            state_file = Path(tmp) / 'search-pacing.json'
            check = subprocess.run(['node', '-e', script, str(WORKERS), str(state_file)],
                                   capture_output=True, text=True, timeout=20)
            self.assertEqual(check.returncode, 0, check.stderr)

    def test_scheduled_search_reports_cooldown(self):
        retry_at = '2026-11-25T06:10:00.000Z'
        plan = dict(items=[], keywords=['目标品牌'], pages=1, shenzhen=False, include_business=True)
        def browser(settings, script, args, timeout, **kwargs):
            if script.name == 'check-goofish-session-age.cjs':
                return [{'phase':'orders','sessionStatus':'valid'}]
            raise workflow.BrowserError(1, [{'stage':'search_deferred','retryAt':retry_at}])

        with tempfile.TemporaryDirectory() as tmp, patch.object(workflow, 'browser', browser):
            result = workflow.collect_task({'runtime':tmp}, plan)
        self.assertIn('2026-11-25 14:10:00', result['stop']['summary'])

    def test_purchase_amount_and_price_history(self):
        script = r'''
const assert = require('node:assert/strict');
const path = require('node:path');
const runtime = process.argv[1];
const { readFixedPrice } = require(path.join(runtime,'goofish-purchase-options.cjs'));
const { recordPriceEvent, readHistory, isPlaceholder } = require(path.join(runtime,'price-history.cjs'));
const item = {title:'二手鼠标，介意勿拍',soldPrice:'200.00'};
const view = {optionGroups:[],discountLines:[],quantity:[{kind:'INPUT',value:'1'}],
  amounts:['运费 ¥12.00','合计 ¥212.00']};
assert.equal(isPlaceholder(item.title),false);
assert.equal(isPlaceholder('门店咨询（勿拍）'),true);
assert.equal(readFixedPrice(item,view).price,'200.00');
assert.equal(readFixedPrice(item,{...view,amounts:['运费 ¥12.00','合计 ¥211.00']}),null);
assert.equal(readFixedPrice(item,{...view,quantity:[{kind:'INPUT',value:'2'}]}),null);
const quote = {stage:'seller_quote',id:'99',observedAt:process.argv[2],specification:'MX Master 3S',
  confirmed:true,applicable:true,price:189,store:'',reply:'189包邮'};
recordPriceEvent(quote);
assert.throws(() => recordPriceEvent({...quote,applicable:false,price:null,reply:'这个店不能用'}),/门店/);
assert.equal(readHistory('99').series[0].current,189);
const preview = {stage:'purchase_view',id:'45',observedAt:process.argv[2],codes:['SUCCESS'],complete:true};
recordPriceEvent({...preview,purchaseOptions:[{skuId:'123',label:'青色磁吸',price:15.5}]});
recordPriceEvent({...preview,observedAt:'2026-11-25T09:00:00Z',
  purchaseOptions:[{skuId:'123',label:'叶绿磁吸',price:14.5}]});
const { series } = readHistory('45');
assert.equal(series.length,1);
assert.equal(series[0].changeAmount,-1);
assert.equal(series[0].daily.length,2);
'''
        with tempfile.TemporaryDirectory() as tmp:
            environment = dict(os.environ,GOOFISH_PRICE_DB=str(Path(tmp)/'prices.sqlite3'))
            check = subprocess.run(['node','--no-warnings','-e',script,str(WORKERS),NOW],
                                   env=environment,capture_output=True,text=True,timeout=20)
            self.assertEqual(check.returncode,0,check.stderr)


if __name__ == '__main__':
    unittest.main()
