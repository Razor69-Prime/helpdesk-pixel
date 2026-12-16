/* PXL-CORP-0007C5A — clean checklist display, preserve raw evidence. */
(()=>{
'use strict';
const root=()=>document.getElementById('pxl-corp-0007a-root');
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const labels={research:'Research',verified:'Verified',draft_ready:'Draft',approved:'Approved',sent:'Sent',replied:'Replied',interested:'Interested',closed:'Closed',converted:'Converted to CRM',bounced:'Bounced',do_not_contact:'Do Not Contact'};
const metrics={total:'Total Prospect',verified:'Verified',draft_ready:'Draft',approved:'Approved',sent:'Sent (termasuk percobaan gagal)',replied:'Replied',interested:'Interested',converted:'Converted to CRM',bounced:'Bounced',do_not_contact:'Do Not Contact',followup_due:'Follow-up Due',response_rate:'Response Rate'};
let state=null,epoch=0,search='',filter='all',selected=null,view='dashboard';
// Use existing token reader, but avoid the shared frontend GET cache for confidential data.
async function call(method,path,body){
 const token=await window.waitForAppToken();
 if(!token)throw Error('Sesi login belum tersedia.');
 const res=await fetch('/api/corporate-outreach'+path,{method,cache:'no-store',headers:{'Authorization':'Bearer '+token,'X-Auth-Token':token,'Content-Type':'application/json','Cache-Control':'no-cache'},...(body!==undefined?{body:JSON.stringify(body)}:{})});
 let data;try{data=await res.json()}catch{throw Error('Respons Corporate Outreach tidak valid.');}
 if(!res.ok)throw Error(data?.error||'Corporate Outreach HTTP '+res.status);return data;
}
const dt=v=>v?new Date(v).toLocaleString('id-ID',{timeZone:'Asia/Makassar'}):'—';
const alive=n=>n===epoch&&!!root()?.closest('.tab-content.active');
function clear(){epoch++;state=null;selected=null;search='';filter='all';view='dashboard';if(root())root().replaceChildren()}
function style(){if(document.getElementById('pxl-corp-0007a-style'))return;const e=document.createElement('style');e.id='pxl-corp-0007a-style';e.textContent=`
#pxl-corp-0007a-root{padding:16px;max-width:1600px;margin:auto;color:var(--text,#202632)}
#pxl-corp-0007a-root *{box-sizing:border-box} #pxl-corp-0007a-root h2,#pxl-corp-0007a-root h3{margin:0 0 10px}
#pxl-corp-0007a-root .pc-head,#pxl-corp-0007a-root .pc-bar{display:flex;gap:9px;align-items:center;flex-wrap:wrap;margin-bottom:14px}
#pxl-corp-0007a-root .pc-head{justify-content:space-between}
#pxl-corp-0007a-root .pc-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:10px;margin-bottom:16px}
#pxl-corp-0007a-root .pc-card,#pxl-corp-0007a-root .pc-panel{border:1px solid var(--border,#ddd);background:var(--surface,#fff);padding:14px;border-radius:10px;margin-bottom:12px}
#pxl-corp-0007a-root .pc-grid .pc-card{margin:0} #pxl-corp-0007a-root .pc-card strong{display:block;font-size:24px;margin-top:6px}
#pxl-corp-0007a-root .pc-muted{font-size:12px;color:var(--muted,#667085)}
#pxl-corp-0007a-root button,#pxl-corp-0007a-root input,#pxl-corp-0007a-root select,#pxl-corp-0007a-root textarea{font:inherit;color:var(--text,#222);background:var(--surface,#fff);border:1px solid var(--border,#ccc);border-radius:6px;padding:8px;max-width:100%}
#pxl-corp-0007a-root button{cursor:pointer}#pxl-corp-0007a-root button:disabled{opacity:.5;cursor:default}
#pxl-corp-0007a-root button.pc-primary{background:#b85a1e;color:#fff;border-color:#b85a1e}
#pxl-corp-0007a-root .pc-scroll{overflow-x:auto;max-width:100%}#pxl-corp-0007a-root table{border-collapse:collapse;width:100%;min-width:850px;font-size:12px}
#pxl-corp-0007a-root th,#pxl-corp-0007a-root td{text-align:left;padding:9px;border-bottom:1px solid var(--border,#ddd);vertical-align:top;overflow-wrap:anywhere}
#pxl-corp-0007a-root .pc-fields{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:10px;margin:12px 0}
#pxl-corp-0007a-root .pc-fields label{display:grid;gap:5px;font-size:12px}#pxl-corp-0007a-root .pc-fields input,#pxl-corp-0007a-root .pc-fields select,#pxl-corp-0007a-root textarea{width:100%}
#pxl-corp-0007a-root .pc-check{display:grid;grid-template-columns:auto minmax(140px,1fr) minmax(160px,1fr);gap:8px;align-items:center;padding:9px 0;border-bottom:1px solid var(--border,#ddd)}
#pxl-corp-0007a-root .pc-error{color:#b91c1c;white-space:pre-wrap}#pxl-corp-0007a-root .pc-pill{display:inline-block;padding:4px 7px;border-radius:8px;background:var(--surface2,#eee)}
@media(max-width:650px){#pxl-corp-0007a-root .pc-check{grid-template-columns:auto 1fr}#pxl-corp-0007a-root .pc-check input[type=text]{grid-column:2}}
`;document.head.append(e)}
const gmailBase='https://mail.google.com/mail/u/?authuser=corporate.pixelsolusindo%40gmail.com';
function gmailLink(folder,label){
 if(!['drafts','scheduled','sent','inbox'].includes(folder))throw Error('Folder Gmail tidak valid.');
 return '<a target="_blank" rel="noopener noreferrer" href="'+gmailBase+'#'+folder+'" style="display:inline-block;padding:8px;border:1px solid var(--border,#ccc);border-radius:6px;color:inherit;text-decoration:none">'+esc(label)+'</a>';
}
function gmailControls(){
 const r=root();if(!r)return;
 const status=r.querySelector('[data-gmail-status]'),connect=r.querySelector('[data-gmail-connect]'),check=r.querySelector('[data-gmail-check]'),preview=r.querySelector('[data-gmail-preview]'),sync=r.querySelector('[data-gmail-sync]');
 const n=epoch,live=()=>alive(n)&&status.isConnected;
 async function action(fn){const buttons=[connect,check,preview,sync];for(const b of buttons)b.disabled=true;try{await fn()}catch(e){if(live())status.textContent=e.message}finally{if(live())for(const b of buttons)b.disabled=false}}
 connect.onclick=()=>action(async()=>{const x=await call('POST','/gmail/connect',{});if(live()){const url=new URL(x.authorizationUrl);if(url.origin!=='https://accounts.google.com')throw Error('URL OAuth tidak valid.');window.location.assign(url.href)}});
 check.onclick=()=>action(async()=>{const x=await call('POST','/gmail/check',{});if(live())status.textContent='Gmail terhubung: '+x.account+' · '+dt(x.checkedAt)+' WITA'});
 function checklistResult(x,apply){
  const target=r.querySelector('[data-gmail-result]');target.replaceChildren();
  for(const item of x.rows){
   const line=document.createElement('div');line.className='pc-muted';
   line.textContent=item.company+' — '+({sent_verified:'Bukti Sent',draft_verified:'Draft terverifikasi',delivery_review:'Notifikasi gagal/penerusan; review',reply_review:'Ada balasan; review',thread_review:'Pesan masuk; review',review_required:'Perlu review'}[item.status]||item.status)+' · '+({ready:'Siap catat',updated:'Checklist diperbarui',failed:'Gagal update',unchanged_or_review:'Tidak ada perubahan / cek konflik',review_required:'Perlu review'}[item.action]||item.action||'Perlu review')+(item.pdfs?' · 2 PDF terdeteksi':'')+(item.draftAlsoExists?' · Draft lain juga ada':'');
   target.append(line);
  }
  status.textContent=(apply?'Sync Gmail: ':'Preview Sync: ')+dt(x.checkedAt)+' WITA · '+x.matched+' cocok · '+(apply?x.updated+' diperbarui · '+x.failed+' gagal':x.ready+' siap dicatat; database belum diubah')+' · Approval tetap manual.'+(apply&&x.historySaved===false?' · Riwayat sync gagal dicatat':'');
 }
 preview.onclick=()=>action(async()=>{status.textContent='Memeriksa bukti Sent dan Draft...';const x=await call('POST','/gmail/checklist/preview',{});if(live())checklistResult(x,false)});
 sync.onclick=()=>action(async()=>{
  if(!window.confirm('Sinkronkan bukti Sent/Draft, respons, CC dan follow-up dari Gmail? Status hanya mengikuti transisi existing yang valid. Persetujuan manajemen tetap manual.'))return;
  status.textContent='Sinkronisasi checklist berjalan...';
  const x=await call('POST','/gmail/checklist/sync',{});if(!live())return;
  checklistResult(x,true);
  try{const data=await call('GET','');if(live()&&Array.isArray(data.rows)&&data.checklist){state=data;draw();r.querySelector('[data-refresh-time]').textContent='Refresh PixelApps: '+dt(new Date())+' WITA'}}catch(e){if(live())status.textContent+=' · Refresh dashboard gagal: '+e.message}
 });

 call('GET','/gmail/status').then(x=>{if(live())status.textContent=!x.configured?'OAuth Client belum dikonfigurasi di server.':x.authorizationStored?('Otorisasi tersimpan; tekan Cek Koneksi Gmail.'+(x.lastSync?' · Last Gmail Sync: '+dt(x.lastSync.checkedAt)+' WITA · '+x.lastSync.updated+' diperbarui · '+x.lastSync.failed+' gagal':'')):'Gmail belum terhubung.'}).catch(e=>{if(live())status.textContent=e.message});
}
function shell(){const r=root();if(!r)return;style();r.innerHTML='<div class="pc-head"><div><h2>Corporate Outreach</h2><div class="pc-muted">Monitoring only · Superadmin · Draft First + Scheduled Send melalui Gmail.</div></div><div class="pc-bar" style="margin-bottom:0"><button type="button" data-action="export" disabled>Export Excel</button><button type="button" data-action="refresh">Refresh PixelApps</button></div></div><div class="pc-panel"><div class="pc-bar" style="margin-bottom:8px"><b>Gmail Corporate</b>'+gmailLink('drafts','Draft Gmail')+gmailLink('scheduled','Scheduled Gmail')+gmailLink('sent','Sent Gmail')+gmailLink('inbox','Inbox Gmail')+'</div><div class="pc-muted">Review dan jadwalkan pengiriman di Gmail. Gmail read-only. Satu Sync Gmail mencatat Draft, Sent, balasan dan checklist. Approval tetap manual.</div><div class="pc-bar" style="margin-top:8px"><button type="button" data-gmail-connect>Connect Gmail</button><button type="button" data-gmail-check>Cek Koneksi Gmail</button><button type="button" data-gmail-preview>Preview Sync</button><button type="button" class="pc-primary" data-gmail-sync>Sync Gmail</button></div><div class="pc-muted" data-gmail-status role="status">Memeriksa konfigurasi...</div><div data-gmail-result></div><div class="pc-muted" role="status" data-refresh-time>Refresh PixelApps: memuat...</div></div><div class="pc-bar"><button type="button" data-view="dashboard">Dashboard & Prospect</button><button type="button" data-view="checklist">Management Checklist</button><button type="button" data-view="followup">Follow-up</button><button type="button" data-view="dnc">Do Not Contact</button><button type="button" data-view="wa">WhatsApp Outreach</button></div><div id="pxl-corp-0007a-body">Memuat...</div>';r.querySelector('[data-action=refresh]').onclick=load;r.querySelector('[data-action=export]').onclick=exportExcel;gmailControls();r.querySelectorAll('[data-view]').forEach(b=>b.onclick=()=>{view=b.dataset.view;filter='all';selected=null;draw()});}
const host=()=>document.getElementById('pxl-corp-0007a-body');
async function load(){if(!root()?.closest('.tab-content.active'))return;const n=++epoch;state=null;selected=null;shell();try{const data=await call('GET','');if(!alive(n))return;if(!data||!Array.isArray(data.rows)||!data.checklist)throw Error('Respons API tidak valid.');state=data;draw();root().querySelector('[data-action=export]').disabled=false;root().querySelector('[data-refresh-time]').textContent='Refresh PixelApps: '+dt(new Date())+' WITA'}catch(e){if(alive(n)&&host()){host().textContent='Gagal memuat: '+e.message;root().querySelector('[data-refresh-time]').textContent='Refresh PixelApps gagal; data belum diperbarui.'}}}
// PXL-CORP-0007B: read-only export of the complete authorized dataset.
function makeWorkbook(data,X,stamp){
 const rows=data.rows.slice().sort((a,b)=>b.lead_score-a.lead_score||String(a.company_name||'').localeCompare(String(b.company_name||'')));
 const keys=Object.keys(data.checklist);
 const str=v=>String(v??'');
 const columns=[['ID Prospect',36],['Perusahaan',28],['Email Bisnis',38],['CC Wajib',32],['Sektor',24],['Wilayah',20],['Source URL',55],['Lead Score',13],['Status',21],['Checklist Selesai',18],['Total Checklist',16],['Follow-up Date',17],['Sent At (WITA)',23],['Replied At (WITA)',23],['Gmail Draft ID',30],['Gmail Message ID',30],['Gmail Thread ID',30],['Referensi CRM',23],['Catatan',65],['Created At (WITA)',23],['Updated At (WITA)',23],['Revisi',10],...keys.flatMap(k=>[[data.checklist[k],32],['Catatan: '+data.checklist[k],48]])];
 const values=rows.map(r=>[str(r.id),str(r.company_name),str(r.email),str(r.cc||data.cc),str(r.sector),str(r.region),str(r.source_url),Number(r.lead_score||0),labels[r.status]||str(r.status),keys.filter(k=>r.checklist?.[k]?.done===true).length,keys.length,str(r.followup_date),r.sent_at?dt(r.sent_at):'',r.replied_at?dt(r.replied_at):'',str(r.draft_id),str(r.message_id),str(r.thread_id),str(r.crm_reference),str(r.notes),r.created_at?dt(r.created_at):'',r.updated_at?dt(r.updated_at):'',Number(r.revision||0),...keys.flatMap(k=>[r.checklist?.[k]?.done===true?'Selesai':'Pending',str(r.checklist?.[k]?.note)])]);
 const wb=X.utils.book_new();
 const master=X.utils.aoa_to_sheet([columns.map(c=>c[0]),...values]);
 master['!cols']=columns.map(c=>({wch:c[1]}));
 master['!autofilter']={ref:master['!ref']};
 const summaryRows=[['CORPORATE OUTREACH — SUMMARY',''],['Export (WITA)',stamp],['Cakupan','Semua prospect; tanpa filter tampilan'],['',''],['Indikator Dashboard','Nilai'],...Object.entries(metrics).map(([k,label])=>[label,k==='response_rate'?(data.summary?.[k]==null?'—':Number(data.summary[k])/100):(data.summary?.[k]??0)]),['',''],['Status Saat Ini','Jumlah Prospect'],...Object.entries(labels).map(([key,label])=>[label,rows.filter(r=>r.status===key).length]),['Total Prospect',rows.length]];
 const summary=X.utils.aoa_to_sheet(summaryRows);
 const rateRow=6+Object.keys(metrics).indexOf('response_rate');
 if(data.summary?.response_rate!=null&&summary['B'+rateRow])summary['B'+rateRow].z='0.0%';
 summary['!cols']=[{wch:35},{wch:50}];
 X.utils.book_append_sheet(wb,summary,'Summary');X.utils.book_append_sheet(wb,master,'Master Prospect');
 return wb;
}
async function exportExcel(){
 const n=epoch,b=root()?.querySelector('[data-action=export]');if(!b||!state||b.disabled)return;
 b.disabled=true;b.textContent='Mengekspor...';
 try{
  const X=window.XLSX;if(!X?.utils?.aoa_to_sheet||!X?.writeFile)throw Error('Library Excel belum tersedia. Refresh halaman PixelApps lalu coba kembali.');
  const data=await call('GET','');if(!alive(n)||!b.isConnected)return;
  if(!data||!Array.isArray(data.rows)||!data.checklist||!data.summary)throw Error('Respons export tidak valid.');
  const now=new Date(),stamp=dt(now),day=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Makassar',year:'numeric',month:'2-digit',day:'2-digit'}).format(now);
  X.writeFile(makeWorkbook(data,X,stamp),'Corporate_Outreach_'+day+'.xlsx');
 }catch(e){if(alive(n)&&b.isConnected)window.alert('Gagal export Excel: '+e.message)}finally{if(b.isConnected){b.disabled=false;b.textContent='Export Excel'}}
}

const checklistGroups=[
 {name:'Verifikasi Prospect',keys:['contact','duplicate'],help:'Kontak publik, sumber dan pemeriksaan duplikasi'},
 {name:'Persiapan Email',keys:['template','attachments','cc'],help:'Template, dua PDF dan Mandatory CC'},
 {name:'Email Terkirim',keys:['sent'],help:'Bukti Gmail dan waktu pengiriman'},
 {name:'Respons Customer',keys:['response'],help:'Balasan Gmail dan review respons'},
 {name:'Follow-up & Evaluasi',keys:['followup','evaluation'],help:'Tindak lanjut, evaluasi dan referensi CRM'}
];
function groupProgress(row,g){
 const c=row.checklist||{},done=g.keys.filter(k=>c[k]?.done===true).length;
 return {done,total:g.keys.length,status:done===g.keys.length?'done':done||g.keys.some(k=>String(c[k]?.note||'').trim())?'partial':'pending'};
}
function gmailActivity(row){
 const c=row.checklist||{};
 if(row.status==='do_not_contact'||row.status==='closed'||row.status==='converted')return '';
 if(row.status==='bounced')return 'Bounced';
 if(row.replied_at||c.response?.done===true&&/Balasan Gmail terdeteksi:/.test(c.response?.note||''))return 'Replied';
 if(/Notifikasi kegagalan\/penerusan terdeteksi:/.test(c.response?.note||''))return 'Delivery review';
 if(/Ada pesan masuk dalam thread/.test(c.response?.note||''))return 'Response review';
 if(row.sent_at&&row.message_id&&row.thread_id)return 'Sent';
 if(row.draft_id&&!row.sent_at)return 'Draft tercatat';
 return '';
}
function groupDetail(row,g){
 if(g.keys[0]==='sent'&&row.sent_at)return dt(row.sent_at)+' WITA';
 if(g.keys[0]==='response'){
  if(row.replied_at)return 'Balasan '+dt(row.replied_at)+' WITA';
  if(gmailActivity(row)==='Replied')return 'Balasan Gmail terverifikasi; review isi';
  if(gmailActivity(row)==='Delivery review')return 'Notifikasi gagal/penerusan; review manual';
  if(gmailActivity(row)==='Response review')return 'Pesan masuk dalam thread; review manual';
 }
 if(g.keys[0]==='followup'&&row.followup_date)return 'Jadwal '+row.followup_date;
 return g.help;
}
// C5A: presentation only. Preserve raw evidence notes when the displayed text is unchanged.
function checklistDisplayNote(note){
 const raw=String(note??'');
 return raw
  .replace(/((?:Bukti )?Gmail SENT terverifikasi):\s*[a-zA-Z0-9_-]+(?:\s*\|\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z))?/gi,(_,label,stamp)=>label+(stamp&&Number.isFinite(Date.parse(stamp))?' · '+dt(stamp)+' WITA':''))
  .replace(/(Balasan Gmail terdeteksi):\s*[a-zA-Z0-9_-]+(?:\s*\|\s*(\d{4}-\d{2}-\d{2}T[0-9:.]+Z))?/gi,(_,label,stamp)=>label+(stamp&&Number.isFinite(Date.parse(stamp))?' · '+dt(stamp)+' WITA':''))
  .replace(/(Notifikasi kegagalan\/penerusan terdeteksi):\s*[a-zA-Z0-9_-]+/gi,'$1')
  .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,'referensi internal')
  .replace(/\b[0-9a-f]{16,64}\b/gi,'referensi internal');
}
function checklistNoteForSave(row,key,value){
 const original=String(row.checklist?.[key]?.note??'');
 return value===checklistDisplayNote(original)?original:value;
}

function checklistField(row,k,label){
 const c=row.checklist?.[k];
 return '<label class="pc-check"><input type="checkbox" data-check="'+esc(k)+'" '+(c?.done?'checked':'')+'><span>'+esc(label)+(c?.at?'<small class="pc-muted" style="display:block">'+esc(dt(c.at))+' WITA'+'</small>':'')+'</span><input type="text" data-note="'+esc(k)+'" maxlength="500" placeholder="Catatan checklist" value="'+esc(checklistDisplayNote(c?.note))+'"></label>';
}
function renderChecklist(row){
 return '<h3 style="margin-top:16px">Management Checklist ('+counts(row)+'/5)</h3><p class="pc-muted">Lima kelompok ringkas. Buka setiap kelompok untuk mengedit checklist asli; history tetap utuh.</p>'+checklistGroups.map(g=>{
  const p=groupProgress(row,g);
  return '<details class="pc-panel" style="padding:10px;margin-bottom:7px"><summary style="cursor:pointer;display:list-item"><b>'+esc(g.name)+'</b> <span class="pc-pill">'+esc(p.status==='done'?'Selesai':p.status==='partial'?'Sebagian / review':'Pending')+' · '+p.done+'/'+p.total+'</span><small class="pc-muted" style="display:block;margin-top:4px">'+esc(groupDetail(row,g))+'</small></summary>'+g.keys.map(k=>checklistField(row,k,state.checklist[k]||k)).join('')+'</details>';
 }).join('')+'<div class="pc-panel"><b>Persetujuan Manajemen</b><p class="pc-muted">Kontrol terpisah, wajib manual sebelum pengiriman.</p>'+checklistField(row,'approval',state.checklist.approval)+'</div>';
}

function counts(row){return checklistGroups.filter(g=>groupProgress(row,g).status==='done').length}
function draw(){if(!state||!host())return;if(view==='wa'){waDraw();return;}const r=state.rows;const s=state.summary;const today=new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Makassar',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());const list=r.filter(x=>{const q=[x.company_name,x.email,x.region,x.sector].join(' ').toLowerCase();return q.includes(search.toLowerCase())&&(view==='dnc'?x.status==='do_not_contact':view==='followup'?x.followup_date&&!['closed','converted','bounced','do_not_contact'].includes(x.status):true)&&(filter==='all'||x.status===filter)}).sort((a,b)=>view==='followup'?String(a.followup_date).localeCompare(String(b.followup_date)):b.lead_score-a.lead_score||a.company_name.localeCompare(b.company_name));
 host().innerHTML=(view==='dashboard'?'<div class="pc-grid">'+Object.entries(metrics).map(([k,v])=>'<div class="pc-card"><span class="pc-muted">'+esc(v)+'</span><strong>'+esc(s[k]==null?'—':s[k]+(k==='response_rate'?'%':''))+'</strong></div>').join('')+'</div>':'')+'<div class="pc-panel"><h3>'+esc({dashboard:'Master Prospect',checklist:'Management Checklist',followup:'Follow-up Schedule',dnc:'Do Not Contact'}[view])+'</h3><div class="pc-muted">CC wajib: '+esc(state.cc)+' · Semua status dicatat manual berdasarkan bukti Gmail.</div><div class="pc-bar"><input data-field="search" placeholder="Cari perusahaan, email, sektor" value="'+esc(search)+'"><select data-field="filter"><option value="all">Semua status</option>'+Object.entries(labels).map(([k,v])=>'<option value="'+k+'">'+esc(v)+'</option>').join('')+'</select>'+(view==='dashboard'?'<button type="button" class="pc-primary" data-action="new">Tambah Prospect</button><button type="button" data-action="import">Import Prospect</button>':'')+'<span class="pc-muted">'+list.length+' prospect</span></div><div class="pc-scroll"><table><thead><tr><th>Perusahaan / Email</th><th>Sektor / Wilayah</th><th>Score</th><th>Status</th><th>Checklist</th><th>Follow-up</th><th>Aksi</th></tr></thead><tbody>'+list.map(x=>'<tr><td><b>'+esc(x.company_name)+'</b><div class="pc-muted">'+esc(x.email)+'</div></td><td>'+esc(x.sector)+' / '+esc(x.region)+'</td><td>'+esc(x.lead_score)+'</td><td><span class="pc-pill">'+esc(labels[x.status]||x.status)+'</span>'+(gmailActivity(x)?'<div class="pc-muted"><b>Gmail: '+esc(gmailActivity(x))+'</b></div>':'')+'</td><td>'+counts(x)+'/5'+'</td><td>'+esc(x.followup_date||'—')+(x.followup_date&&x.followup_date<=today?' <b>Due</b>':'')+'</td><td><button type="button" data-edit="'+esc(x.id)+'">'+(view==='checklist'?'Checklist':'Detail')+'</button> <button type="button" data-history="'+esc(x.id)+'">History</button></td></tr>').join('')+(!list.length?'<tr><td colspan="7">'+esc(view==='followup'&&filter==='all'&&!search?'Belum ada jadwal follow-up. Tentukan tanggal melalui Detail prospect; disarankan setelah email terkirim.':'Belum ada data yang sesuai.')+'</td></tr>':'')+'</tbody></table></div></div><div id="pxl-corp-0007a-editor"></div>';
 const q=host().querySelector('[data-field=search]');q.oninput=e=>{search=e.target.value;const p=e.target.selectionStart;draw();const el=host()?.querySelector('[data-field=search]');el?.focus();el?.setSelectionRange(p,p)};const f=host().querySelector('[data-field=filter]');f.value=filter;f.onchange=e=>{filter=e.target.value;draw()};const b=host().querySelector('[data-action=new]');if(b)b.onclick=()=>edit(null);const im=host().querySelector('[data-action=import]');if(im)im.onclick=importProspects;host().querySelectorAll('[data-edit]').forEach(b=>b.onclick=()=>edit(r.find(x=>x.id===b.dataset.edit)));host().querySelectorAll('[data-history]').forEach(b=>b.onclick=()=>history(b.dataset.history));}
const editor=()=>document.getElementById('pxl-corp-0007a-editor');

function importProspects(){
 const ed=editor(),n=epoch;if(!ed)return;selected=null;
 ed.innerHTML='<div class="pc-panel"><h3>Import Prospect CSV</h3><p class="pc-muted">Maksimal 200 prospect / 48 KB. Data baru masuk Research. Hold/Rejected dan duplikasi dilewati. Tidak mengubah Gmail, approval atau status Sent.</p><p class="pc-muted">Header wajib: company_name, email, sector, region, source_url, lead_score, verification_source, approval_source. Gunakan CSV staging Corporate Outreach.</p><div class="pc-bar"><input type="file" accept=".csv,text/csv" data-import-file><button type="button" data-preview>Preview Import</button><button type="button" class="pc-primary" data-commit disabled>Import Data</button><button type="button" data-close>Tutup</button></div><div data-report role="status" class="pc-muted"></div><div data-preview-table></div></div>';
 const file=ed.querySelector('[data-import-file]'),preview=ed.querySelector('[data-preview]'),commit=ed.querySelector('[data-commit]'),close=ed.querySelector('[data-close]'),report=ed.querySelector('[data-report]'),table=ed.querySelector('[data-preview-table]');
 let csv='',digest='',ready=0,busy=false;
 const live=()=>alive(n)&&report.isConnected;
 function reset(){csv='';digest='';ready=0;commit.disabled=true;report.textContent='';table.replaceChildren()}
 file.onchange=reset;
 close.onclick=()=>{if(!busy)ed.replaceChildren()};
 function lock(v){busy=v;file.disabled=v;preview.disabled=v;close.disabled=v;commit.disabled=v||!digest||!ready}
 preview.onclick=async()=>{
  if(busy)return;reset();
  if(!file.files?.[0]){report.textContent='Pilih file CSV terlebih dahulu.';return}
  lock(true);report.textContent='Memvalidasi CSV...';
  try{
   if(file.files[0].size>48*1024)throw Error('CSV melebihi 48 KB.');
   csv=await file.files[0].text();
   const x=await call('POST','/import/preview',{csv});if(!live())return;
   const c=x.counts;report.textContent='Total '+c.total+' · Siap import '+c.ready+' · Duplikat '+c.duplicate+' · Hold/Rejected '+c.hold+' · Invalid '+c.invalid;
   table.innerHTML='<div class="pc-scroll"><table><thead><tr><th>Perusahaan</th><th>Email</th><th>Hasil</th><th>Catatan</th></tr></thead><tbody>'+x.results.map(r=>'<tr><td>'+esc(r.company)+'</td><td>'+esc(r.email)+'</td><td>'+esc(({ready:'Siap import',duplicate:'Duplikat',hold:'Dilewati',invalid:'Invalid'})[r.action]||r.action)+'</td><td>'+esc(r.reason)+'</td></tr>').join('')+'</tbody></table></div>';
   digest=c.invalid?'':x.digest;ready=c.ready;
  }catch(e){if(live())report.textContent='Gagal preview: '+e.message}finally{if(live())lock(false)}
 };
 commit.onclick=async()=>{
  if(busy||!digest||!ready||!window.confirm('Import '+ready+' prospect baru sebagai Research? Hold dan duplikasi dilewati. Tidak ada pengiriman email.'))return;
  lock(true);report.textContent='Menyimpan prospect...';
  try{
   const x=await call('POST','/import/commit',{csv,digest});if(!live())return;
   window.alert(x.inserted+' prospect berhasil diimpor. Review checklist sebelum mengubah status.');
   await load();
  }catch(e){if(live()){digest='';ready=0;report.textContent='Gagal import: '+e.message+' Jalankan Preview ulang.'}}finally{if(live())lock(false)}
 };
 ed.scrollIntoView({block:'nearest'});
}

function edit(row){selected=row?.id||null;const ed=editor();if(!ed)return;const field=(key,label,value='',type='text',extra='')=>'<label>'+esc(label)+'<input name="'+key+'" type="'+type+'" value="'+esc(value)+'" '+extra+'></label>';
 let content=row?'<h3>'+esc(row.company_name)+'</h3><p class="pc-muted">'+esc(row.email)+' · CC '+esc(state.cc)+' · Update '+esc(dt(row.updated_at))+'</p><p class="pc-muted">Konfirmasi sent: '+esc(dt(row.sent_at))+' · Konfirmasi reply: '+esc(dt(row.replied_at))+'</p>'+(gmailActivity(row)?'<p class="pc-muted"><b>Aktivitas Gmail: '+esc(gmailActivity(row))+'</b> · Status monitoring tetap terpisah.</p>':'')+(row.thread_id?'<p><a target="_blank" rel="noopener noreferrer" href="https://mail.google.com/mail/u/?authuser=corporate.pixelsolusindo%40gmail.com#all/'+encodeURIComponent(row.thread_id)+'">Buka referensi Gmail</a></p>':''):'<h3>Tambah prospect (manual)</h3>';
 content+='<form><div class="pc-fields">'+(!row?field('company_name','Nama perusahaan','','text','required maxlength="200"')+field('email','Email bisnis','','email','required maxlength="254"')+field('sector','Sektor','','text','maxlength="120"')+field('region','Kabupaten / wilayah','','text','maxlength="120"'):'')+field('source_url','Source URL',row?.source_url||'','url','maxlength="2000"')+field('lead_score','Lead score 0–100',row?.lead_score||0,'number','min="0" max="100" step="1" required')+(row?'<label>Status monitoring<select name="status">'+[row.status,...(state.next[row.status]||[])].map(k=>'<option value="'+k+'">'+esc(labels[k])+'</option>').join('')+'</select></label>'+field('draft_id','Gmail Draft ID',row.draft_id||'')+field('message_id','Gmail Message ID',row.message_id||'')+field('thread_id','Gmail Thread ID',row.thread_id||'')+field('followup_date','Follow-up date',row.followup_date||'','date')+field('crm_reference','Referensi CRM (manual)',row.crm_reference||''):'')+'</div><label>Catatan<textarea name="notes" maxlength="2000" rows="3">'+esc(row?.notes||'')+'</textarea></label>';
 if(row)content+=renderChecklist(row);
 ed.innerHTML='<div class="pc-panel">'+content+'<p class="pc-muted">Simpan hanya mencatat monitoring. Tidak melakukan aksi di Gmail, CRM atau modul lainnya.</p><div class="pc-bar"><button type="submit" class="pc-primary">Simpan monitoring</button><button type="button" data-close>Tutup</button><span class="pc-error" role="alert"></span></div></form></div>';ed.querySelector('[data-close]').onclick=()=>{selected=null;ed.replaceChildren()};const form=ed.querySelector('form'),editEpoch=epoch;form.onsubmit=async e=>{e.preventDefault();const btn=form.querySelector('[type=submit]');btn.disabled=true;const error=form.querySelector('.pc-error');error.textContent='';const data=Object.fromEntries(new FormData(form));if(row){data.revision=row.revision;data.checklist=Object.fromEntries([...form.querySelectorAll('[data-check]')].map(c=>[c.dataset.check,{done:c.checked,note:checklistNoteForSave(row,c.dataset.check,form.querySelector('[data-note="'+c.dataset.check+'"]').value)}]))}try{await call(row?'PATCH':'POST',row?'/'+encodeURIComponent(row.id):'',data);if(alive(editEpoch))await load()}catch(e){if(error.isConnected)error.textContent=e.message}finally{if(btn.isConnected)btn.disabled=false}};ed.scrollIntoView({block:'nearest'});}
async function history(id,offset=0){const ed=editor(),n=epoch;if(!ed)return;selected=id;ed.textContent='Memuat history...';try{const rows=await call('GET','/'+encodeURIComponent(id)+'/history?offset='+offset);if(!alive(n)||selected!==id||!ed.isConnected)return;ed.innerHTML='<div class="pc-panel"><div class="pc-bar"><h3>Riwayat monitoring</h3><button type="button" data-close>Tutup</button></div><p class="pc-muted">Riwayat snapshot perubahan, bukan pengiriman otomatis.</p>'+rows.map(x=>'<details><summary>Revisi '+esc(x.revision)+' · '+esc(dt(x.created_at))+' · '+esc(x.actor)+' · '+esc(labels[x.snapshot?.status]||x.action)+'</summary><pre style="white-space:pre-wrap;overflow-wrap:anywhere">'+esc(JSON.stringify(x.snapshot,null,2))+'</pre></details>').join('')+(!rows.length?'<p>Belum ada riwayat.</p>':'')+'<div class="pc-bar">'+(offset?'<button data-prev>Previous</button>':'')+(rows.length===50?'<button data-next>Next</button>':'')+'</div></div>';ed.querySelector('[data-close]').onclick=()=>{selected=null;ed.replaceChildren()};const prev=ed.querySelector('[data-prev]'),next=ed.querySelector('[data-next]');if(prev)prev.onclick=()=>history(id,Math.max(0,offset-50));if(next)next.onclick=()=>history(id,offset+50);ed.scrollIntoView({block:'nearest'})}catch(e){if(alive(n)&&selected===id)ed.textContent='Gagal memuat history: '+e.message}}

let waRenderEpoch=0;
function waDraw(){
 const el=host(),n=epoch,render=++waRenderEpoch;if(!el)return;const live=()=>alive(n)&&view==='wa'&&el.isConnected&&render===waRenderEpoch;el.textContent='Memuat WhatsApp Outreach...';
 call('GET','/wa').then(data=>{
  if(!live())return;const all=data.rows;let query='',only='all',chosen=null,contactView=null;
  const totals=[['Total kontak',all.length],['WA Published / Confirmed',all.filter(r=>['Published','Confirmed'].includes(r.verification)).length],['Siap WA',all.filter(r=>r.ready).length],['Do Not Contact / Hold',all.filter(r=>r.blocked).length]];
  el.innerHTML='<div class="pc-grid">'+totals.map(x=>'<div class="pc-card"><span class="pc-muted">'+esc(x[0])+'</span><strong>'+esc(x[1])+'</strong></div>').join('')+'</div><div class="pc-panel"><h3>WhatsApp Outreach</h3><p class="pc-muted">Telepon dan WA terpisah. Chat hanya dibuka setelah konfirmasi nomor, opt-in dan approval manual. Tidak ada pengiriman otomatis. History WA dan telepon terpisah dari Gmail.</p><div class="pc-bar"><input data-wa-search placeholder="Cari perusahaan, cluster, ID"><select data-wa-filter><option value="all">Semua kontak</option><option value="ready">Siap WhatsApp</option><option value="Published">Published</option><option value="Confirmed">Confirmed</option><option value="Mobile Candidate">Kandidat seluler</option><option value="Needs Review">Perlu review</option><option value="No Number">Tanpa nomor</option><option value="blocked">Diblokir</option></select><span data-wa-count></span></div><div class="pc-scroll"><table><thead><tr><th>Perusahaan / Cluster</th><th>Telepon</th><th>WhatsApp</th><th>Verifikasi / Izin</th><th>Status / Kontak terakhir</th><th>Aksi</th></tr></thead><tbody data-wa-list></tbody></table></div></div><div data-wa-editor></div>';
  const list=el.querySelector('[data-wa-list]'),editor=el.querySelector('[data-wa-editor]');
  const busy=(form,on)=>form.querySelectorAll('button,input,select,textarea').forEach(x=>x.disabled=on);
  const eventId=()=>{if(!window.crypto?.randomUUID)throw Error('Browser membutuhkan koneksi HTTPS.');return window.crypto.randomUUID()};
  const post=(row,payload)=>call('POST','/wa/'+encodeURIComponent(row.id)+'/activity',{...payload,revision:row.revision,eventId:eventId()});
  function waReason(r){
   if(r.blocked)return 'Kontak diblokir (Hold / Do Not Contact).';
   if(r.ready)return 'Siap membuka draft WhatsApp.';
   const reasons=[];
   if(!r.wa)reasons.push('nomor WA belum tersedia');
   if(r.verification!=='Confirmed'||!r.verificationProof)reasons.push('konfirmasi nomor aktif');
   if(!r.source)reasons.push('sumber nomor');
   if(r.consent!=='Opted In'||!r.consentProof)reasons.push('izin komunikasi dan bukti opt-in');
   if(!r.approved)reasons.push('approval WA');
   if(r.wa&&all.some(x=>x.id!==r.id&&x.wa===r.wa))reasons.push('cek duplikasi nomor');
   return 'Perlu: '+(reasons.join('; ')||'review status kontak');
  }
  function renderRows(){const matches=all.filter(r=>[r.company,r.cluster,r.id,r.phone,r.wa].join(' ').toLowerCase().includes(query)&&(only==='all'||(only==='ready'?r.ready:only==='blocked'?r.blocked:r.verification===only)));el.querySelector('[data-wa-count]').textContent=matches.length+' kontak';list.innerHTML=matches.map(r=>'<tr><td><b>'+esc(r.company)+'</b><div class="pc-muted">'+esc(r.cluster)+' · '+esc(r.id)+'</div></td><td style="white-space:nowrap">'+esc(r.phone||'—')+'</td><td style="white-space:nowrap">'+esc(r.wa||'—')+'</td><td>'+esc(r.verification)+'<div class="pc-muted">'+esc(r.consent)+(r.blocked?' · Diblokir':r.approved?' · Approved':'')+'</div><div class="pc-muted">'+esc(waReason(r))+'</div></td><td>'+esc(r.status)+'<div class="pc-muted">'+esc(r.lastContact?dt(r.lastContact)+' WITA':'—')+(r.followup?' · Follow-up '+esc(r.followup):'')+'</div></td><td><button data-wa-edit="'+esc(r.id)+'">Detail</button> <button data-wa-open="'+esc(r.id)+'" '+(r.blocked?'disabled':'')+' title="'+esc(waReason(r))+'">'+(r.ready?'WA':r.blocked?'WA':'Verifikasi WA')+'</button> <button data-wa-log="'+esc(r.id)+'">Catat kontak</button> <button data-wa-history="'+esc(r.id)+'">History</button></td></tr>').join('')||'<tr><td colspan="6">Tidak ada data.</td></tr>';const get=b=>all.find(r=>r.id===b);list.querySelectorAll('[data-wa-edit]').forEach(b=>b.onclick=()=>editWA(get(b.dataset.waEdit)));list.querySelectorAll('[data-wa-open]').forEach(b=>b.onclick=()=>{const r=get(b.dataset.waOpen);if(!r||r.blocked)return;if(r.ready)compose(r);else editWA(r)});list.querySelectorAll('[data-wa-log]').forEach(b=>b.onclick=()=>logWA(get(b.dataset.waLog)));list.querySelectorAll('[data-wa-history]').forEach(b=>b.onclick=()=>showHistory(get(b.dataset.waHistory),0))}
  function panel(row,heading,content){chosen=row.id;contactView=Symbol();editor.innerHTML='<div class="pc-panel"><div class="pc-bar"><h3>'+esc(heading)+' — '+esc(row.company)+'</h3><button data-wa-close>Tutup</button></div>'+content+'</div>';editor.querySelector('[data-wa-close]').onclick=()=>{chosen=null;contactView=null;editor.replaceChildren()};editor.scrollIntoView({block:'nearest'});return editor}
  const field=(key,label,value,type='text',extra='')=>'<label>'+esc(label)+'<input name="'+key+'" type="'+type+'" value="'+esc(value||'')+'" '+extra+'></label>';
  const select=(key,label,values,value)=>'<label>'+esc(label)+'<select name="'+key+'">'+values.map(v=>'<option '+(v===value?'selected ':'')+'value="'+esc(v)+'">'+esc(v)+'</option>').join('')+'</select></label>';
  const area=(key,label,val,max)=>'<label>'+esc(label)+'<textarea name="'+key+'" maxlength="'+max+'" rows="3">'+esc(val||'')+'</textarea></label>';
  function editWA(row){panel(row,'Verifikasi WA / Detail kontak','<p class="pc-muted">'+esc(waReason(row))+'</p><p class="pc-muted">Isi bukti aktual, pilih Confirmed dan Opted In hanya jika sudah dikonfirmasi, centang approval manual, lalu simpan. Approval WA berbeda dengan approval Gmail. Nomor baru harus diverifikasi dan memperoleh izin kembali. Opt-out tidak bisa dibuka ulang di V1.</p><form><div class="pc-fields">'+field('phone','Telepon biasa',row.phone,'text','maxlength="100"')+field('wa','WhatsApp +kode negara',row.wa,'text','maxlength="40"')+select('verification','Status bukti',['Published','Confirmed','Mobile Candidate','Needs Review','No Number','Invalid'],row.verification)+field('source','Sumber WA',row.source,'url','maxlength="2000"')+select('consent','Izin komunikasi',['Unknown','Opted In','Opted Out'],row.consent)+field('followup','Follow-up WA',row.followup,'date')+'</div>'+area('verificationProof','Bukti konfirmasi nomor aktif',row.verificationProof,500)+area('consentProof','Bukti opt-in / referensi izin',row.consentProof,500)+'<label><input type="checkbox" name="approved" '+(row.approved?'checked':'')+'> Approval WA manual</label>'+area('note','Catatan perubahan (wajib)','',1000)+'<div class="pc-bar"><button type="submit" '+(row.blocked?'disabled':'')+'>Simpan kontak</button><span role="alert" class="pc-error"></span></div></form>');const form=editor.querySelector('form');form.onsubmit=async e=>{e.preventDefault();const v=Object.fromEntries(new FormData(form));v.approved=form.elements.approved.checked;busy(form,true);try{await post(row,{...v,action:'contact_updated'});if(live())waDraw()}catch(e){if(form.isConnected){form.querySelector('[role=alert]').textContent=e.message;busy(form,false)}}}}
  function compose(row){if(!row.ready)return;panel(row,'Template WhatsApp','<p class="pc-muted">Review teks sebelum membuka WhatsApp. Belum dianggap terkirim.</p><form>'+area('message','Pesan',row.template,2000)+'<div class="pc-bar"><button type="submit" class="pc-primary">Buka WhatsApp</button><span role="alert" class="pc-error"></span></div></form><div data-wa-link></div>');const form=editor.querySelector('form');form.onsubmit=async e=>{e.preventDefault();const message=form.elements.message.value;busy(form,true);try{const r=await post(row,{action:'chat_requested',message});if(!live()||!form.isConnected)return;const url=new URL(r.url);if(url.origin!=='https://wa.me'||!/^\/[1-9][0-9]{7,14}$/.test(url.pathname))throw Error('URL WA tidak valid.');const a=document.createElement('a');a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';a.textContent='Lanjut ke WhatsApp (pesan belum terkirim)';editor.querySelector('[data-wa-link]').append(a);const refresh=document.createElement('button');refresh.type='button';refresh.textContent='Refresh daftar';refresh.onclick=waDraw;editor.querySelector('[data-wa-link]').append(document.createTextNode(' '),refresh);a.click()}catch(e){if(form.isConnected){form.querySelector('[role=alert]').textContent=e.message;busy(form,false)}}}}
  function logWA(row){const choices=[['phone_contacted','Telepon dihubungi (manual)'],['sent','WA terkirim (manual)'],['replied','WA dibalas (manual)'],['interested','Tertarik'],['not_interested','Tidak tertarik'],['followup','Follow-up'],['do_not_contact','Do Not Contact']].filter(x=>x[0]==='do_not_contact'||!row.blocked&&(x[0]==='phone_contacted'?!!row.phone:row.ready));panel(row,'Catat aktivitas','<form><div class="pc-fields"><label>Aktivitas<select name="action">'+choices.map(x=>'<option value="'+x[0]+'">'+esc(x[1])+'</option>').join('')+'</select></label></div>'+area('note','Catatan/bukti aktivitas manual','',1000)+'<div class="pc-bar"><button type="submit">Simpan history</button><span role="alert" class="pc-error"></span></div></form>');const form=editor.querySelector('form');form.onsubmit=async e=>{e.preventDefault();const v=Object.fromEntries(new FormData(form));if(!window.confirm('Catat aktivitas ini berdasarkan bukti aktual? Tidak ada pesan yang dikirim oleh PixelApps.'))return;busy(form,true);try{await post(row,v);if(live())waDraw()}catch(e){if(form.isConnected){form.querySelector('[role=alert]').textContent=e.message;busy(form,false)}}}}
  async function showHistory(row,offset){panel(row,'History kontak','<p data-wa-hist>Memuat...</p>');const ticket=contactView;try{const items=await call('GET','/wa/'+encodeURIComponent(row.id)+'/history?offset='+offset);if(!live()||chosen!==row.id||ticket!==contactView)return;const target=editor.querySelector('[data-wa-hist]');target.innerHTML=items.length?items.map(x=>'<div class="pc-panel"><b>'+esc(x.channel+' · '+x.action)+'</b><div class="pc-muted">'+esc(dt(x.at))+' WITA · '+esc(x.actor)+'</div><div style="white-space:pre-wrap">'+esc(x.note||'')+'</div>'+(x.details?.message?'<details><summary>Pesan disiapkan (bukan bukti sent)</summary><div style="white-space:pre-wrap">'+esc(x.details.message)+'</div></details>':'')+'</div>').join(''):'Belum ada history komunikasi.';if(offset){const b=document.createElement('button');b.textContent='Previous';b.onclick=()=>showHistory(row,Math.max(0,offset-50));target.append(b)}if(items.length===50){const b=document.createElement('button');b.textContent='Next';b.onclick=()=>showHistory(row,offset+50);target.append(b)}}catch(e){if(live()&&ticket===contactView)editor.querySelector('[data-wa-hist]').textContent=e.message}}
  el.querySelector('[data-wa-search]').oninput=e=>{query=e.target.value.toLowerCase();renderRows()};el.querySelector('[data-wa-filter]').onchange=e=>{only=e.target.value;renderRows()};renderRows();
 }).catch(e=>{if(live())el.textContent='WhatsApp Outreach gagal dimuat: '+e.message});
}

window.PXL_CORP_0007A=Object.freeze({load,clear});
})();
