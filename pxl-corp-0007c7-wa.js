'use strict';
// PXL-CORP-0007C7 — isolated manual contact register. No outbound messaging API.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {DatabaseSync}=require('node:sqlite');
const HOME=path.join(os.homedir(),'.pixelapps-corporate-wa-v1','contacts.sqlite');
const bad=(message,status=400)=>Object.assign(Error(message),{status});
const idOk=x=>/^PXL-CORP-\d{5,10}$/.test(String(x||''));
const eventOk=x=>/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(x||''));
const str=(x,n)=>{if(typeof x!=='string'||x.trim().length>n)throw bad('Input tidak valid.');return x.trim()};
const clean=x=>String(x||'').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
const source=x=>{const s=str(x,2000);if(!s)return '';try{const u=new URL(s);if(!['https:','http:'].includes(u.protocol)||u.username||u.password)throw Error();return u.href}catch{throw bad('Source URL tidak valid.')}};
const number=x=>{const s=str(x,40);if(!s)return '';if(!/^\+?[0-9 ().-]+$/.test(s))throw bad('Nomor WA tidak valid.');let n=s.replace(/\D/g,'');if(n.startsWith('0'))n='62'+n.slice(1);if(!/^[1-9][0-9]{7,14}$/.test(n))throw bad('Gunakan nomor dengan kode negara.');return '+'+n};
const statuses=['Published','Confirmed','Mobile Candidate','Needs Review','No Number','Invalid'];
const consentValues=['Unknown','Opted In','Opted Out'];
const iso=()=>new Date().toISOString();
const choice=(v,allowed)=>{if(!allowed.includes(v))throw bad('Pilihan tidak valid.');return v};
function checkPrivate(file){
 const dir=fs.lstatSync(path.dirname(file)),f=fs.lstatSync(file),uid=process.getuid();
 if(!dir.isDirectory()||dir.isSymbolicLink()||dir.uid!==uid||(dir.mode&0o077)||!f.isFile()||f.isSymbolicLink()||f.uid!==uid||(f.mode&0o077))throw bad('Penyimpanan WA tidak aman.',503);
}
function open(file){checkPrivate(file);const db=new DatabaseSync(file);db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;');return db}
const sql='CREATE TABLE contacts(id TEXT PRIMARY KEY, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))) STRICT; CREATE TABLE history(seq INTEGER PRIMARY KEY, event_id TEXT UNIQUE NOT NULL, prospect_id TEXT NOT NULL REFERENCES contacts(id), at TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, channel TEXT NOT NULL, note TEXT NOT NULL, details TEXT NOT NULL CHECK(json_valid(details))) STRICT; CREATE INDEX history_contact ON history(prospect_id,seq DESC);';
function transaction(db,fn){db.exec('BEGIN IMMEDIATE');try{const result=fn();db.exec('COMMIT');return result}catch(e){db.exec('ROLLBACK');throw e}}
function init(file,seed){
 if(!Array.isArray(seed)||!seed.length||seed.length>10000)throw bad('Seed tidak valid.');
 const ids=new Set();const data=seed.map(x=>{
  const id=str(x.id,30);if(!idOk(id)||ids.has(id))throw bad('ID seed duplikat/tidak valid.');ids.add(id);
  const verification=choice(x.verification,statuses.filter(v=>v!=='Confirmed')),wa=number(x.wa),url=source(x.source);
  if(verification==='Published'&&(!wa||!url))throw bad('Bukti WA seed belum lengkap.');
  return {id,company:str(x.company,200),cluster:str(x.cluster,200),phone:str(x.phone,100),email:str(x.email,254),wa,verification,source:url,verifiedDate:str(x.verifiedDate,30),masterApproval:choice(x.masterApproval,['Pending','Approved','Hold','Rejected']),consent:'Unknown',consentProof:'',verificationProof:'',approved:false,status:'Not Contacted',lastContact:'',followup:'',revision:1};
 });
 if(fs.existsSync(file))throw bad('Database WA sudah ada; seed tidak boleh overwrite.',409);
 fs.mkdirSync(path.dirname(file),{mode:0o700,recursive:true});fs.closeSync(fs.openSync(file,'wx',0o600));
 const db=open(file);try{db.exec(sql);transaction(db,()=>{const ins=db.prepare('INSERT INTO contacts VALUES(?,?,?)');for(const r of data)ins.run(r.id,1,JSON.stringify(r))});return data.length}finally{db.close()}
}
function rows(db){return db.prepare('SELECT data FROM contacts ORDER BY id').all().map(x=>JSON.parse(x.data))}
function one(db,id){if(!idOk(id))throw bad('Prospect ID tidak valid.');const x=db.prepare('SELECT data FROM contacts WHERE id=?').get(id);if(!x)throw bad('Prospect tidak ditemukan.',404);return JSON.parse(x.data)}
function save(db,row){db.prepare('UPDATE contacts SET revision=?,data=? WHERE id=?').run(row.revision,JSON.stringify(row),row.id)}
function history(db,id,offset=0){one(db,id);return db.prepare('SELECT seq,event_id,at,actor,action,channel,note,details FROM history WHERE prospect_id=? ORDER BY seq DESC LIMIT 50 OFFSET ?').all(id,offset).map(x=>({...x,details:JSON.parse(x.details)}))}
const introduction=name=>'Yth. Bapak/Ibu Tim '+name+'.\n\nPerkenalkan, kami dari Pixel Solusindo – CV Cipta Kreasitama, penyedia solusi teknologi dan infrastruktur IT di Bali.\n\nLayanan kami meliputi CCTV & Security Solutions, AI System, Network Infrastructure, Smart Technology Solutions, Managed IT Services & Maintenance, Digital Video Display, serta IT Equipment Procurement.\n\nSesuai izin komunikasi yang telah diberikan, kami ingin memperkenalkan layanan kami sebagai calon mitra teknologi. Apabila berkenan, kami dapat menyampaikan company profile lebih lengkap.\n\nTerima kasih.\nPixel Solusindo\nwww.pixelsolusindo.com\n\nJika tidak berkenan menerima informasi lanjutan, silakan informasikan kepada kami.';
const localBlocked=r=>['Hold','Rejected'].includes(r.masterApproval)||r.consent==='Opted Out'||r.status==='Do Not Contact';
function canChat(r,all,blocked){return !blocked&&!localBlocked(r)&&r.verification==='Confirmed'&&!!r.wa&&!!r.source&&!!r.verificationProof&&r.consent==='Opted In'&&!!r.consentProof&&r.approved===true&&!all.some(x=>x.id!==r.id&&x.wa&&x.wa===r.wa)}
function day(v){v=str(v,10);if(!v)return '';if(!/^\d{4}-\d{2}-\d{2}$/.test(v)||!Number.isFinite(Date.parse(v+'T00:00:00Z'))||new Date(v+'T00:00:00Z').toISOString().slice(0,10)!==v)throw bad('Tanggal follow-up tidak valid.');return v}
function changeContact(r,input){
 if(localBlocked(r))throw bad('Prospect Hold/Do Not Contact. Perubahan izin diblokir.',409);
 const next={...r,phone:str(input.phone,100),wa:number(input.wa),verification:choice(input.verification,statuses),source:source(input.source),verificationProof:str(input.verificationProof,500),consent:choice(input.consent,consentValues),consentProof:str(input.consentProof,500),approved:input.approved===true,followup:day(input.followup||'')};
 if(next.verification==='Published'||next.verification==='Confirmed'){if(!next.wa||!next.source)throw bad('Nomor dan sumber WA wajib.')}
 if(next.verification==='Confirmed'&&!next.verificationProof)throw bad('Bukti konfirmasi nomor aktif wajib.');
 if(next.wa!==r.wa&&(next.consent!=='Unknown'||next.approved||next.verification==='Confirmed'))throw bad('Nomor berubah: simpan sebagai kandidat/Published tanpa izin dulu; konfirmasi ulang nomor baru.');
 if(next.consent==='Opted In'&&(next.verification!=='Confirmed'||!next.consentProof))throw bad('Konfirmasi nomor dan bukti opt-in wajib.');
 if(next.approved&&(next.consent!=='Opted In'||next.verification!=='Confirmed'))throw bad('Approval WA membutuhkan nomor Confirmed dan opt-in.');
 if(next.consent==='Opted Out'){next.approved=false;next.status='Do Not Contact';next.followup=''}
 if(next.wa!==r.wa||next.verification!==r.verification||next.source!==r.source)next.verifiedDate=next.wa?iso().slice(0,10):'';
 return next;
}
const events={chat_requested:['WA','Chat Requested'],sent:['WA','Sent (Manual)'],replied:['WA','Replied (Manual)'],interested:['WA','Interested'],not_interested:['WA','Not Interested'],followup:['WA','Follow-up'],phone_contacted:['Phone','Phone Contact (Manual)'],do_not_contact:['WA','Do Not Contact']};
function mutate(db,id,input,actor,blocked){
 if(!eventOk(input.eventId)||!Number.isSafeInteger(input.revision))throw bad('Referensi transaksi tidak valid.');
 actor=str(actor,160);if(!actor)throw bad('Actor wajib.');
 return transaction(db,()=>{
  const row=one(db,id),existing=db.prepare('SELECT prospect_id,action FROM history WHERE event_id=?').get(input.eventId);
  if(existing)throw bad('Aktivitas sudah tercatat. Refresh data.',409);
  if(row.revision!==input.revision)throw bad('Data berubah. Refresh dahulu.',409);
  let next={...row},action=str(input.action,30),channel='WA',note=str(input.note||'',1000),details={},url;
  if(action==='contact_updated'){
   if(blocked)throw bad('Prospect diblokir oleh status Corporate Outreach.',409);
   if(!note)throw bad('Catatan perubahan wajib.');
   next=changeContact(row,input);details={verification:next.verification,consent:next.consent,approved:next.approved};
  }else{
   if(!Object.hasOwn(events,action))throw bad('Aktivitas tidak valid.');
   channel=events[action][0];
   if(action==='do_not_contact'){if(!note)throw bad('Alasan penolakan wajib.');next.consent='Opted Out';next.approved=false;next.status='Do Not Contact';next.followup=''}
   else{
    if(blocked||localBlocked(row))throw bad('Prospect diblokir.',409);
    if(action==='phone_contacted'){if(!row.phone||!note)throw bad('Nomor telepon dan catatan hasil wajib.');next.lastContact=iso()}
    else{
     if(!canChat(row,rows(db),false))throw bad('Nomor, izin, approval WA atau duplikasi belum aman.',409);
     if(action==='chat_requested'){
      const message=str(input.message,2000);if(!message)throw bad('Pesan kosong.');
      details={number:row.wa,message};url='https://wa.me/'+row.wa.slice(1)+'?text='+encodeURIComponent(message);
     }else{
      if(!note)throw bad('Catatan konfirmasi manual wajib.');
      if(action==='sent'&&!db.prepare("SELECT 1 FROM history WHERE prospect_id=? AND action='chat_requested' AND json_extract(details,'$.number')=?").get(id,row.wa))throw bad('Siapkan chat nomor ini sebelum mencatat Sent.');
      next.lastContact=iso();
     }
     if(action==='not_interested'){next.consent='Opted Out';next.approved=false;next.followup=''}
     if(action!=='chat_requested'||row.status==='Not Contacted'||row.status==='Chat Requested')next.status=events[action][1];
    }
   }
  }
  next.revision=row.revision+1;save(db,next);
  db.prepare('INSERT INTO history(event_id,prospect_id,at,actor,action,channel,note,details) VALUES(?,?,?,?,?,?,?,?)').run(input.eventId,id,iso(),actor,action,channel,note,JSON.stringify(details));
  return {row:next,...(url?{url}:{})};
 });
}
// Read current Corporate DNC state through existing authenticated server-side REST.
// Do not read/modify Gmail or other prospect fields except these identifiers.
async function suppressed(rest){
 const all=[];let cursor='';
 for(let i=0;i<101;i++){
  const r=await rest('GET','/pxl_corp_prospects?select=id,company_name,email,status,notes&order=id.asc&limit=100'+(cursor?'&id=gt.'+cursor:''));
  if(!Array.isArray(r)||r.length>100)throw bad('Status DNC tidak dapat dipastikan.',503);
  if(!r.length)return all.filter(x=>['do_not_contact','closed'].includes(x.status));
  for(const x of r){if(!eventOk(x.id)||x.id.toLowerCase()<=cursor)throw bad('Urutan DNC tidak valid.',503);cursor=x.id.toLowerCase();all.push(x)}
 }
 throw bad('Batas pemeriksaan DNC tercapai.',503);
}
function blockedBy(row,blocked){return blocked.some(x=>(row.email&&clean(row.email)===clean(x.email))||clean(row.company)===clean(x.company_name)||String(x.notes||'').split('\n').some(l=>l.trim()==='Master ID: '+row.id))}
function install(app,{requireAuth,guard,wrap,rest,prefix,file=HOME}){
 const base=prefix+'/wa',withDb=fn=>{const db=open(file);try{return fn(db)}finally{db.close()}};
 app.get(base,requireAuth,guard,wrap(async(req,res)=>{
  const dnc=await suppressed(rest);
  res.json(withDb(db=>{const all=rows(db);return {rows:all.map(r=>({...r,blocked:localBlocked(r)||blockedBy(r,dnc),ready:canChat(r,all,blockedBy(r,dnc)),template:introduction(r.company)}))}}));
 }));
 app.get(base+'/:id/history',requireAuth,guard,wrap(async(req,res)=>{
  const offset=Number(req.query.offset||0);if(!Number.isSafeInteger(offset)||offset<0||offset>100000)throw bad('Offset tidak valid.');
  res.json(withDb(db=>history(db,req.params.id,offset)));
 }));
 app.post(base+'/:id/activity',requireAuth,guard,wrap(async(req,res)=>{
  const dnc=await suppressed(rest);const actor=String(req.pxlCorpActor.id||'');
  res.json(withDb(db=>mutate(db,req.params.id,req.body||{},actor,blockedBy(one(db,req.params.id),dnc))));
 }));
}
module.exports={install,init,open,rows,one,history,mutate,canChat,blockedBy,suppressed,introduction,HOME};
if(require.main===module){
 if(process.argv[2]!=='--init'||!process.argv[3]||!process.argv[4])throw Error('Expected --init DATABASE SEED');
 const file=path.resolve(process.argv[3]),seed=JSON.parse(fs.readFileSync(process.argv[4],'utf8'));
 console.log('Initialized WA records: '+init(file,seed));
}
