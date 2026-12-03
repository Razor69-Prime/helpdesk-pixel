'use strict';
// Run locally after extracting package. Refuses changed baseline files; no git writes.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const root=process.cwd();
const originals={'server.js':'d827170eccb09db496c09b0dc31218d4ec69f20e','public/index.html':'3013b6881ef5c5ce8e7a5849389539ac0321fc8c'};
const replaceOnce=(s,from,to)=>{if(s.split(from).length!==2)throw Error('Anchor not unique: '+from.slice(0,100));return s.replace(from,()=>to)};
function integrate(file,source){let s=source;
 if(file==='server.js')s=replaceOnce(s,"// SPA fallback harus berada setelah seluruh route API/report.","// PXL-CORP-0007A — independent monitoring routes.\nrequire('./pxl-corp-0007a-api')(app,{db,requireAuth});\n\n// SPA fallback harus berada setelah seluruh route API/report.");
 else if(file==='public/index.html'){
 s=replaceOnce(s,'    <!-- TAB: SALES ORDER -->','    <!-- PXL-CORP-0007A — isolated monitoring tab -->\n    <div id="tab-corporate_outreach" class="tab-content"><div id="pxl-corp-0007a-root"></div></div>\n\n    <!-- TAB: SALES ORDER -->');
 s=replaceOnce(s,"    {id:'sales_wo_reminder',label:'🔔 Reminder Nota WO',show:role==='sales'||role==='admin'||isManager||isSuperAdmin||role==='accounting'},","    {id:'sales_wo_reminder',label:'🔔 Reminder Nota WO',show:role==='sales'||role==='admin'||isManager||isSuperAdmin||role==='accounting'},\n    {id:'corporate_outreach',label:'✉️ Corporate Outreach',show:isSuperAdmin},");
 s=replaceOnce(s,'  const NAV_GROUPS=[',"  // PXL-CORP-0007A — custom menu never grants access to non-Superadmin.\n  if(!isSuperAdmin){tabs=tabs.filter(t=>t.id!=='corporate_outreach');window.PXL_CORP_0007A?.clear();}\n  const NAV_GROUPS=[");
 s=replaceOnce(s,"{label:'Sales & Proyek', ids:['sales','kunjungan','projects','project_documentation','crm','sales_order','sales_wo_reminder']}","{label:'Sales & Proyek', ids:['sales','kunjungan','projects','project_documentation','crm','sales_order','sales_wo_reminder','corporate_outreach']}");
 s=replaceOnce(s,'async function doLogout(){',"async function doLogout(){\n  window.PXL_CORP_0007A?.clear();");
 s=replaceOnce(s,'function switchTab(tab,btn){',"function switchTab(tab,btn){\n  // PXL-CORP-0007A — isolate access and clear monitoring on exit.\n  if(tab==='corporate_outreach'&&String(currentUser?.role||'').toLowerCase()!=='superadmin')return;\n  if(tab!=='corporate_outreach')window.PXL_CORP_0007A?.clear();");
 s=replaceOnce(s,"  if(tab==='sales_wo_reminder')window.PXL_SALES_BILL_0001?.load();","  if(tab==='sales_wo_reminder')window.PXL_SALES_BILL_0001?.load();\n  if(tab==='corporate_outreach')window.PXL_CORP_0007A?.load();");
 s=replaceOnce(s,'<script src="/pxl-wh-0001-ui.js?v=PXL-WH-0001P2"></script>','<script src="/pxl-wh-0001-ui.js?v=PXL-WH-0001P2"></script>\n<script src="/pxl-corp-0007a.js?v=PXL-CORP-0007A"></script>');
 }else throw Error('Unknown file');return s;}
function blob(s){const b=Buffer.from(s);return crypto.createHash('sha1').update('blob '+b.length+'\0').update(b).digest('hex')}
function prepare(){const edits=[];for(const [f,expected] of Object.entries(originals)){const p=path.join(root,f),original=fs.readFileSync(p,'utf8'),normalized=original.replace(/\r\n/g,'\n');if(blob(normalized)!==expected&&blob(original)!==expected)throw Error(f+' differs from audited baseline; STOP, no file changed.');const changed=integrate(f,normalized);edits.push({p,original,changed:original.includes('\r\n')?changed.replace(/\n/g,'\r\n'):changed});}return edits;}
if(require.main===module){try{const edits=prepare();if(process.argv.includes('--check')){console.log('PASS: exact baseline blob hashes and all integration anchors. No files changed.');}else{const written=[];try{for(const e of edits){fs.writeFileSync(e.p,e.changed);written.push(e)}}catch(err){for(const e of written)fs.writeFileSync(e.p,e.original);throw err}console.log('PASS: 2 integration files patched; no Git operations.');}}catch(e){console.error(e.message);process.exitCode=1;}}
module.exports={integrate,blob};
