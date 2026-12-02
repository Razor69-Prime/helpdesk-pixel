'use strict';
const {test}=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs');
const {safeDailyLedger}=require('../pxl-wh-0001c-ledger');
const {buildWeeklyLedger}=require('../pxl-wh-0001l-weekly');
const {projectStock}=require('../pxl-wh-0001n-used-projection');
const sku='PX-TRIAL-STOCK';const id='trial';
const tx=[{id:'t1',item_id:id,qty:10,balance_after:10,created_at:'2026-11-30T01:00:00Z'},{id:'t2',item_id:id,qty:-15,balance_after:-5,created_at:'2026-11-30T02:00:00Z'},{id:'t3',item_id:id,qty:20,balance_after:15,created_at:'2026-12-01T01:00:00Z'}];
const items=[{id,sku,name:'Cable',unit:'meter',stock:15}];
test('trial Daily allows negative ending and intact transactions',()=>{
 const r=safeDailyLedger({items,transactions:tx,date:'2026-11-30'});
 assert.equal(r.invalid_count,0);assert.equal(r.items[0].opening,0);assert.equal(r.items[0].incoming,10);assert.equal(r.items[0].outgoing,15);assert.equal(r.items[0].closing,-5);assert.equal(r.items[0].quality,'trial_negative');
 assert.equal(r.transactions.length,2);assert.equal(r.transactions[1].balance_after,-5);
});
test('trial Weekly negative ending and next-week recovery preserve figures',()=>{
 const first=buildWeeklyLedger({items,transactions:tx,weekStart:'2026-11-30',today:'2026-11-30'});
 assert.equal(first.items[0].closing,-5);assert.equal(first.items[0].quality,'trial_negative');assert.equal(first.invalid_count,0);
 const second=buildWeeklyLedger({items,transactions:tx,weekStart:'2026-11-30',today:'2026-12-01'});
 assert.equal(second.items[0].opening,0);assert.equal(second.items[0].incoming,30);assert.equal(second.items[0].outgoing,15);assert.equal(second.items[0].closing,15);
});
test('posted USED remains single deduction in trial negative state',()=>{
 const base=safeDailyLedger({items,transactions:tx,date:'2026-11-30'});
 const res=projectStock({items:base.items,usage:[{sku,qty_used:15,stock_posted:true,usage_date:'2026-11-30'}],start:'2026-11-30',end:'2026-11-30'});
 assert.equal(res.items[0].used,15);assert.equal(res.items[0].projected_closing,-5);assert.equal(res.items[0].inventory_closing,-5);
 assert.equal(res.used_warning_count,0);
});
test('migration permits trial negative and historical usage but preserves audit and duplicate guards',()=>{
 const sql=fs.readFileSync('PXL-WH-0001P-MIGRATION.sql','utf8');
 assert.doesNotMatch(sql,/coalesce\(item.stock,0\)\s*<\s*v_qty|Stok .*tidak cukup/);
 assert.doesNotMatch(sql,/d\.usage_date\s*<>\s*\(now\(\)/);
 assert.match(sql,/Tanggal penggunaan/);assert.match(sql,/stock_posted_at=now\(\)/);
 assert.match(sql,/pg_advisory_xact_lock/);assert.match(sql,/transaction_type,qty,balance_after/);
});
