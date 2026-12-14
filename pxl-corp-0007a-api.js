'use strict';
const cfg=require('./config');
const core=require('./pxl-corp-0007a-core');
const base=String(cfg.POSTGREST_URL||'').replace(/\/$/,'')+'/rest/v1';
const token=cfg.POSTGREST_KEY;
const prefix='/api/corporate-outreach';
async function rest(method,path,body,range){
 if(!cfg.POSTGREST_URL||!token)throw Error('Database monitoring belum dikonfigurasi');
 const res=await fetch(base+path,{method,cache:'no-store',signal:AbortSignal.timeout(10000),headers:{apikey:token,Authorization:'Bearer '+token,'Content-Type':'application/json',Prefer:'return=representation',...(range?{'Range-Unit':'items',Range:range}:{})},...(body!==undefined?{body:JSON.stringify(body)}:{})});
 if(!res.ok){const e=Error(res.status===409?'Data email sudah ada atau terjadi konflik.':'Database Corporate Outreach belum tersedia.');e.status=res.status===409?409:503;throw e;}
 return (await res.json())||[];
}
const uid=v=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(v||''));
module.exports=function install(app,{db,requireAuth}){
 async function guard(req,res,next){
  const u=req.session?.user;if(!core.canView(u)||!u.id)return res.status(403).json({error:'Corporate Outreach hanya untuk Superadmin.'});
  try{const users=await db.getUsers();const current=users.find(x=>String(x.id)===String(u.id));if(!core.canView(current))return res.status(403).json({error:'Akses Corporate Outreach ditolak.'});req.pxlCorpActor=current;res.set('Cache-Control','no-store');return next();}catch{return res.status(503).json({error:'Verifikasi akun tidak tersedia.'});}
 }
 require('./pxl-corp-0007c2-gmail').install(app,{db,requireAuth,guard,rest,core});
 let createTail=Promise.resolve();
 const serializeCreate=fn=>{const work=createTail.then(fn);createTail=work.catch(()=>{});return work;};
 const wrap=fn=>async(req,res)=>{try{await fn(req,res)}catch(e){res.status(e.status||503).json({error:e.status?e.message:'Corporate Outreach belum tersedia. Periksa migration/database.'})}};
 require('./pxl-corp-0007c7-wa').install(app,{requireAuth,guard,wrap,rest,prefix});
 async function read(id){if(!uid(id)){const e=Error('ID tidak valid');e.status=400;throw e;}const rows=await rest('GET','/pxl_corp_prospects?id=eq.'+id+'&limit=1');if(!rows.length){const e=Error('Prospect tidak ditemukan');e.status=404;throw e;}return rows[0];}
 app.get(prefix,requireAuth,guard,wrap(async(req,res)=>{const rows=[];for(let offset=0;offset<10000;offset+=500){const page=await rest('GET','/pxl_corp_prospects?order=id.asc&limit=500&offset='+offset);rows.push(...page);if(page.length<500){res.json({rows,summary:core.summary(rows,core.today()),checklist:core.CHECKLIST,next:core.NEXT,cc:core.CC});return;}}throw Error('Batas monitoring tercapai');}));
 require('./pxl-corp-0007c3-import').install(app,{requireAuth,guard,wrap,rest,core,prefix,serializeCreate});
 app.post(prefix,requireAuth,guard,wrap(async(req,res)=>{await serializeCreate(async()=>{const row=core.create(req.body||{},req.pxlCorpActor);res.status(201).json((await rest('POST','/pxl_corp_prospects',row))[0]);});}));
 app.patch(prefix+'/:id',requireAuth,guard,wrap(async(req,res)=>{const old=await read(req.params.id);if(Number(req.body?.revision)!==old.revision)return res.status(409).json({error:'Data berubah. Refresh dan coba kembali.'});const change=core.update(req.body||{},old,req.pxlCorpActor);const rows=await rest('PATCH','/pxl_corp_prospects?id=eq.'+old.id+'&revision=eq.'+old.revision,change);if(!rows.length)return res.status(409).json({error:'Data berubah. Refresh dan coba kembali.'});res.json(rows[0]);}));
 app.get(prefix+'/:id/history',requireAuth,guard,wrap(async(req,res)=>{const row=await read(req.params.id);const offset=Number(req.query.offset||0);if(!Number.isSafeInteger(offset)||offset<0||offset>100000)return res.status(400).json({error:'Offset tidak valid'});res.json(await rest('GET','/pxl_corp_history?prospect_id=eq.'+row.id+'&order=revision.desc&limit=50&offset='+offset));}));
};
