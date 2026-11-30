'use strict';
/* PXL-WH-0001M: read-only finalized USED overlay for Daily Stock.
 * USED is NOT an OUT stock transaction and must not affect opening/closing.
 */
function addUsedToDaily(report,usage=[]){
  const totals=new Map();
  for(const line of usage){
    const sku=String(line?.sku||'').trim();
    const qty=Number(line?.qty_used);
    if(!sku||!sku.startsWith('PX-')||!Number.isFinite(qty)||qty<=0)continue;
    if(report?.date&&line.usage_date!==report.date)continue;
    totals.set(sku,(totals.get(sku)||0)+qty);
  }
  const items=(report?.items||[]).map(item=>({...item,used:totals.get(String(item.sku))||0}));
  const visible=new Set(items.map(i=>String(i.sku)));
  const unmatched=[...totals.entries()].filter(([sku])=>!visible.has(sku));
  return {...report,items,used_total:items.reduce((sum,i)=>sum+i.used,0),used_item_count:items.filter(i=>i.used>0).length,used_unmatched_count:unmatched.length,used_unmatched_skus:unmatched.map(([sku])=>sku)};
}
module.exports={addUsedToDaily};
