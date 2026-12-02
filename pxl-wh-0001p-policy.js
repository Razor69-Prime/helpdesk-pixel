'use strict';
// MR operations only document movement. Stock is owned by Daily Usage FINAL.
function normalizeMR(items,{returnMode=false,previous=[]}={}){
 if(!Array.isArray(items)||!items.length||items.length>100)throw Error('MR harus memiliki 1 sampai 100 material');
 const seen=new Set(),byId=new Map(previous.map(x=>[String(x.inventory_item_id),x]));
 for(const line of items){
  const id=String(line?.inventory_item_id||'').trim(),qty=Number(line.qty_out??line.qty),used=Number(line.qty_use??0),returned=Number(line.qty_return??0);
  if(!id||!Number.isFinite(qty)||qty<=0||!Number.isFinite(used)||used<0||!Number.isFinite(returned)||returned<0)throw Error('Material dan jumlah MR harus valid');
  if(seen.has(id))throw Error('Item Inventory duplikat pada MR');seen.add(id);
  if(returnMode){
   const prior=byId.get(id),original=Number(prior?.qty_out??prior?.qty);
   if(!prior||!Number.isFinite(original)||original!==qty)throw Error('Item atau Qty Diambil tidak boleh diubah saat pengembalian');
   if(Math.abs(used+returned-qty)>0.000001)throw Error('Qty USED + Qty Kembali harus sama dengan Qty Diambil');
  }
 }
 if(returnMode&&seen.size!==byId.size)throw Error('Seluruh item MR harus tercantum pada pengembalian');
 return items;
}
module.exports={normalizeMR};
