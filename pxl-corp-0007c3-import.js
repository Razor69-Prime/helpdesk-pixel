'use strict';
// PXL-CORP-0007C3: CSV import, monitoring only. No Gmail or approval mutation.
const {createHash}=require('node:crypto');
const MAX_BYTES=48*1024, MAX_ROWS=200;
const required=['company_name','email','sector','region','source_url','lead_score','verification_source','approval_source'];
function fail(message,status=400){throw Object.assign(Error(message),{status})}
function csvRows(csv){
 if(typeof csv!=='string'||!csv.trim()||Buffer.byteLength(csv,'utf8')>MAX_BYTES)fail('CSV kosong atau melebihi 48 KB.');
 csv=csv.replace(/^\uFEFF/,'');
 const rows=[];let row=[],cell='',quoted=false,closed=false;
 function field(){row.push(cell);cell='';closed=false;if(row.length>50)fail('Kolom CSV terlalu banyak.')}
 function finish(){field();if(row.some(v=>v.trim()))rows.push(row);row=[];if(rows.length>MAX_ROWS+1)fail('Maksimal 200 prospect per file.')}
 for(let i=0;i<csv.length;i++){
  const c=csv[i];
  if(quoted){if(c==='"'){if(csv[i+1]==='"'){cell+='"';i++}else{quoted=false;closed=true}}else cell+=c;continue}
  if(c===','){field();continue}
  if(c==='\n'||c==='\r'){if(c==='\r'&&csv[i+1]==='\n')i++;finish();continue}
  if(closed)fail('Format kutip CSV tidak valid.');
  if(c==='"'){if(cell!=='')fail('Format kutip CSV tidak valid.');quoted=true;continue}
  cell+=c;
 }
 if(quoted)fail('Kutip CSV belum ditutup.');
 if(cell!==''||row.length||closed)finish();
 if(rows.length<2)fail('CSV tidak berisi prospect.');
 const header=rows.shift().map(v=>v.trim().toLowerCase());
 if(new Set(header).size!==header.length||required.some(k=>!header.includes(k)))fail('Header CSV tidak sesuai template Import Prospect.');
 return rows.map((r,i)=>{if(r.length!==header.length)fail('Jumlah kolom berbeda pada baris data '+(i+1));return Object.fromEntries(header.map((k,j)=>[k,r[j].trim()]))});
}
const norm=v=>String(v??'').normalize('NFKC').toLowerCase().trim().replace(/\s+/g,' ');
const limit=(v,n,label)=>{if(String(v??'').length>n)fail(label+' terlalu panjang.');return String(v??'')};
function plan(csv,existing,actor,core){
 const input=csvRows(csv), knownEmails=new Set(existing.map(x=>norm(x.email))),knownNames=new Set(existing.map(x=>norm(x.company_name)));
 const batchEmails=new Set(),batchNames=new Set(),results=[],inserts=[];
 for(let i=0;i<input.length;i++){
  const x=input[i],display={row:i+1,company:x.company_name,email:x.email};
  try{
   const approval=norm(x.approval_source),verification=norm(x.verification_source);
   if(!['pending','hold','approved','rejected'].includes(approval))fail('Approval sumber tidak valid.');
   if(!['verified','unverified','new','rejected'].includes(verification))fail('Verifikasi sumber tidak valid.');
   if(approval==='hold'||approval==='rejected'||verification==='rejected'){
    results.push({...display,action:'hold',reason:'Tidak diimpor: Hold/Rejected dari sumber.'});continue
   }
   if(!/^\d{1,3}$/.test(x.lead_score))fail('Lead score harus angka bulat.');
   const notes=[
    'PXL-CORP-0007C3 | Import CSV | Status awal Research; approval manual wajib.',
    'Master ID: '+limit(x.master_prospect_id,100,'Master ID'),
    'Verifikasi sumber: '+x.verification_source+' | Approval sumber: '+x.approval_source,
    x.gmail_sent_at_wita?'Bukti Gmail dari CSV (BELUM diverifikasi oleh PixelApps): '+limit(x.gmail_sent_at_wita,80,'Waktu Gmail'):'',
    x.gmail_message_id?'Referensi message: '+limit(x.gmail_message_id,160,'Message ID'):'',
    x.gmail_thread_id?'Referensi thread: '+limit(x.gmail_thread_id,160,'Thread ID'):'',
    x.recommended_followup_date?'Usulan follow-up (belum dijadwalkan): '+limit(x.recommended_followup_date,30,'Follow-up'):'',
    limit(x.review_note,700,'Catatan review')
   ].filter(Boolean).join('\n');
   const row=core.create({company_name:limit(x.company_name,200,'Nama'),email:limit(x.email,254,'Email'),sector:limit(x.sector,120,'Sektor'),region:limit(x.region,120,'Wilayah'),source_url:limit(x.source_url,2000,'Source URL'),lead_score:Number(x.lead_score),notes},actor);
   if(verification==='verified'&&!row.source_url)fail('Source URL wajib untuk data Verified.');
   const e=norm(row.email),n=norm(row.company_name);
   if(knownEmails.has(e)||knownNames.has(n)||batchEmails.has(e)||batchNames.has(n)){
    results.push({...display,action:'duplicate',reason:'Nama perusahaan atau email sudah ada / duplikat dalam file.'});continue
   }
   batchEmails.add(e);batchNames.add(n);inserts.push(row);
   results.push({...display,action:'ready',reason:'Research; verifikasi dan approval tetap manual.'});
  }catch(e){results.push({...display,action:'invalid',reason:e.status===400?e.message:'Data tidak valid.'})}
 }
 const counts={total:results.length,ready:0,duplicate:0,hold:0,invalid:0};
 for(const r of results)counts[r.action]++;
 const digest=createHash('sha256').update(JSON.stringify({csv,actor:String(actor.id),results,inserts})).digest('hex');
 return {results,counts,digest,inserts};
}
async function existingRows(rest){
 const rows=[];
 for(let offset=0;offset<10000;offset+=500){
  const page=await rest('GET','/pxl_corp_prospects?select=company_name,email&order=id.asc&limit=500&offset='+offset);
  if(!Array.isArray(page))fail('Data existing tidak valid.',503);
  rows.push(...page);if(page.length<500)return rows;
 }
 fail('Batas monitoring tercapai.',503);
}
function install(app,{requireAuth,guard,wrap,rest,core,prefix,serializeCreate}){
 const prep=async req=>plan(req.body?.csv,await existingRows(rest),req.pxlCorpActor,core);
 app.post(prefix+'/import/preview',requireAuth,guard,wrap(async(req,res)=>{
  const {inserts,...result}=await prep(req);res.json(result);
 }));
 app.post(prefix+'/import/commit',requireAuth,guard,wrap(async(req,res)=>{
  await serializeCreate(async()=>{
   const p=await prep(req);
   if(typeof req.body?.digest!=='string'||req.body.digest!==p.digest)fail('Data atau CSV berubah. Jalankan Preview ulang.',409);
   if(p.counts.invalid)fail('Perbaiki data invalid sebelum import.');
   if(!p.inserts.length)fail('Tidak ada prospect baru yang dapat diimpor.');
   const inserted=await rest('POST','/pxl_corp_prospects',p.inserts);
   if(!Array.isArray(inserted)||inserted.length!==p.inserts.length)fail('Hasil import tidak dapat dipastikan. Refresh data sebelum mencoba ulang.',503);
   res.status(201).json({inserted:inserted.length,counts:p.counts});
  });
 }));
}
module.exports={csvRows,plan,install};
