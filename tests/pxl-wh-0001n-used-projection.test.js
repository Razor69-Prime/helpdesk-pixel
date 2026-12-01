'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {projectStock}=require('../pxl-wh-0001n-used-projection');
const exporter=require('../public/pxl-wh-0001i-export');
const cable='PX-CE22-SCH47-322',camera='PX-CI27-SCB07-727';
const usage=[{usage_date:'2026-11-30',sku:cable,qty_used:5},{usage_date:'2026-11-30',sku:camera,qty_used:1},{usage_date:'2026-11-30',sku:'PX-OTHER',qty_used:1}];
const items=[{sku:cable,name:'Kabel Listrik',unit:'meter',opening:57,incoming:0,outgoing:0,closing:57,quality:'verified'},
 {sku:camera,name:'Camera Jaify',unit:'pcs',opening:0,incoming:0,outgoing:0,closing:0,quality:'no_transaction_history'}];
test('daily example: beginning 57, USED 5 -> reported ending 52, Inventory 57 untouched',()=>{
 const old=JSON.stringify(items),d=projectStock({items,usage,start:'2026-11-30',end:'2026-11-30'});const cableRow=d.items[0];
 assert.equal(cableRow.projected_opening,57);assert.equal(cableRow.used,5);assert.equal(cableRow.projected_closing,52);assert.equal(cableRow.inventory_closing,57);assert.equal(cableRow.closing,57);assert.equal(JSON.stringify(items),old);
});
test('late RESTOCK of 100 changes current report from example 52 to 152, not stale screenshot value',()=>{
 const recent=[{...items[0],incoming:100,closing:157}];
 const data=projectStock({items:recent,usage,start:'2026-11-30',end:'2026-11-30'}).items[0];
 assert.equal(data.projected_opening,57);assert.equal(data.incoming,100);assert.equal(data.used,5);
 assert.equal(data.projected_closing,152);assert.equal(data.inventory_closing,157);
});
test('prior-day USED rolls into following day/week/month opening and persists after zero-use days',()=>{
 const more=[...usage,{usage_date:'2026-12-01',sku:cable,qty_used:2}];
 const w=projectStock({items,usage:more,start:'2026-11-30',end:'2026-12-06'}).items[0];
 assert.equal(w.projected_opening,57);assert.equal(w.used,7);assert.equal(w.projected_closing,50);
 const nextDay=projectStock({items,usage:more,start:'2026-12-02',end:'2026-12-02'}).items[0];
 assert.equal(nextDay.used_before,7);assert.equal(nextDay.projected_opening,50);assert.equal(nextDay.used,0);assert.equal(nextDay.projected_closing,50);
 const nextMonth=projectStock({items,usage:more,start:'2027-01-01',end:'2027-01-31'}).items[0];
 assert.equal(nextMonth.projected_opening,50);assert.equal(nextMonth.projected_closing,50);
});
test('inventory OUT and USED shown separately, with overlap warning instead of pretending dedupe',()=>{
 const i=[{...items[0],incoming:3,outgoing:2,closing:58}];const d=projectStock({items:i,usage,start:'2026-11-30',end:'2026-11-30'}).items[0];
 assert.equal(d.projected_closing,53);assert.equal(d.inventory_closing,58);assert.equal(d.used_overlap_risk,true);assert.match(d.used_warning,/OUT/);
});
test('zero-stock camera used produces negative projected balance and prominent warning, not silent zero',()=>{
 const d=projectStock({items,usage,start:'2026-11-30',end:'2026-11-30'}).items[1];
 assert.equal(d.used,1);assert.equal(d.projected_closing,-1);assert.equal(d.inventory_closing,0);assert.equal(d.used_deficit,true);assert.match(d.used_warning,/minus/);
});
test('drafts and wrong date are ignored; unmatched official SKU reported',()=>{
 const result=projectStock({items,usage:[{usage_date:'2026-11-29',sku:cable,qty_used:2},{usage_date:'2026-11-30',sku:'PX-NOT-ON-STOCK',qty_used:5}],start:'2026-11-30',end:'2026-11-30'});
 assert.equal(result.items[0].projected_opening,55);assert.equal(result.items[0].projected_closing,55);assert.equal(result.used_unmatched_count,1);
});
test('Daily, Weekly and Monthly exports show USED and report/inventory balances separately',()=>{
 const d=projectStock({items,usage,start:'2026-11-30',end:'2026-11-30'});
 const daily=exporter.daily({date:'2026-11-30',...d})[0].rows[0];
 const weekly=exporter.weekly({week_start:'2026-11-30',week_end:'2026-12-06',through_date:'2026-11-30',...d})[0].rows[0];
 const monthly=exporter.monthly({month:'2026-11',...d})[0].rows[0];
 for(const x of [daily,weekly,monthly]){assert.equal(x.USED??x['USED Final'],5);assert.equal(x['Beginning Laporan'],57);assert.equal(x['Ending Laporan'],52);assert.equal(x['Ending Inventory'],57)}
});
test('API is read-only, no SQL or ledger mutation code and UI shows USED in three tabs',()=>{
 const api=fs.readFileSync('server.js','utf8'),ui=fs.readFileSync('public/pxl-wh-0001-ui.js','utf8'),html=fs.readFileSync('public/index.html','utf8');
 for(const marker of ["app.get('/api/warehouse/stock-ledger'","app.get('/api/warehouse/weekly-stock'","app.get('/api/warehouse/monthly-out'"])assert.ok(api.includes(marker));
 assert.equal((api.match(/projectStock\(/g)||[]).length,3);
 assert.equal((ui.match(/showUsed:true/g)||[]).length,3);
 assert.match(html,/pxl-wh-0001-ui\.js\?v=PXL-WH-0001P/);
 const pure=fs.readFileSync('pxl-wh-0001n-used-projection.js','utf8');assert.doesNotMatch(pure,/UPDATE\s+|INSERT\s+|DELETE\s+|db\.update|restFetch\(/i);
});
