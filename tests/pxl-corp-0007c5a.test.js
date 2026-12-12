'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm'),path=require('node:path');
const core=require('../pxl-corp-0007a-core');
function frontend(){
 let s=fs.readFileSync(path.join(__dirname,'../public/pxl-corp-0007a.js'),'utf8');
 assert(s.includes('note:checklistNoteForSave(row,c.dataset.check,'));
 s=s.replace('window.PXL_CORP_0007A=Object.freeze({load,clear});','state={checklist:'+JSON.stringify(core.CHECKLIST)+'}; window.__test={checklistDisplayNote,checklistNoteForSave,renderChecklist,gmailActivity};');
 const context={window:{},Intl,Date};vm.runInNewContext(s,context);return context.window.__test;
}
const ui=frontend(),uuid='76B45CE3-6E55-4791-89CB-5F1B75866506',stamp='2026-12-11T02:05:44.000Z';
const sent='Gmail SENT terverifikasi: 1a262d96ba8817e1 | '+stamp;
const reply='Balasan Gmail terdeteksi: 1a26423be67fb1af; review isi dan status manual.';
const row={status:'research',sent_at:stamp,message_id:'1a262d96ba8817e1',thread_id:'1a262b73a1c637f4',checklist:{sent:{done:true,at:stamp,actor:uuid,note:sent},response:{done:true,at:stamp,actor:uuid,note:reply}}};
test('C5A hides actor UUID and Gmail IDs in checklist and formats WITA',()=>{const html=ui.renderChecklist(row);for(const id of [uuid,'1a262d96ba8817e1','1a26423be67fb1af',stamp])assert(!html.includes(id));assert(html.includes('WITA'));assert(html.includes('Gmail SENT terverifikasi'));assert(html.includes('Balasan Gmail terdeteksi'));assert(html.includes('data-check="response"'))});
test('C5A preserves original evidence notes on unchanged form submission',()=>{for(const key of ['sent','response']){const raw=row.checklist[key].note;assert.equal(ui.checklistNoteForSave(row,key,ui.checklistDisplayNote(raw)),raw)}assert.equal(ui.checklistNoteForSave(row,'sent','Catatan baru'),'Catatan baru');assert.equal(ui.gmailActivity(row),'Replied')});
test('C5A preserves manual note and sanitizes generated references only for display',()=>{assert.equal(ui.checklistDisplayNote('Mandatory CC terverifikasi dari Gmail SENT.'),'Mandatory CC terverifikasi dari Gmail SENT.');assert.equal(ui.checklistDisplayNote('Notifikasi kegagalan/penerusan terdeteksi: 1a262dc9297bcfb3; review manual.'),'Notifikasi kegagalan/penerusan terdeteksi; review manual.');assert.equal(ui.checklistDisplayNote('Bukti Gmail SENT terverifikasi: msg1'),'Bukti Gmail SENT terverifikasi');assert.equal(ui.checklistDisplayNote('Catatan: '+uuid),'Catatan: referensi internal')});
