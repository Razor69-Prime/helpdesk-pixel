'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const mod=require('../pxl-corp-0007c4-checklist'),core=require('../pxl-corp-0007a-core'),gmailmod=require('../pxl-corp-0007c2-gmail');
const actor={id:'mock-admin',role:'superadmin'};
const stamp='2026-12-11T02:05:44.000Z',email='info@example.com';
const row={id:'d6cd9874-8492-42a1-9f17-53e09dc480c1',revision:1,company_name:'Example',email,status:'research',source_url:'https://example.com',checklist:{}};
const sent={kind:'sent',status:'sent_verified',messageId:'msg1',threadId:'thread1',sentAt:stamp,pdfs:true};
const patch=(r,e)=>mod.buildPatch(r,e,actor,core,gmailmod.followupAfter);
test('historical SENT records evidence, actual time, H+7, never approval or status',()=>{const p=patch(row,sent);assert.equal(p.sent_at,stamp);assert.equal(p.message_id,'msg1');assert.equal(p.followup_date,'2026-12-18');assert.equal(p.checklist.sent.done,true);assert.equal(p.checklist.cc.done,true);assert.equal(p.checklist.attachments.done,false);assert.equal(p.checklist.template.done,false);assert.equal(p.checklist.approval,undefined);assert.equal(p.status,undefined);assert.equal(patch({...row,...p,revision:2},sent),null)});
test('reply and delivery review; no automatic status or follow-up',()=>{let p=patch(row,{...sent,status:'reply_review',replyId:'r1'});assert.equal(p.checklist.response.done,true);assert.equal(p.followup_date,undefined);assert.equal(p.status,undefined);p=patch(row,{...sent,status:'delivery_review',deliveryId:'dsn1'});assert.equal(p.checklist.response.done,false);assert.equal(p.followup_date,undefined);assert.equal(p.sent_at,stamp)});
test('draft uses actual draft ID, no sent or approval',()=>{const p=patch(row,{kind:'draft',draftId:'r-123',pdfs:true});assert.equal(p.draft_id,'r-123');assert.equal(p.sent_at,undefined);assert.equal(p.checklist.sent,undefined);assert.equal(p.status,undefined);assert.equal(p.checklist.approval,undefined)});
test('conflicts, DNC, completed reviews preserved',()=>{assert.equal(patch({...row,message_id:'different'},sent),null);assert.equal(patch({...row,status:'do_not_contact'},sent),null);const p=patch({...row,checklist:{approval:{done:true,note:'manual'},attachments:{done:true,note:'reviewed'}}},sent);assert.equal(p.checklist.approval.note,'manual');assert.equal(p.checklist.attachments.note,'reviewed')});
const headers=[{name:'From',value:gmailmod.ACCOUNT},{name:'To',value:email},{name:'Cc',value:core.CC},{name:'Subject',value:'Perkenalan Perusahaan & Penawaran Kerja Sama – Pixel Solusindo'}];
const message={id:'msg1',threadId:'thread1',labelIds:['SENT'],internalDate:String(Date.parse(stamp)),payload:{headers,parts:['PXL-CORP-0004_R2_Product_Catalog_No_Price.pdf','PXL-CORP-0004_R2_Corporate_Profile_and_Solutions.pdf'].map(filename=>({filename,mimeType:'application/pdf',body:{size:123}}))}};
test('strict recipients, CC and subject',()=>{assert.equal(mod.match(message,'SENT',gmailmod.ACCOUNT,core.CC),email);assert.equal(mod.match({...message,payload:{headers:headers.map(x=>x.name==='To'?{...x,value:email+',other@example.com'}:x)}},'SENT',gmailmod.ACCOUNT,core.CC),null);assert.equal(mod.match({...message,payload:{headers:headers.filter(x=>x.name!=='Cc')}},'SENT',gmailmod.ACCOUNT,core.CC),null)});
test('delivery notification and reply classified without auto Bounced',()=>{const later={id:'dsn1',internalDate:String(Date.parse(stamp)+1000),payload:{headers:[{name:'Subject',value:'Undelivered Mail Returned to Sender'}]}};assert.equal(mod.sentEvidence(message,{messages:[message,later]},email,gmailmod.ACCOUNT).status,'delivery_review');const reply={id:'reply1',internalDate:String(Date.parse(stamp)+1000),payload:{headers:[{name:'From',value:email}]}};assert.equal(mod.sentEvidence(message,{messages:[message,reply]},email,gmailmod.ACCOUNT).status,'reply_review')});
async function scenario(kind){
 const writes=[],calls=[];let db=[row];
 const gmail=async(a,p,q)=>{calls.push(p);if(p==='/messages')return {messages:kind==='draft' ? []:[{id:'msg1'}]};if(p==='/drafts')return {drafts:kind==='draft'?[{id:'r-123'}]:[]};if(p==='/drafts/r-123')return {id:'r-123',message:{...message,labelIds:['DRAFT']}};if(p==='/messages/msg1')return message;if(p==='/threads/thread1'){if(kind==='error')throw Error('mock Gmail error');return {messages:[message]}}throw Error(p)};
 const rest=async(m,p,b)=>{if(m==='GET')return db;assert.equal(m,'PATCH');assert.match(p,/revision=eq.1&status=eq.research/);writes.push(b);db=[{...row,...b,revision:2}];return db};
 const run=apply=>mod.collect({gmail,access:async()=> 'mock',rest,account:gmailmod.ACCOUNT,cc:core.CC,followupAfter:gmailmod.followupAfter,core,actor,apply});
 if(kind==='error'){await assert.rejects(run(true));assert.equal(writes.length,0);return}
 const pre=await run(false);assert.equal(pre.ready,1);assert.equal(writes.length,0);
 const result=await run(true);assert.equal(result.updated,1);assert.equal(writes.length,1);assert.equal(db[0].status,'research');assert.equal(db[0].checklist.approval,undefined);
 if(kind==='draft')assert.equal(db[0].draft_id,'r-123');else assert.equal(db[0].sent_at,stamp);
 const again=await run(true);assert.equal(again.updated,0);assert.equal(writes.length,1);
}
for(const k of ['sent','draft','error'])test('collect '+k,()=>scenario(k));
