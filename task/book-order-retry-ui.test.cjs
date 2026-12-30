const assert=require('node:assert/strict'),test=require('node:test'),fs=require('node:fs'),vm=require('node:vm');
const html=fs.readFileSync(__dirname+'/index.html','utf8');
const code=html.slice(html.indexOf('function failedScheduledBookOrderRows()'),html.indexOf('function openCancelledBookReorder(button)'));
function setup(extra={}) { const calls=[];const ctx={session:{isAdmin:true},bookOrderRetryBusy:false,bookOrderRetryMessage:'',bookOrderRows:[{stage:'order_failed',orderDelivery:'scheduled_batch_v1',vendorName:'vendor',title:'sample',taskId:'order-1',itemIndex:0,quantity:1}],SYNC_APP:'task',esc:String,bookVendorDisplayName:String,confirm:()=>true,closeModal:()=>{},document:{querySelectorAll:selector=>selector.includes(':checked')?[{value:'order-1'}]:[]},toast:()=>{},render:()=>{},loadBookIssues:async()=>{},sync:{auth:()=>({test:true}),post:async(path,body)=>{calls.push({path,body});return {results:[{vendorName:'vendor',status:'accepted'}]};}},...extra};vm.createContext(ctx);vm.runInContext(code,ctx);return {ctx,calls};}
test('only managers with failed scheduled orders see retry control',()=>{const {ctx}=setup();assert.match(ctx.bookOrderRetryControl(),/bookorderretryopen/);ctx.session.isAdmin=false;assert.equal(ctx.bookOrderRetryControl(),'');ctx.session.isAdmin=true;ctx.bookOrderRows[0].stage='ordered';assert.equal(ctx.bookOrderRetryControl(),'');});
test('retry uses authenticated server action, distinguishes acceptance from delivery',async()=>{const {ctx,calls}=setup();await ctx.retryRejectedBookOrdersFromUi({});assert.equal(calls.length,1);assert.equal(calls[0].body.action,'retry-rejected');assert.equal(calls[0].body.taskId,undefined);assert.equal(calls[0].body.selectedTaskIds.join(','),'order-1');assert.match(ctx.bookOrderRetryMessage,/수신 결과 확인 중/);assert.equal(ctx.bookOrderRetryBusy,false);});
test('cancel, unauthorized, and repeated click do not send',async()=>{for(const extra of [{confirm:()=>false},{session:{isAdmin:false}},{bookOrderRetryBusy:true}]){const {ctx,calls}=setup(extra);await ctx.retryRejectedBookOrdersFromUi({});assert.equal(calls.length,0);}const {ctx,calls}=setup();await Promise.all([ctx.retryRejectedBookOrdersFromUi({}),ctx.retryRejectedBookOrdersFromUi({})]);assert.equal(calls.length,1);});
test('failure is shown and always refreshes latest ledger',async()=>{let refreshed=0;const {ctx}=setup({sync:{auth:()=>({test:true}),post:async()=>{throw Error('test rejection');}},loadBookIssues:async()=>{refreshed++;}});await ctx.retryRejectedBookOrdersFromUi({});assert.match(ctx.bookOrderRetryMessage,/test rejection/);assert.equal(refreshed,1);assert.equal(ctx.bookOrderRetryBusy,false);});

test('confirmation includes only selected orders and sends the corrected title', async () => {
  let confirmation = '';
  const {ctx, calls} = setup({
    confirm: text => { confirmation = text; return true; },
    document: { querySelectorAll: selector => selector.includes(':checked')
      ? [{value:'order-1'}, {value:'order-2'}, {value:'order-3'}]
      : [{value:'뜯어먹는 중학 영단어 1200 기본', dataset:{task:'order-2',item:'0'}}] }
  });
  ctx.bookOrderRows = ['order-1','order-2','order-3','order-4'].map(taskId => ({
    ...ctx.bookOrderRows[0], taskId, title: taskId === 'order-2' ? '뚣어벅는 중학 영단어 1200 기본' : taskId
  }));
  await ctx.retryRejectedBookOrdersFromUi({});
  assert.match(confirmation, /주문 3건/);
  assert.match(confirmation, /뜯어먹는 중학 영단어 1200 기본/);
  assert.doesNotMatch(confirmation, /뚣어벅는|order-4/);
  assert.equal(calls[0].body.selectedTaskIds.join(','), 'order-1,order-2,order-3');
  assert.equal(calls[0].body.titleCorrection.expectedTitle, '뚣어벅는 중학 영단어 1200 기본');
});
