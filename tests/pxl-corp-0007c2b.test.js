'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs/promises'),path=require('node:path'),os=require('node:os');
const mod=require('../pxl-corp-0007c2-gmail'),core=require('../pxl-corp-0007a-core');
const actor={id:'mock-admin',role:'Superadmin',is_active:true};
const stamp='2026-12-08T02:44:09.000Z';
const approved={id:'d6cd9874-8492-42a1-9f17-53e09dc480c1',email:'sales@example.com',company_name:'Example',status:'approved',revision:4,source_url:'https://example.com/contact',draft_id:'draft1',checklist:Object.fromEntries(['contact','duplicate','template','attachments','cc','approval'].map(k=>[k,{done:true}]))};
const evidence={messageId:'msg1',threadId:'thread1',sentAt:stamp,status:'sent_verified'};
const message={id:'msg1',threadId:'thread1',internalDate:String(Date.parse(stamp)),labelIds:['SENT'],payload:{headers:[{name:'From',value:mod.ACCOUNT},{name:'To',value:approved.email},{name:'Cc',value:core.CC},{name:'Subject',value:'Perkenalan Perusahaan & Penawaran Kerja Sama – Pixel Solusindo'}]}};
test('actual Gmail timestamp and H+7 WITA',()=>{const x=mod.planSent(approved,evidence,actor,core);assert.equal(x.status,'sent');assert.equal(x.sent_at,stamp);assert.equal(x.followup_date,'2026-12-15');assert.equal(x.checklist.sent.done,true);assert.equal(x.updated_by,actor.id);assert.equal(mod.followupAfter('2026-12-08T17:00:00Z'),'2026-12-16')});
test('preserve existing followup and reject unapproved or conflicting records',()=>{assert.equal(mod.planSent({...approved,followup_date:'2026-12-20'},evidence,actor,core).followup_date,'2026-12-20');for(const status of ['draft_ready','sent','replied','bounced','closed','converted','do_not_contact'])assert.equal(mod.planSent({...approved,status},evidence,actor,core),null);assert.equal(mod.planSent({...approved,message_id:'different'},evidence,actor,core),null);assert.equal(mod.planSent(approved,{...evidence,sentAt:'invalid'},actor,core),null);assert.throws(()=>mod.planSent({...approved,checklist:{}},evidence,actor,core))});
async function scenario(kind){
 const root=await fs.mkdtemp(path.join(os.tmpdir(),'pxl-c2b-mock-'));try{
  await fs.chmod(root,0o700);
  await fs.writeFile(path.join(root,'client.json'),JSON.stringify({client_id:'123-mock.apps.googleusercontent.com',client_secret:'mock'}),{mode:0o600});
  await fs.writeFile(path.join(root,'token.json'),JSON.stringify({account:mod.ACCOUNT,scope:mod.SCOPE,refresh_token:'mock'}),{mode:0o600});
  const routes=new Map(),calls=[],writes=[];
  const app={get:(p,...h)=>routes.set('GET '+p,h),post:(p,...h)=>routes.set('POST '+p,h)},auth=()=>{},guard=()=>{};
  const fetcher=async(url,opt)=>{url=String(url);calls.push({url,method:opt.method});
   if(url==='https://oauth2.googleapis.com/token')return {ok:true,json:async()=>({access_token:'mock',scope:mod.SCOPE})};
   assert.equal(opt.method,'GET');
   if(url.endsWith('/profile'))return {ok:true,json:async()=>({emailAddress:mod.ACCOUNT})};
   if(url.includes('/messages?'))return {ok:true,json:async()=>({messages:kind==='empty'?[]:[{id:'msg1'}]})};
   if(url.includes('/messages/msg1?'))return {ok:true,json:async()=>message};
   if(url.includes('/threads/thread1?'))return kind==='gmail_error'?{ok:false}:{ok:true,json:async()=>({messages:[message,...(kind==='bounce'?[{internalDate:String(Date.parse(stamp)+1000),payload:{headers:[{name:'From',value:'mailer-daemon@example.com'},{name:'Subject',value:'Delivery Status Notification (Failure)'}]}}]:[])]})};
   throw Error('Unexpected endpoint')};
  let rows=[approved];
  const rest=async(method,p,body)=>{if(method==='GET')return rows;assert.equal(method,'PATCH');assert(p.includes('revision=eq.4')&&p.includes('status=eq.approved'));writes.push(body);if(kind==='conflict')return [];rows=[{...approved,...body,revision:5}];return rows};
  mod.install(app,{db:{getUsers:async()=>[actor]},requireAuth:auth,guard,rest,core,fetcher,root});
  const pre='/api/corporate-outreach/gmail',req={pxlCorpActor:actor};
  const route=(method,p)=>routes.get(method+' '+pre+p);
  assert.equal(route('POST','/sync')[0],auth);assert.equal(route('POST','/sync')[1],guard);
  const invoke=async(method,p)=>{const x={code:200,payload:null,set(){return this},status(c){this.code=c;return this},json(v){this.payload=v;return this}};await route(method,p).at(-1)(req,x);return x};
  const result=await invoke('POST',kind==='preview'?'/preview':'/sync');
  assert(calls.filter(x=>x.url.startsWith('https://gmail.googleapis.com')).every(x=>x.method==='GET'));
  if(kind==='gmail_error'){assert.equal(result.code,503);assert.equal(writes.length,0);return}
  assert.equal(result.code,200);
  if(kind==='preview'){assert.equal(result.payload.mode,'preview_only');assert.equal(writes.length,0);return}
  assert.equal(result.payload.mode,'manual_sync');
  if(kind==='success'){assert.equal(writes.length,1);assert.equal(result.payload.updated,1);assert.equal(writes[0].sent_at,stamp);const repeated=await invoke('POST','/sync');assert.equal(repeated.payload.updated,0);assert.equal(writes.length,1)}
  else if(kind==='conflict'){assert.equal(result.payload.failed,1);assert.equal(result.payload.updated,0)}
  else {assert.equal(writes.length,0);assert.equal(result.payload.updated,0);if(kind==='bounce')assert.equal(result.payload.rows[0].status,'delivery_review')}
  const s=await invoke('GET','/status');assert(s.payload.lastSync.checkedAt);assert.equal((await fs.stat(path.join(root,'last-sync.json'))).mode&0o777,0o600);
 }finally{await fs.rm(root,{recursive:true,force:true})}
}
for(const k of ['success','preview','bounce','empty','conflict','gmail_error'])test('manual sync '+k,()=>scenario(k));
