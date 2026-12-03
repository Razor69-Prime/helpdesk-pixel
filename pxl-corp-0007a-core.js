'use strict';
// Monitoring only; never sends mail or modifies CRM.
const CC='contact@pixelsolusindo.com';
const STAGES=['research','verified','draft_ready','approved','sent','replied','interested','closed','converted','bounced','do_not_contact'];
const CHECKLIST={contact:'Verifikasi kontak dan sumber publik',duplicate:'Periksa duplikasi dan Do Not Contact',template:'Review template, personalisasi dan signature',attachments:'Review kedua PDF marketing kit',cc:'Verifikasi Mandatory CC',approval:'Persetujuan manajemen',sent:'Verifikasi bukti pengiriman Gmail',response:'Periksa respons Gmail',followup:'Evaluasi jadwal follow-up',evaluation:'Evaluasi hasil / konversi CRM'};
const READY=['contact','duplicate','template','attachments','cc','approval'];
const NEXT={research:['verified','closed','do_not_contact'],verified:['draft_ready','closed','do_not_contact'],draft_ready:['verified','approved','closed','do_not_contact'],approved:['draft_ready','sent','closed','do_not_contact'],sent:['replied','bounced','closed','do_not_contact'],replied:['interested','closed','do_not_contact'],interested:['converted','closed','do_not_contact'],bounced:['closed','do_not_contact'],closed:['do_not_contact'],converted:['do_not_contact'],do_not_contact:[]};
const canView=u=>!!u&&String(u.role||'').trim().toLowerCase()==='superadmin'&&u.is_active!==false;
const str=(v,n)=>String(v??'').trim().slice(0,n);
const fail=msg=>{const e=Error(msg);e.status=400;throw e};
function date(v){if(!v)return null;if(!/^\d{4}-\d{2}-\d{2}$/.test(v)||Number.isNaN(Date.parse(v+'T00:00:00Z'))||new Date(v+'T00:00:00Z').toISOString().slice(0,10)!==v)fail('Tanggal tidak valid');return v;}
function email(v){const s=str(v,254).toLowerCase();if(!/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(s))fail('Email bisnis tidak valid');return s;}
function source(v){const s=str(v,2000);if(!s)return null;try{const u=new URL(s);if(!['http:','https:'].includes(u.protocol)||u.username||u.password)throw Error();return u.href}catch{fail('Source URL harus HTTP/HTTPS yang valid')}}
function ref(v){const s=str(v,160);if(s&&!/^[a-zA-Z0-9_-]+$/.test(s))fail('Gmail ID tidak valid');return s||null}
function actor(u){if(!canView(u)||!u.id)fail('Identitas Superadmin tidak valid');return str(u.id,160)}
function create(input,u){const name=str(input.company_name,200);if(!name)fail('Nama perusahaan wajib');const score=Number(input.lead_score??0);if(!Number.isInteger(score)||score<0||score>100)fail('Lead score harus 0–100');return {company_name:name,email:email(input.email),sector:str(input.sector,120),region:str(input.region,120),source_url:source(input.source_url),lead_score:score,status:'research',cc:CC,notes:str(input.notes,2000),updated_by:actor(u)};}
function update(input,old,u,now=new Date().toISOString()){
 const out={updated_by:actor(u)};const status=input.status??old.status;if(!STAGES.includes(status)||status!==old.status&&!NEXT[old.status]?.includes(status))fail('Transisi status tidak diizinkan');
 if(input.checklist!==undefined){if(!input.checklist||typeof input.checklist!=='object'||Array.isArray(input.checklist))fail('Checklist tidak valid');const c={...(old.checklist||{})};for(const [k,v] of Object.entries(input.checklist)){if(!Object.hasOwn(CHECKLIST,k)||typeof v?.done!=='boolean')fail('Checklist tidak valid');if(v.done!==!!c[k]?.done||str(v.note,500)!==str(c[k]?.note,500))c[k]={done:v.done,note:str(v.note,500),actor:out.updated_by,at:now};}out.checklist=c;}
 const c=out.checklist||old.checklist||{};const done=k=>c[k]?.done===true;
 if(input.source_url!==undefined)out.source_url=source(input.source_url);
 if(input.notes!==undefined)out.notes=str(input.notes,2000);
 if(input.followup_date!==undefined)out.followup_date=date(input.followup_date);
 if(input.draft_id!==undefined)out.draft_id=ref(input.draft_id);
 if(input.message_id!==undefined)out.message_id=ref(input.message_id);
 if(input.thread_id!==undefined)out.thread_id=ref(input.thread_id);
 if(input.crm_reference!==undefined)out.crm_reference=str(input.crm_reference,160)||null;
 if(input.lead_score!==undefined){const n=Number(input.lead_score);if(!Number.isInteger(n)||n<0||n>100)fail('Lead score harus 0–100');out.lead_score=n;}
 const value=k=>Object.hasOwn(out,k)?out[k]:old[k];
 if(['verified','draft_ready','approved','sent','replied','interested','converted'].includes(status)&&(!done('contact')||!value('source_url')))fail('Verifikasi kontak dan sumber wajib');
 if(['draft_ready','approved'].includes(status)&&!value('draft_id'))fail('Gmail draft ID wajib');
 if(['approved','sent'].includes(status)&&!READY.every(done))fail('Checklist pra-pengiriman wajib lengkap');
 if(['sent','replied','interested','converted','bounced'].includes(status)&&(!value('message_id')||!value('thread_id')||!done('sent')))fail('Bukti Gmail Message ID, Thread ID dan checklist sent wajib');
 if(['replied','interested','converted'].includes(status)&&!done('response'))fail('Checklist respons wajib');
 if(status==='converted'&&(!value('crm_reference')||!done('evaluation')))fail('Referensi CRM manual dan evaluasi wajib');
 if(status==='do_not_contact'&&!String(value('notes')||'').trim())fail('Catatan Do Not Contact wajib');
 if(['closed','converted','bounced','do_not_contact'].includes(status))out.followup_date=null;
 if(status!==old.status){out.status=status;if(status==='sent'&&!old.sent_at)out.sent_at=now;if(status==='replied'&&!old.replied_at)out.replied_at=now;}
 return out;
}
function summary(rows,today){const sent=rows.filter(x=>x.sent_at).length,replied=rows.filter(x=>x.replied_at).length;return {total:rows.length,verified:rows.filter(x=>x.checklist?.contact?.done&&x.source_url).length,draft_ready:rows.filter(x=>x.status==='draft_ready').length,approved:rows.filter(x=>x.status==='approved').length,sent,replied,interested:rows.filter(x=>x.status==='interested').length,converted:rows.filter(x=>x.status==='converted').length,bounced:rows.filter(x=>x.status==='bounced').length,do_not_contact:rows.filter(x=>x.status==='do_not_contact').length,followup_due:rows.filter(x=>x.followup_date&&x.followup_date<=today&&!['closed','converted','bounced','do_not_contact'].includes(x.status)).length,response_rate:sent?Math.round(replied/sent*1000)/10:null};}
const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Makassar',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
module.exports={CC,STAGES,CHECKLIST,NEXT,canView,create,update,summary,today};
