'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const imp=require('../pxl-corp-0007c3-import'),core=require('../pxl-corp-0007a-core');
const actor={id:'admin-test',role:'superadmin'};
const header='master_prospect_id,company_name,email,sector,region,source_url,lead_score,verification_source,approval_source,gmail_message_id,review_note\n';
const line=(name='Company A',email='a@example.com',approval='Pending',score='75')=>'PXL-TEST,'+name+','+email+',Hotel,Badung,https://example.com/contact,'+score+',Verified,'+approval+',abc123,review';
const csv=(...lines)=>header+lines.join('\r\n');
test('quoted CSV, BOM, comma and newline',()=>{const x=imp.csvRows('\uFEFF'+csv(line('"Company, A"').replace(',review',',"two\nlines"')));assert.equal(x[0].company_name,'Company, A');assert.equal(x[0].review_note,'two\nlines')});
test('import Research only; Gmail evidence is note, no approval',()=>{const p=imp.plan(csv(line()),[],actor,core);assert.equal(p.counts.ready,1);assert.equal(p.inserts[0].status,'research');assert.equal(p.inserts[0].message_id,undefined);assert.equal(p.inserts[0].checklist,undefined);assert.match(p.inserts[0].notes,/abc123/);assert.equal(p.inserts[0].cc,core.CC)});
test('skip Hold / rejected',()=>{const p=imp.plan(csv(line('A','a@example.com','Hold'),line('B','b@example.com','Rejected')),[],actor,core);assert.equal(p.counts.hold,2);assert.equal(p.inserts.length,0)});
test('existing and within-file duplicate by email/name',()=>{const p=imp.plan(csv(line('Existing','new@example.com'),line('New','old@example.com'),line('B','b@example.com'),line('  b  ','c@example.com'),line('C','B@EXAMPLE.COM')),[{company_name:'existing',email:'old@example.com'}],actor,core);assert.equal(p.counts.duplicate,4);assert.equal(p.counts.ready,1)});
test('invalid row, bad header and malformed quotes',()=>{assert.equal(imp.plan(csv(line('A','a@example.com','Pending','101')),[],actor,core).counts.invalid,1);assert.throws(()=>imp.csvRows('foo,bar\n1,2'));assert.throws(()=>imp.csvRows(header+'"unterminated'))});
test('digest changes after new duplicate',()=>{const c=csv(line());assert.notEqual(imp.plan(c,[],actor,core).digest,imp.plan(c,[{company_name:'Company A',email:'a@example.com'}],actor,core).digest)});
test('routes preview read only, commit one batch and replays rejected',async()=>{
 const routes={},db=[],posts=[];const auth=()=>{},guard=()=>{};const app={post:(p,...f)=>{assert.equal(f[0],auth);assert.equal(f[1],guard);routes[p]=f[2]}};
 const rest=async(method,path,body)=>{if(method==='GET')return db;if(method==='POST'){posts.push(body);db.push(...body);return body}throw Error('unexpected')};
 imp.install(app,{requireAuth:auth,guard,wrap:f=>f,rest,core,prefix:'/corp',serializeCreate:f=>f()});
 async function call(path,body){let data,status=200;await routes[path]({body,pxlCorpActor:actor},{status(s){status=s;return this},json(x){data=x}});return {data,status}}
 const c=csv(line('A','a@example.com'),line('B','b@example.com'),line('C','c@example.com','Hold'));
 const p=await call('/corp/import/preview',{csv:c});assert.equal(posts.length,0);assert.equal(p.data.inserts,undefined);
 const result=await call('/corp/import/commit',{csv:c,digest:p.data.digest});assert.equal(result.status,201);assert.equal(result.data.inserted,2);assert.equal(posts.length,1);assert.equal(posts[0].length,2);
 await assert.rejects(call('/corp/import/commit',{csv:c,digest:p.data.digest}),{status:409});assert.equal(posts.length,1);
});
test('invalid batch is never written',async()=>{
 const routes={};let writes=0;
 imp.install({post:(p,...f)=>routes[p]=f.at(-1)},{requireAuth:()=>{},guard:()=>{},wrap:f=>f,rest:async m=>{if(m==='POST')writes++;return []},core,prefix:'/corp',serializeCreate:f=>f()});
 const c=csv(line(),line('B','invalid','Pending'));const digest=imp.plan(c,[],actor,core).digest;
 await assert.rejects(routes['/corp/import/commit']({body:{csv:c,digest},pxlCorpActor:actor},{json(){}}),{status:400});assert.equal(writes,0)
});
