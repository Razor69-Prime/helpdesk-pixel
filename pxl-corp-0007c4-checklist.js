'use strict';
// PXL-CORP-0007C6: paginate all evidence reads; preserve C5 approval and audit rules.
const SUBJECT='Perkenalan Perusahaan & Penawaran Kerja Sama – Pixel Solusindo';
const PDFS=['PXL-CORP-0004_R2_Product_Catalog_No_Price.pdf','PXL-CORP-0004_R2_Corporate_Profile_and_Solutions.pdf'];
const ID=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(v);
const UUID=v=>typeof v==='string'&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
const err=(status,message)=>Object.assign(Error(message),{status});
// Safety bounds are not the old 100-prospect business limit. Fail closed before any write.
const PAGE_SIZE=100, MAX_ITEMS=10000, MAX_PAGES=1000;
const skip=new Set(['closed','converted','do_not_contact']);
const mail=s=>[...String(s||'').toLowerCase().matchAll(/[a-z0-9.!#$%&'*+/=?^_{}|~-]+@[a-z0-9.-]+\.[a-z]{2,}/g)].map(x=>x[0]);
const header=(m,k)=>(m.payload?.headers||[]).find(h=>String(h.name).toLowerCase()===k.toLowerCase())?.value||'';
const timestamp=m=>Number.isSafeInteger(Number(m.internalDate))&&Number(m.internalDate)>0&&Number(m.internalDate)<=Date.now()+300000;
const sameTime=(a,b)=>Date.parse(a)===Date.parse(b);
function match(m,label,account,cc){
 const to=mail(header(m,'To'));
 if(!ID(m.id)||!ID(m.threadId)||!m.labelIds?.includes(label)||m.labelIds.includes('TRASH')||!timestamp(m)||
 to.length!==1||!mail(header(m,'From')).includes(account)||!mail(header(m,'Cc')).includes(cc)||header(m,'Subject').trim()!==SUBJECT)return null;
 return to[0];
}
function attachments(part,out=new Set()){
 if(part?.filename&&String(part.mimeType||'').toLowerCase()==='application/pdf'&&Number(part.body?.size)>0)out.add(part.filename);
 for(const p of part?.parts||[])attachments(p,out);
 return out;
}
function hasMarketingKit(payload){
 const names=attachments(payload);
 return PDFS.every(expected=>[...names].some(name=>name.replace(/ \(\d+\)\.pdf$/i,'.pdf')===expected));
}
function sentEvidence(m,thread,email,account){
 if(!Array.isArray(thread.messages)||!thread.messages.some(x=>x.id===m.id))throw err(503,'Thread Gmail tidak lengkap; database tidak diubah.');
 const later=thread.messages.filter(x=>timestamp(x)&&Number(x.internalDate)>Number(m.internalDate)&&!x.labelIds?.includes('SENT')&&!x.labelIds?.includes('DRAFT'));
 const delivery=later.filter(x=>/delivery status notification|undeliver|delivery failure|mail delivery failed|returned to sender/i.test(header(x,'Subject'))||mail(header(x,'From')).some(v=>/^(mailer-daemon|postmaster)@/.test(v)));
 const replies=later.filter(x=>!delivery.includes(x)&&!x.labelIds?.includes('SPAM')&&!x.labelIds?.includes('TRASH')&&(!header(x,'Auto-Submitted')||header(x,'Auto-Submitted').toLowerCase()==='no')&&mail(header(x,'From')).includes(email)&&ID(x.id)).sort((a,b)=>Number(a.internalDate)-Number(b.internalDate));
 const other=later.some(x=>!delivery.includes(x)&&!replies.includes(x)&&!mail(header(x,'From')).includes(account));
 const status=delivery.length?'delivery_review':replies.length?'reply_review':other?'thread_review':'sent_verified';
 return {kind:'sent',status,messageId:m.id,threadId:m.threadId,sentAt:new Date(Number(m.internalDate)).toISOString(),pdfs:hasMarketingKit(m.payload),replyId:replies[0]?.id||null,repliedAt:replies.length?new Date(Number(replies[0].internalDate)).toISOString():null,deliveryId:delivery.find(x=>ID(x.id))?.id||null};
}
function buildPatch(row,e,actor,core,followupAfter,unified=false){
 if(skip.has(row.status))return null;
 const input={},checks={};
 const current=row.checklist||{};
 const checked=(key,note)=>{if(current[key]?.done!==true)checks[key]={done:true,note}};
 const noteOnly=(key,note)=>{if(current[key]?.done!==true&&!String(current[key]?.note||'').trim())checks[key]={done:false,note}};
 if(e.kind==='sent'){
  if(!ID(e.messageId)||!ID(e.threadId)||!Number.isFinite(Date.parse(e.sentAt)))return null;
  if((row.message_id&&row.message_id!==e.messageId)||(row.thread_id&&row.thread_id!==e.threadId)||(row.sent_at&&!sameTime(row.sent_at,e.sentAt)))return null;
  if(!row.message_id)input.message_id=e.messageId;
  if(!row.thread_id)input.thread_id=e.threadId;
  checked('sent','Gmail SENT terverifikasi: '+e.messageId+' | '+e.sentAt);
  if(e.status==='reply_review'&&e.replyId)checked('response','Balasan Gmail terdeteksi: '+e.replyId+(e.repliedAt?' | '+e.repliedAt:'')+'; review isi dan status manual.');
  else if(e.status==='delivery_review')noteOnly('response','Notifikasi kegagalan/penerusan terdeteksi: '+(e.deliveryId||'thread')+'; review manual.');
  else if(e.status==='thread_review')noteOnly('response','Ada pesan masuk dalam thread; review manual.');
  // Follow-up only for clear SENT, never for a failure/reply or closed/bounced prospect.
  if(!row.followup_date&&e.status==='sent_verified'&&!['bounced','replied','interested'].includes(row.status))input.followup_date=followupAfter(e.sentAt);
 }else if(e.kind==='draft'){
  if(!ID(e.draftId)||row.sent_at||row.message_id||row.thread_id||!['research','verified','draft_ready','approved'].includes(row.status))return null;
  if(row.draft_id&&row.draft_id!==e.draftId)return null;
  if(!row.draft_id)input.draft_id=e.draftId;
 }else return null;
 checked('cc','Mandatory CC terverifikasi dari Gmail '+e.kind.toUpperCase()+'.');
 noteOnly('template','Subjek cocok dengan template Corporate Outreach; review personalisasi/signature tetap manual.');
 if(e.pdfs)noteOnly('attachments','Kedua PDF marketing kit terdeteksi dari nama/MIME/ukuran lampiran; review isi tetap manual.');
 if(Object.keys(checks).length)input.checklist=checks;
 const recordTime=e.kind==='sent'&&!row.sent_at;
 const recordReply=unified&&e.kind==='sent'&&e.status==='reply_review'&&ID(e.replyId)&&Number.isFinite(Date.parse(e.repliedAt))&&Date.parse(e.repliedAt)>Date.parse(e.sentAt)&&!row.replied_at;
 // Preserve existing approval gate and normal transitions. Historical evidence never fabricates approval.
 if(unified&&e.kind==='sent'&&e.status==='sent_verified'&&row.status==='approved'&&['contact','duplicate','template','attachments','cc','approval'].every(k=>current[k]?.done===true)&&row.source_url)input.status='sent';
 if(unified&&e.kind==='sent'&&e.status==='reply_review'&&row.status==='sent'&&(recordReply||row.replied_at)&&row.source_url&&current.contact?.done===true)input.status='replied';
 if(!Object.keys(input).length&&!recordTime&&!recordReply)return null;
 const patch=core.update(input,row,actor);
 if(recordTime)patch.sent_at=e.sentAt;
 if(recordReply)patch.replied_at=e.repliedAt;
 else if(input.status==='replied'&&row.replied_at)delete patch.replied_at;
 return patch;
}
// Keyset pagination avoids offset drift on concurrent inserts/deletes. Read to an empty page
// rather than assuming a short page is final (PostgREST can enforce its own max rows).
async function readProspects(rest){
 const rows=[];let cursor='';
 for(let page=0;page<MAX_PAGES;page++){
  const batch=await rest('GET','/pxl_corp_prospects?order=id.asc&limit='+PAGE_SIZE+(cursor?'&id=gt.'+cursor:''));
  if(!Array.isArray(batch)||batch.length>PAGE_SIZE)throw err(503,'Halaman prospect tidak valid; database tidak diubah.');
  if(!batch.length)return rows;
  for(const row of batch){
   if(!UUID(row?.id)||row.id.toLowerCase()<=cursor)throw err(503,'Urutan prospect berubah/tidak valid; database tidak diubah.');
   cursor=row.id.toLowerCase();rows.push(row);
   if(rows.length>MAX_ITEMS)throw err(409,'Batas pengaman '+MAX_ITEMS+' prospect tercapai; database tidak diubah.');
  }
 }
 throw err(409,'Batas halaman prospect tercapai; database tidak diubah.');
}
async function readGmailHits(gmail,token,path,key,q){
 const hits=[],ids=new Set(),tokens=new Set();let pageToken;
 for(let page=0;page<MAX_PAGES;page++){
  const data=await gmail(token,path,{q,maxResults:PAGE_SIZE,...(pageToken?{pageToken}:{})});
  if(!data||typeof data!=='object'||Array.isArray(data)||(data[key]!==undefined&&!Array.isArray(data[key])))throw err(503,'Halaman Gmail tidak valid; database tidak diubah.');
  for(const hit of data[key]||[]){
   if(!ID(hit?.id)||ids.has(hit.id))throw err(503,'Referensi Gmail berulang/tidak valid; jalankan ulang sync. Database tidak diubah.');
   ids.add(hit.id);hits.push(hit);
   if(hits.length>MAX_ITEMS)throw err(409,'Batas pengaman '+MAX_ITEMS+' bukti Gmail per kategori tercapai; database tidak diubah.');
  }
  if(data.nextPageToken===undefined||data.nextPageToken===null||data.nextPageToken==='')return hits;
  if(typeof data.nextPageToken!=='string'||tokens.has(data.nextPageToken))throw err(503,'Token halaman Gmail berulang/tidak valid; database tidak diubah.');
  pageToken=data.nextPageToken;tokens.add(pageToken);
 }
 throw err(409,'Batas halaman Gmail tercapai; database tidak diubah.');
}
async function collect({gmail,access,rest,account,cc,followupAfter,core,actor,apply,unified=false}){
 const token=await access();
 const rows=await readProspects(rest);
 const active=rows.filter(r=>!skip.has(r.status));
 const emails=new Map(active.map(r=>[String(r.email||'').toLowerCase(),r]));
 const list=await readGmailHits(gmail,token,'/messages','messages','in:sent from:'+account+' subject:"Perkenalan Perusahaan"');
 const drafts=await readGmailHits(gmail,token,'/drafts','drafts','subject:"Perkenalan Perusahaan"');
 const sm=new Map(),dm=new Map();
 function add(map,email,x){if(emails.has(email))map.set(email,[...(map.get(email)||[]),x])}
 for(const hit of list){
  if(!ID(hit.id))throw err(503,'Referensi Gmail tidak valid.');
  const m=await gmail(token,'/messages/'+hit.id,{format:'full'});
  if(m?.id!==hit.id)throw err(503,'Referensi pesan berubah; database tidak diubah.');
  const email=match(m,'SENT',account,cc);if(email)add(sm,email,m);
 }
 for(const hit of drafts){
  if(!ID(hit.id))throw err(503,'Referensi draft tidak valid.');
  const d=await gmail(token,'/drafts/'+hit.id,{format:'full'});
  if(d.id!==hit.id)throw err(503,'Referensi draft berubah.');
  const email=match(d.message||{},'DRAFT',account,cc);if(email)add(dm,email,d);
 }
 const results=[],plans=[];
 for(const row of active){
  const email=String(row.email||'').toLowerCase(),ss=sm.get(email)||[],ds=dm.get(email)||[];
  if(!ss.length&&!ds.length)continue;
  const item={company:row.company_name,email};
  if(ss.length>1||ds.length>1){results.push({...item,status:'review_required',reason:'Lebih dari satu bukti; review manual.'});continue}
  let e;
  if(ss.length){
   const m=ss[0],thread=await gmail(token,'/threads/'+m.threadId,{format:'metadata'});
   e=sentEvidence(m,thread,email,account);
   if(ds.length)e.draftAlsoExists=true;
  }else{
   const d=ds[0];e={kind:'draft',status:'draft_verified',draftId:d.id,pdfs:hasMarketingKit(d.message.payload)};
  }
  const result={...item,...e,monitoringStatus:row.status};results.push(result);
  if(!UUID(row.id)||!Number.isSafeInteger(row.revision)){result.action='review_required';continue}
  try{
   const patch=buildPatch(row,e,actor,core,followupAfter,unified);
   if(patch){plans.push({row,patch,result});result.action='ready'}
   else result.action='unchanged_or_review';
  }catch{result.action='review_required'}
 }
 // All reads completed. Existing audit trigger + optimistic revision guard.
 let updated=0,failed=0;
 if(apply)for(const p of plans){
  try{
   const out=await rest('PATCH','/pxl_corp_prospects?id=eq.'+p.row.id+'&revision=eq.'+p.row.revision+'&status=eq.'+p.row.status,p.patch);
   if(!Array.isArray(out)||out.length!==1)throw Error('Conflict');
   p.result.action='updated';updated++;
  }catch{p.result.action='failed';failed++}
 }
 return {checkedAt:new Date().toISOString(),mode:apply?'checklist_sync':'checklist_preview',prospectsScanned:rows.length,activeProspects:active.length,sentHits:list.length,draftHits:drafts.length,matched:results.length,ready:plans.length,updated,failed,rows:results};
}
module.exports={collect,buildPatch,match,sentEvidence,attachments};
