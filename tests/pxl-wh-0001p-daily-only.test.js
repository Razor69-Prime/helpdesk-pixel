'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const {projectStock}=require('../pxl-wh-0001n-used-projection');
const {normalizeMR}=require('../pxl-wh-0001p-policy');
const sku='PX-CE22-SCH47-322',row={sku,opening:57,incoming:100,outgoing:5,closing:152};
test('new Daily Usage already posted in Inventory OUT is not deducted twice',()=>{
 const usage=[{usage_date:'2026-11-30',sku,qty_used:5,stock_posted:true}];
 const report=projectStock({items:[row],usage,start:'2026-11-30',end:'2026-11-30'}).items[0];
 assert.equal(report.used,5);assert.equal(report.used_unposted,0);assert.equal(report.projected_opening,57);assert.equal(report.projected_closing,152);
 assert.equal(report.inventory_closing,152);assert.equal(report.used_overlap_risk,false);
});
test('legacy FINAL not posted remains a separate reconciliation projection',()=>{
 const legacy={...row,outgoing:0,closing:157};
 const report=projectStock({items:[legacy],usage:[{usage_date:'2026-11-30',sku,qty_used:5,stock_posted:false}],start:'2026-11-30',end:'2026-11-30'}).items[0];
 assert.equal(report.used,5);assert.equal(report.used_unposted,5);assert.equal(report.projected_closing,152);assert.equal(report.inventory_closing,157);
});
test('a mix of old and already posted usage only subtracts unposted',()=>{
 const posted={usage_date:'2026-11-30',sku,qty_used:3,stock_posted:true};
 const legacy={usage_date:'2026-11-30',sku,qty_used:2,stock_posted:false};
 const result=projectStock({items:[{...row,closing:154,outgoing:3}],usage:[posted,legacy],start:'2026-11-30',end:'2026-11-30'}).items[0];
 assert.equal(result.used,5);assert.equal(result.used_unposted,2);assert.equal(result.projected_closing,152);
});
test('MR validates quantities but never accesses Inventory stock amounts',()=>{
 const a={inventory_item_id:'aaa',qty_out:5,qty_use:3,qty_return:2};
 assert.equal(normalizeMR([a]).length,1);
 assert.equal(normalizeMR([a],{returnMode:true,previous:[a]}).length,1);
 assert.throws(()=>normalizeMR([{...a,qty_return:1}],{returnMode:true,previous:[a]}),/Qty USED/);
 assert.throws(()=>normalizeMR([a,a]),/duplikat/);
});
test('all MR routes avoid Inventory issue; only Daily Usage finalize posts stock',()=>{
 const server=fs.readFileSync('server.js','utf8');
 const mr=server.slice(server.indexOf("app.post('/api/material-requests-form'"),server.indexOf('// ══════════════════════════════════════════\n//  SYSTEM TOOLS',server.indexOf("app.post('/api/material-requests-form'")));
 const crm=server.slice(server.indexOf("app.post('/api/crm/material-requests/:id/issue'"),server.indexOf("app.get('/api/sales-orders'",server.indexOf("app.post('/api/crm/material-requests/:id/issue'")));
 assert.doesNotMatch(mr,/issueInventoryMaterialRequest|takeInventoryMrForm|returnInventoryMrForm/);
 assert.doesNotMatch(crm,/issueInventoryMaterialRequest/);
 assert.match(mr,/stock_changed:false/);
 const db=fs.readFileSync('db-core.js','utf8');assert.match(db,/rpc\/pxl_wh_finalize_usage_post/);
 assert.match(server,/stock_changed:false/);
 const sql=fs.readFileSync('PXL-WH-0001P-MIGRATION.sql','utf8');
 assert.match(sql,/transaction_type,qty,balance_after,reference,notes,created_by/);
 assert.match(sql,/VALUES\(v_id,'USAGE',-v_qty/);
 assert.match(sql,/stock_posted_at=now\(\)/);
 assert.match(sql,/IF d\.status<>'DRAFT'/);
 assert.match(sql,/sudah FINAL pada SO\/WO dan tanggal ini/);
 assert.match(sql,/pg_advisory_xact_lock\(hashtext\(d\.source_key\),hashtext\(d\.usage_date::text\)\)/);
 assert.match(sql,/REVOKE ALL ON FUNCTION public\.inventory_issue_material_request/);
 const projectMr=sql.slice(sql.indexOf('create or replace function public.pxl_vnext_3b_apply_project_mr_movement'),sql.indexOf('REVOKE ALL ON FUNCTION public.pxl_wh_finalize_usage_post'));
 assert.doesNotMatch(projectMr,/update public\.inventory_items|insert into public\.inventory_transactions/i);
});
test('usage reporting propagates posting marker to avoid duplicate subtraction',()=>{
 const a=require('../pxl-wh-0001g-draft').asUsedRows([{id:4,status:'FINAL',warehouse_id:1,source_key:'so:uuid',usage_date:'2026-11-30',stock_posted_at:'2026-11-30T02:30:00Z',lines:[{sku,qty_used:5}]}]);
 assert.equal(a[0].stock_posted,true);
 const b=require('../pxl-wh-0001g-draft').asUsedRows([{id:5,status:'FINAL',warehouse_id:1,source_key:'so:uuid',usage_date:'2026-11-30',lines:[{sku,qty_used:5}]}]);
 assert.equal(b[0].stock_posted,false);
});
