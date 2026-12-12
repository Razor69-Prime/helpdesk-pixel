'use strict';
// PXL-CORP-0007C2A: isolated OAuth and read-only Gmail evidence preview.
// Gmail GET only; explicit manual sync may update validated monitoring records, never CRM or Gmail.
const fs=require('node:fs/promises'),path=require('node:path'),crypto=require('node:crypto');
const SCOPE='https://www.googleapis.com/auth/gmail.readonly';
const ACCOUNT='corporate.pixelsolusindo@gmail.com';
const REDIRECT='https://internal.pixelsolusindo.com/api/corporate-outreach/gmail/callback';
const PREFIX='/api/corporate-outreach/gmail';
const COOKIE='pxl_corp_oauth_binding';
const ROOT='/home/deploy/.pixelapps-corporate-gmail';
const SUBJECT='Perkenalan Perusahaan & Penawaran Kerja Sama – Pixel Solusindo';
const CC='contact@pixelsolusindo.com';
const random=()=>crypto.randomBytes(32).toString('base64url');
const hash=s=>crypto.createHash('sha256').update(s).digest('base64url');
const equal=(a,b)=>typeof a==='string'&&typeof b==='string'&&a.length===b.length&&crypto.timingSafeEqual(Buffer.from(a),Buffer.from(b));
const validId=v=>typeof v==='string'&&/^[a-zA-Z0-9_-]{1,160}$/.test(v);
const err=(status,message)=>Object.assign(new Error(message),{status});
const scopeOk=s=>typeof s==='string'&&s.trim()===SCOPE;
const emailList=s=>[...String(s||'').toLowerCase().matchAll(/[a-z0-9.!#$%&'*+/=?^_\x60{|}~-]+@[a-z0-9.-]+\.[a-z]{2,}/g)].map(x=>x[0]);
const header=(m,name)=>(m.payload?.headers||[]).find(h=>h.name.toLowerCase()===name.toLowerCase())?.value||'';
function verifiedSent(m,email){
 return validId(m.id)&&validId(m.threadId)&&m.labelIds?.includes('SENT')&&
 emailList(header(m,'From')).includes(ACCOUNT)&&
 emailList(header(m,'To')).includes(email.toLowerCase())&&
 emailList(header(m,'Cc')).includes(CC)&&header(m,'Subject').trim()===SUBJECT&&
 Number.isSafeInteger(Number(m.internalDate))&&Number(m.internalDate)>0;
}
async function privateJson(file){
 const st=await fs.lstat(file);
 if(!st.isFile()||st.isSymbolicLink()||(st.mode&0o077)!==0||(typeof process.getuid==='function'&&st.uid!==process.getuid()))throw err(503,'File konfigurasi Gmail harus privat dan milik akun aplikasi.');
 return JSON.parse(await fs.readFile(file,'utf8'));
}
function followupAfter(sentAt){
 const day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Makassar',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date(sentAt));
 const d=new Date(day+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+7);return d.toISOString().slice(0,10);
}
function planSent(row,evidence,actor,core){
 if(!['approved','sent'].includes(row.status))return null;
 if(!validId(evidence.messageId)||!validId(evidence.threadId)||!Number.isFinite(Date.parse(evidence.sentAt)))return null;
 if((row.message_id&&row.message_id!==evidence.messageId)||(row.thread_id&&row.thread_id!==evidence.threadId))return null;
 if(row.status==='sent')return null;
 const patch=core.update({status:'sent',message_id:evidence.messageId,thread_id:evidence.threadId,followup_date:row.followup_date||followupAfter(evidence.sentAt),checklist:{sent:{done:true,note:'Bukti Gmail SENT terverifikasi: '+evidence.messageId}}},row,actor);
 patch.sent_at=evidence.sentAt;return patch;
}
function install(app,{db,requireAuth,guard,rest,core,fetcher=globalThis.fetch,root=ROOT}){
 const pending=new Map();
 const configFile=path.join(root,'client.json'),tokenFile=path.join(root,'token.json'),syncFile=path.join(root,'last-sync.json');
 let previewRunning=false;
 const sendError=(res,e)=>res.status(e.status||503).json({error:e.status?e.message:'Integrasi Gmail belum tersedia. Periksa konfigurasi/otorisasi.'});
 const route=fn=>async(req,res)=>{res.set('Cache-Control','no-store');try{await fn(req,res)}catch(e){sendError(res,e)}};
 async function config(){
  let c;
  try{const st=await fs.lstat(root);if(!st.isDirectory()||st.isSymbolicLink()||(st.mode&0o077)!==0||(typeof process.getuid==='function'&&st.uid!==process.getuid()))throw err(503,'Folder konfigurasi Gmail harus privat.');c=await privateJson(configFile)}catch(e){if(e.code==='ENOENT')return null;throw e}
  if(!/^[0-9]+-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/.test(c.client_id||'')||typeof c.client_secret!=='string'||!c.client_secret)throw err(503,'Konfigurasi OAuth Client belum valid.');
  return c;
 }
 async function tokenRequest(params){
  const r=await fetcher('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:new URLSearchParams(params),signal:AbortSignal.timeout(15000),redirect:'error'});
  if(!r.ok)throw err(503,'Otorisasi Gmail gagal atau kedaluwarsa. Hubungkan kembali akun corporate.');
  return r.json();
 }
 async function gmail(access,p,query={}){
  if(!/^\/(profile|messages|messages\/[a-zA-Z0-9_-]+|threads\/[a-zA-Z0-9_-]+|drafts|drafts\/[a-zA-Z0-9_-]+)$/.test(p))throw err(400,'Operasi Gmail tidak diizinkan.');
  const url=new URL('https://gmail.googleapis.com/gmail/v1/users/me'+p);
  for(const [k,v] of Object.entries(query))url.searchParams.set(k,String(v));
  const r=await fetcher(url,{method:'GET',headers:{Authorization:'Bearer '+access},signal:AbortSignal.timeout(15000),redirect:'error'});
  if(!r.ok)throw err(503,'Pembacaan Gmail gagal. Data PixelApps tidak diubah.');
  return r.json();
 }
 async function access(){
  const c=await config();if(!c)throw err(503,'OAuth Client belum dikonfigurasi.');
  let t;try{t=await privateJson(tokenFile)}catch(e){if(e.code==='ENOENT')throw err(409,'Gmail belum terhubung.');throw e}
  if(t.account!==ACCOUNT||t.scope!==SCOPE||typeof t.refresh_token!=='string')throw err(409,'Otorisasi Gmail tidak valid. Hubungkan kembali.');
  const x=await tokenRequest({client_id:c.client_id,client_secret:c.client_secret,refresh_token:t.refresh_token,grant_type:'refresh_token'});
  if(typeof x.access_token!=='string'||(x.scope&&!scopeOk(x.scope)))throw err(503,'Scope Gmail tidak sesuai.');
  const profile=await gmail(x.access_token,'/profile');
  if(String(profile.emailAddress).toLowerCase()!==ACCOUNT)throw err(403,'Akun Gmail corporate tidak cocok.');
  return x.access_token;
 }
 async function store(t,target=tokenFile){
  const tmp=path.join(root,'.token-'+random());
  try{await fs.writeFile(tmp,JSON.stringify(t),{mode:0o600,flag:'wx'});await fs.rename(tmp,target)}finally{await fs.unlink(tmp).catch(()=>{})}
 }
 app.get(PREFIX+'/status',requireAuth,guard,route(async(req,res)=>{
  const c=await config();let stored=false;
  if(c){try{const t=await privateJson(tokenFile);stored=t.account===ACCOUNT&&t.scope===SCOPE&&!!t.refresh_token}catch(e){if(e.code!=='ENOENT')throw e}}
  let lastSync=null;if(c){try{lastSync=await privateJson(syncFile)}catch(e){if(e.code!=='ENOENT')throw e}}
  res.json({configured:!!c,authorizationStored:stored,account:ACCOUNT,scope:SCOPE,lastSync});
 }));
 app.post(PREFIX+'/connect',requireAuth,guard,route(async(req,res)=>{
  const c=await config();if(!c)throw err(503,'OAuth Client belum dikonfigurasi di server.');
  const now=Date.now();for(const [k,v] of pending)if(v.expires<=now)pending.delete(k);
  if(pending.size>=20)throw err(429,'Terlalu banyak permintaan OAuth. Coba kembali.');
  const state=random(),binding=random(),verifier=random();
  pending.set(state,{bindingHash:hash(binding),verifier,actor:String(req.pxlCorpActor.id),expires:now+600000});
  res.cookie(COOKIE,binding,{httpOnly:true,secure:true,sameSite:'lax',maxAge:600000,path:PREFIX+'/callback'});
  const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
  for(const [k,v] of Object.entries({client_id:c.client_id,redirect_uri:REDIRECT,response_type:'code',scope:SCOPE,access_type:'offline',prompt:'consent select_account',login_hint:ACCOUNT,state,code_challenge:hash(verifier),code_challenge_method:'S256'}))url.searchParams.set(k,v);
  res.json({authorizationUrl:url.href});
 }));
 app.get(PREFIX+'/callback',async(req,res)=>{
  res.set({'Cache-Control':'no-store','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; base-uri 'none'",'X-Content-Type-Options':'nosniff'});
  const page=(status,success)=>res.status(status).type('html').send('<!doctype html><html lang="id"><meta charset="utf-8"><title>PixelApps Gmail</title><h2>'+ (success?'Otorisasi Gmail corporate berhasil':'Otorisasi Gmail tidak berhasil') +'</h2><p>Tutup tab ini dan kembali ke Corporate Outreach, lalu tekan Cek Koneksi Gmail.</p><a href="/">Kembali ke PixelApps</a></html>');
  try{
   const state=req.query?.state,p=typeof state==='string'?pending.get(state):null;
   if(!p||p.expires<Date.now())return page(400,false);
   const binding=String(req.headers.cookie||'').split(';').map(s=>s.trim()).find(s=>s.startsWith(COOKIE+'='))?.slice(COOKIE.length+1);
   if(!binding||!equal(hash(binding),p.bindingHash))return page(400,false);
   pending.delete(state);res.clearCookie(COOKIE,{httpOnly:true,secure:true,sameSite:'lax',path:PREFIX+'/callback'});
   if(req.query.error||typeof req.query.code!=='string'||!req.query.code)return page(400,false);
   const users=await db.getUsers();if(!core.canView(users.find(u=>String(u.id)===p.actor)))return page(403,false);
   const c=await config();if(!c)return page(503,false);
   const t=await tokenRequest({client_id:c.client_id,client_secret:c.client_secret,code:req.query.code,code_verifier:p.verifier,redirect_uri:REDIRECT,grant_type:'authorization_code'});
   if(!scopeOk(t.scope)||typeof t.access_token!=='string'||typeof t.refresh_token!=='string')return page(403,false);
   const profile=await gmail(t.access_token,'/profile');if(String(profile.emailAddress).toLowerCase()!==ACCOUNT)return page(403,false);
   await store({account:ACCOUNT,scope:SCOPE,refresh_token:t.refresh_token,connected_at:new Date().toISOString()});
   return page(200,true);
  }catch{return page(503,false)}
 });
 app.post(PREFIX+'/check',requireAuth,guard,route(async(req,res)=>{await access();res.json({connected:true,account:ACCOUNT,checkedAt:new Date().toISOString()})}));
 async function scan(req,res,apply){
  if(previewRunning)throw err(409,'Pemeriksaan Gmail masih berjalan.');
  previewRunning=true;
  try{
   const a=await access();
   const rows=await rest('GET','/pxl_corp_prospects?order=id.asc&limit=101');
   if(!Array.isArray(rows)||rows.length>100)throw err(409,'Preview batch dibatasi 100 prospect. Tidak ada data yang diubah.');
   const results=[],plans=[];
   for(const row of rows){
    if(['closed','converted','do_not_contact'].includes(row.status))continue;
    const email=String(row.email||'').toLowerCase();if(!/^[a-z0-9._+%-]+@[a-z0-9.-]+\.[a-z]{2,}$/.test(email))continue;
    const list=await gmail(a,'/messages',{q:'in:sent to:'+email,maxResults:25});
    const matches=[];
    for(const hit of list.messages||[]){if(!validId(hit.id))continue;const m=await gmail(a,'/messages/'+hit.id,{format:'metadata'});if(verifiedSent(m,email))matches.push(m)}
    if(list.nextPageToken||matches.length>1){results.push({company:row.company_name,email,status:'review_required',reason:'Beberapa pesan atau hasil pencarian melebihi batas; periksa manual.'});continue}
    if(!matches.length){results.push({company:row.company_name,email,status:'not_verified'});continue}
    const m=matches[0],thread=await gmail(a,'/threads/'+m.threadId,{format:'metadata'});
    const later=(thread.messages||[]).filter(x=>Number(x.internalDate)>Number(m.internalDate)&&!x.labelIds?.includes('SENT')&&!x.labelIds?.includes('DRAFT'));
    const delivery= later.some(x=>/delivery status notification|undeliver|delivery failure|mail delivery failed/i.test(header(x,'Subject'))||emailList(header(x,'From')).some(v=>/^(mailer-daemon|postmaster)@/.test(v)));
    const response=later.some(x=>emailList(header(x,'From')).includes(email));
    const evidence={company:row.company_name,email,status:delivery?'delivery_review':response?'reply_review':'sent_verified',messageId:m.id,threadId:m.threadId,sentAt:new Date(Number(m.internalDate)).toISOString()};
    results.push(evidence);
    // Do not automatically interpret ambiguous DSNs or replies; record only unambiguous SENT.
    // On failure/reply evidence, leave the entire prospect unchanged for manual review.
    if(apply&&evidence.status==='sent_verified'){
     try{const patch=planSent(row,evidence,req.pxlCorpActor,core);if(patch)plans.push({row,patch,evidence});else evidence.applied='unchanged'}catch{evidence.applied='review_required'}
    }
   }
   // Complete all Gmail reads before any database write. Optimistic revision guard preserves concurrent edits.
   let updated=0,failed=0;
   if(apply)for(const p of plans){
    try{
     if(!/^[0-9a-f-]{36}$/i.test(p.row.id)||!Number.isSafeInteger(p.row.revision))throw Error('Invalid row');
     const changed=await rest('PATCH','/pxl_corp_prospects?id=eq.'+p.row.id+'&revision=eq.'+p.row.revision+'&status=eq.approved',p.patch);
     if(!Array.isArray(changed)||changed.length!==1)throw Error('Conflict');
     p.evidence.applied='updated';updated++;
    }catch{p.evidence.applied='failed';failed++}
   }
   const checkedAt=new Date().toISOString();
   let historySaved=true;
   if(apply){try{await store({checkedAt,updated,failed,review:results.filter(x=>['delivery_review','reply_review','review_required'].includes(x.status)||x.applied==='review_required').length},syncFile)}catch{historySaved=false}}
   res.json({checkedAt,mode:apply?'manual_sync':'preview_only',rows:results,updated,failed,historySaved});
  }finally{previewRunning=false}
 }
 const checklistScan=async(req,res,apply)=>{
  if(previewRunning)throw err(409,'Pemeriksaan Gmail masih berjalan.');
  previewRunning=true;
  try{
   const result=await require('./pxl-corp-0007c4-checklist').collect({gmail,access,rest,account:ACCOUNT,cc:CC,followupAfter,core,actor:req.pxlCorpActor,apply,unified:true});
   if(apply){try{await store({checkedAt:result.checkedAt,updated:result.updated,failed:result.failed,review:result.rows.filter(x=>/review/.test(x.status)||x.action==='review_required').length,mode:'unified'},syncFile);result.historySaved=true}catch{result.historySaved=false}}
   res.json(result);
  }
  finally{previewRunning=false}
 };
 app.post(PREFIX+'/checklist/preview',requireAuth,guard,route((req,res)=>checklistScan(req,res,false)));
 app.post(PREFIX+'/checklist/sync',requireAuth,guard,route((req,res)=>checklistScan(req,res,true)));
 app.post(PREFIX+'/preview',requireAuth,guard,route((req,res)=>scan(req,res,false)));
 app.post(PREFIX+'/sync',requireAuth,guard,route((req,res)=>scan(req,res,true)));
}
module.exports={install,verifiedSent,scopeOk,validId,SCOPE,ACCOUNT,REDIRECT,planSent,followupAfter};
