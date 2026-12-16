'use strict';
const test=require('node:test'), assert=require('node:assert/strict'), fs=require('node:fs'), vm=require('node:vm');
const source=fs.readFileSync(require.resolve('../public/pxl-corp-0007a.js'),'utf8');
const fixture=(id,extra={})=>({id:'PXL-CORP-0000'+id,company:'Synthetic '+id,cluster:'Test',phone:'',wa:'+628123456789'+id,verification:'Mobile Candidate',consent:'Unknown',source:'https://example.invalid',verificationProof:'',consentProof:'',approved:false,ready:false,blocked:false,status:'Not Contacted',template:'Synthetic message',...extra});
async function render(rows){
 const controls=new Map(), buttons=[];
 const editor={innerHTML:'',querySelector:()=>({}),scrollIntoView(){},replaceChildren(){}};
 const list={innerHTML:'',querySelectorAll(selector){const attr=selector.slice(1,-1);return [...this.innerHTML.matchAll(new RegExp('<button '+attr+'="([^"]+)"([^>]*)>([^<]+)</button>','g'))].map(m=>{const b={dataset:{[attr.slice(5).replace(/-([a-z])/g,(_,c)=>c.toUpperCase())]:m[1]},disabled:/disabled/.test(m[2]),label:m[3]};buttons.push(b);return b})}};
 const host={isConnected:true,querySelector(s){if(s==='[data-wa-list]')return list;if(s==='[data-wa-editor]')return editor;if(!controls.has(s))controls.set(s,{});return controls.get(s)}};
 const context={document:{getElementById:id=>id.endsWith('-body')?host:{closest:()=>true}},window:{waitForAppToken:async()=> 'synthetic'},fetch:async()=>({ok:true,json:async()=>({rows})})};
 vm.runInNewContext(source.replace('window.PXL_CORP_0007A=','view="wa";waDraw();window.PXL_CORP_0007A='),context);
 await new Promise(setImmediate);
 return {buttons,editor,list};
}
test('unready prospect has actionable verification button, without opening WhatsApp',async()=>{const x=await render([fixture(1)]);const b=x.buttons.find(b=>b.dataset.waOpen);assert.equal(b.label,'Verifikasi WA');assert.equal(b.disabled,false);b.onclick();assert.match(x.editor.innerHTML,/Bukti konfirmasi nomor aktif/);assert.doesNotMatch(x.editor.innerHTML,/data-wa-link/);assert.match(x.list.innerHTML,/konfirmasi nomor/i)});
test('blocked row stays disabled and eligible row still opens compose',async()=>{const x=await render([fixture(1,{blocked:true}),fixture(2,{ready:true,verification:'Confirmed',consent:'Opted In',verificationProof:'proof',consentProof:'proof',approved:true})]);const b=x.buttons.filter(b=>b.dataset.waOpen);assert.equal(b[0].disabled,true);assert.equal(b[1].label,'WA');assert.equal(b[1].disabled,false);b[1].onclick();assert.match(x.editor.innerHTML,/data-wa-link/);});
