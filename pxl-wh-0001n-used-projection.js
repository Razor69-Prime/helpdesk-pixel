'use strict';
// PXL-WH-0001N: reporting-only projected stock for FINAL USED.
// NEVER use projected values to mutate the official Inventory balance.
const round=v=>Math.round((v+Number.EPSILON)*1e6)/1e6;
const isQty=v=>v!==null&&v!==undefined&&v!==''&&Number.isFinite(Number(v))&&Number(v)>0;
function buckets(usage=[]){
 const bySku=new Map();
 for(const line of usage){
  const sku=String(line?.sku||'').trim(),day=String(line?.usage_date||'').slice(0,10);
  if(!sku.startsWith('PX-')||!/^\d{4}-\d{2}-\d{2}$/.test(day)||!isQty(line.qty_used))continue;
  const days=bySku.get(sku)||new Map();
  const obj=days.get(day)||{all:0,unposted:0};
  obj.all=round(obj.all+Number(line.qty_used));
  if(line.stock_posted!==true)obj.unposted=round(obj.unposted+Number(line.qty_used));
  days.set(day,obj);bySku.set(sku,days);
 }
 return bySku;
}
function projectStock({items=[],usage=[],start,end}){
 if(!/^\d{4}-\d{2}-\d{2}$/.test(start)||!/^\d{4}-\d{2}-\d{2}$/.test(end)||start>end)throw Error('Periode laporan tidak valid');
 const bySku=buckets(usage),known=new Set(items.map(x=>String(x.sku||'')));
 let used_item_count=0,warning_count=0;
 const result=items.map(item=>{
  const dayMap=bySku.get(String(item.sku))||new Map();let unpostedBefore=0,unposted=0,used=0;
  for(const [day,qty] of dayMap){
   if(day<start)unpostedBefore+=qty.unposted;
   else if(day<=end){used+=qty.all;unposted+=qty.unposted;}
  }
  used=round(used);unposted=round(unposted);unpostedBefore=round(unpostedBefore);
  if(used>0)used_item_count++;
  const inventoryBeginning=item.opening==null?null:Number(item.opening);
  const inventoryEnding=item.closing==null?null:Number(item.closing);
  const projectedOpening=inventoryBeginning==null?null:round(inventoryBeginning-unpostedBefore);
  const projectedEnding=inventoryEnding==null?null:round(inventoryEnding-unpostedBefore-unposted);
  const overlapRisk=unposted>0&&Number(item.outgoing)>0;
  const deficit=projectedEnding!==null&&projectedEnding<0;
  const warning=deficit?'Saldo laporan minus — perlu rekonsiliasi':overlapRisk?'Periksa kemungkinan USED dan OUT pekerjaan sama':'';
  if(warning)warning_count++;
  return {...item,used,used_unposted:unposted,used_before:unpostedBefore,inventory_opening:inventoryBeginning,inventory_closing:inventoryEnding,
    projected_opening:projectedOpening,projected_closing:projectedEnding,used_warning:warning,used_overlap_risk:overlapRisk,used_deficit:deficit};
 });
 const unmatched=[...bySku].filter(([sku,days])=>!known.has(sku)&&[...days].some(([day])=>day>=start&&day<=end)).map(([sku])=>sku);
 return {items:result,used_item_count,used_warning_count:warning_count,used_unmatched_count:unmatched.length,used_unmatched_skus:unmatched,projection_note:'Saldo laporan memakai transaksi resmi USAGE FINAL satu kali. USED historis yang belum dibukukan ditampilkan sebagai proyeksi tertunda, tanpa mengubah Inventory. Dokumen lama perlu rekonsiliasi.'};
}
module.exports={projectStock,buckets};
