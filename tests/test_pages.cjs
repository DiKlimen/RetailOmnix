const {test}=require('node:test');
const assert=require('node:assert/strict');
const E=require('../docs/engine.js');

const native={id:'test1',date:'2026-01-03T11:00:00',totalAmount:3.5,store:{name:'Test shop'},itemsLine:[{codeInput:'001',name:'Test apples',quantity:2,currentUnitPrice:2,originalAmount:4,discounts:[{amount:.5,description:'Test discount'}]}]};
test('native exact sum and discounted unit price',()=>{
 const r=E.parse(native);
 assert.equal(r.receipt.status,'ok');assert.equal(r.receipt.delta_cents,0);assert.equal(r.items[0].net_unit_cents,175);
});
test('weight continuation, HTML split spans, Pfand return',()=>{
 const attrs='data-art-id="W1" data-art-description="Test &amp; fruit" data-art-quantity="0,5" data-unit-price="4,00"';
 const html='<span id="purchase_list_line_1" '+attrs+'>Test &amp; fruit</span><span id="purchase_list_line_1">2,00 A</span><span id="purchase_list_line_2" '+attrs+'>0,5 kg x 4,00 EUR/kg</span><span id="purchase_list_line_3">Pfandr&uuml;ckgabe -0,50 B</span><span id="purchase_list_line_4">-2 x 0,25</span>';
 const r=E.parse({id:'test2',totalAmount:'1,50',htmlPrintedReceipt:html});
 assert.equal(r.receipt.status,'ok'); assert.equal(r.items.length,1);assert.equal(r.items[0].quantity_unit,'kg');assert.equal(r.items[0].name,'Test & fruit');assert.equal(r.adjustments[0].kind,'deposit_return');
});
test('unallocated discount flags a receipt for review',()=>{
 const r=E.parse({id:'test3',totalAmount:1.75,htmlPrintedReceipt:'<span id="purchase_list_line_1" data-art-id="A" data-art-description="Test" data-unit-price="2,00">2,00 A</span><span id="purchase_list_line_2" data-promotion-id="promo">Other -0,25</span>'});
 assert.equal(r.receipt.status,'review');assert.equal(r.receipt.delta_cents,0);
 assert.equal(E.dashboard([r]).products[0].last_cents,null);
});
test('same article name variants and dates do not merge',()=>{
 const a=E.parse(native),b=E.parse({...native,id:'test4',date:'2026-02-01',itemsLine:[{...native.itemsLine[0],name:'Other name'}]});
 const dash=E.dashboard([a,b]);
 assert.equal(dash.stats.unique_codes,1);assert.equal(dash.stats.variants,2);assert.equal(dash.stats.total_cents,700);assert.equal(dash.stats.discount_cents,100);
 assert.equal(E.dashboard([a,b],'2026-02-01','').stats.receipts,1);
 assert.equal(E.history([a,b],'001','Test apples','piece','','').length,1);
});
test('decimal rounding and rejecting summary JSON',()=>{
 assert.equal(E.cents('0,005'),1);assert.equal(E.cents('-0,005'),-1);assert.equal(E.cents('1.234,56'),123456);
 assert.throws(()=>E.parse({receipts:25,total_eur:'987.94'}));
 assert.equal(E.unpack({receipts:[native]}).length,1);
});

test('store display distinguishes branches with the same name by id',()=>{
 const first=E.parse({...native,store:{id:'DE0001',name:'District',locality:'Test City',address:'Example Street 10',postalCode:'12345'}});
 const second=E.parse({...native,id:'other',store:{id:'DE0002',name:'District',locality:'Test City',address:'Example Street 20'}});
 assert.equal(first.receipt.store_label,'Test City – Example Street 10');
 assert.equal(first.receipt.store_name,'District');
 assert.equal(first.receipt.store_id,'DE0001');
 assert.equal(first.receipt.store_postal_code,'12345');
 const d=E.dashboard([first,second]);
 assert.deepEqual(E.stores(d.receipts),[{id:'DE0001',label:'Test City – Example Street 10'},{id:'DE0002',label:'Test City – Example Street 20'}]);
 assert.deepEqual(E.history([first,second],'001','Test apples','piece','','').map(h=>h.store_id),['DE0001','DE0002']);
 assert.equal(E.history([first],'001','Test apples','piece','','')[0].store_label,'Test City – Example Street 10');
});
test('store fields are recovered from existing raw JSON without reparsing receipt',()=>{
 const old={receipt:{receipt_id:'old',purchased_at:'2026-01-03',store_name:'District',status:'review',total_cents:0,delta_cents:0},items:[],adjustments:[],raw:{store:{id:'DE0001',name:'District',locality:'Test City',address:'Example Street 10'}}};
 const restored=E.withStore(old);
 assert.equal(restored.receipt.store_label,'Test City – Example Street 10');
 assert.equal(restored.receipt.store_id,'DE0001');
 assert.equal(restored.receipt.status,'review');
 assert.equal(old.receipt.store_id,undefined);
 assert.equal(E.dashboard([old]).receipts[0].store_id,'DE0001');
});
test('missing store id is not replaced by ambiguous name',()=>{
 const r=E.parse({...native,store:{name:'District'}});
 assert.equal(r.receipt.store_label,'District');
 assert.equal(r.receipt.store_id,'');
 assert.deepEqual(E.stores([r.receipt]),[]);
});

test('chart keeps all purchase dates readable and aligned with points',()=>{
 const history=Array.from({length:12},(_,i)=>({status:'ok',net_unit_cents:i===2?125:139,purchased_at:'2026-10-'+String(i+1).padStart(2,'0')+'T12:00:00'}));
 const desktop=E.priceHistoryLayout(history,810),mobile=E.priceHistoryLayout(history,300);
 assert.equal(desktop.width,810);
 assert.equal(desktop.points.length,12);
 assert.deepEqual(desktop.points.map(p=>p.label),history.map((_,i)=>String(i+1).padStart(2,'0')+'.10'));
 assert.ok(mobile.width>300);
 for(let i=1;i<mobile.points.length;i++)assert.ok(mobile.points[i].x-mobile.points[i-1].x>=47.99);
 assert.equal(desktop.points[2].y,105);
 assert.equal(desktop.points[3].y,20);
});
test('chart labels year changes and excludes unreconciled receipts',()=>{
 const r=E.priceHistoryLayout([{status:'ok',net_unit_cents:139,purchased_at:'2026-12-30T19:00:00'},{status:'review',net_unit_cents:100,purchased_at:'2027-01-01'},{status:'ok',net_unit_cents:139,purchased_at:'2027-01-02T10:00:00'}],300);
 assert.deepEqual(r.points.map(p=>p.label),['30.12.26','02.01.27']);
 assert.equal(r.min,r.max);
 assert.equal(r.points[0].y,r.points[1].y);
 assert.equal(E.priceHistoryLayout([{status:'review',net_unit_cents:139}],300),null);
});

test('HTML references current static assets with content-based cache keys',()=>{
 const fs=require('node:fs'), path=require('node:path'), crypto=require('node:crypto');
 const dir=path.join(__dirname,'../docs');
 const html=fs.readFileSync(path.join(dir,'index.html'),'utf8');
 for(const name of ['style.css','engine.js','app.js']){
   const hash=crypto.createHash('sha256').update(fs.readFileSync(path.join(dir,name))).digest('hex').slice(0,12);
   assert.ok(html.includes('./'+name+'?v='+hash+'"'),name+' cache key must match asset content');
 }
});
