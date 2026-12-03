'use strict';
// API isolated harness. No production database, Gmail, or network calls.
const test=require('node:test');const assert=require('node:assert/strict');const Module=require('node:module');
const oldLoad=Module._load;
Module._load=function(name,parent,...args){if(name==='./config'&&parent?.filename?.endsWith('pxl-corp-0007a-api.js'))return {POSTGREST_URL:'https://example.invalid',POSTGREST_KEY:'unit-test-only'};return oldLoad.call(this,name,parent,...args);};
let install;try{install=require('../pxl-corp-0007a-api')}finally{Module._load=oldLoad;}
const prefix='/api/corporate-outreach',id='00000000-0000-4000-8000-000000000001',admin={id:'1',role:'superadmin',is_active:true};
function setup({users=[admin],reply=()=>[],failDb=false}={}){
 const routes=new Map(),calls=[];let dbCalls=0;
 const app={};for(const m of ['get','post','patch'])app[m]=(p,...f)=>routes.set(m.toUpperCase()+' '+p,f);
 install(app,{db:{getUsers:async()=>{dbCalls++;if(failDb)throw Error('DB unavailable');return users;}},requireAuth:(req,res,next)=>req.session?.user?next():res.status(401).json({error:'Unauthorized'})});
 const originalFetch=global.fetch;
 global.fetch=async(url,opt)=>{calls.push({url,opt});const data=reply(url,opt);return {ok:true,status:200,json:async()=>data};};
 async function run(method,path,{user=admin,body={},params={},query={}}={}){let code=200,bodyOut,headers={};const req={session:{user},body,params,query};const res={status:n=>{code=n;return res},json:v=>{bodyOut=v;return res},set:(k,v)=>{headers[k]=v;return res}};const chain=routes.get(method+' '+path);assert(chain);const next=i=>i<chain.length?chain[i](req,res,()=>next(i+1)):undefined;await next(0);return {code,body:bodyOut,headers};}
 return {routes,calls,get dbCalls(){return dbCalls},run,restore:()=>{global.fetch=originalFetch}};
}
const withHarness=(options,fn)=>async()=>{const h=setup(options);try{await fn(h)}finally{h.restore()}};
test('no send, delete, Gmail or CRM mutation route; namespace only',withHarness({},async h=>{assert.equal(h.routes.size,4);assert.deepEqual([...h.routes.keys()],['GET '+prefix,'POST '+prefix,'PATCH '+prefix+'/:id','GET '+prefix+'/:id/history']);}));
test('unauthenticated and other roles denied before database queries',withHarness({},async h=>{assert.equal((await h.run('GET',prefix,{user:null})).code,401);for(const role of ['admin','manager','sales','warehouse','technician'])assert.equal((await h.run('GET',prefix,{user:{id:'1',role,custom_menus:['corporate_outreach']}})).code,403);assert.equal(h.dbCalls,0);assert.equal(h.calls.length,0);}));
test('fresh role demotion blocks a previously issued Superadmin session',withHarness({users:[{...admin,role:'manager'}]},async h=>{assert.equal((await h.run('GET',prefix)).code,403);assert.equal(h.calls.length,0);}));
test('inactive or missing fresh identity is denied',withHarness({users:[{...admin,is_active:false}]},async h=>{assert.equal((await h.run('GET',prefix)).code,403);assert.equal(h.calls.length,0);}));
test('unavailable account verification fails closed',withHarness({failDb:true},async h=>{assert.equal((await h.run('GET',prefix)).code,503);assert.equal(h.calls.length,0);}));
test('Superadmin list returns empty summary, no-store and only corporate table',withHarness({},async h=>{const r=await h.run('GET',prefix);assert.equal(r.code,200);assert.equal(r.body.summary.total,0);assert.equal(r.headers['Cache-Control'],'no-store');assert.equal(h.calls.length,1);assert.match(h.calls[0].url,/\/pxl_corp_prospects\?/);}));
test('create strips forged fields and cannot change Mandatory CC',withHarness({reply:(url,opt)=>[JSON.parse(opt.body)]},async h=>{const r=await h.run('POST',prefix,{body:{company_name:'Example',email:'x@example.com',cc:'other@example.com',status:'sent',updated_by:'other'}});assert.equal(r.code,201);assert.equal(r.body.cc,'contact@pixelsolusindo.com');assert.equal(r.body.status,'research');assert.equal(r.body.updated_by,'1');assert.equal(h.calls[0].opt.method,'POST');}));
test('revision conflict blocks write',withHarness({reply:()=>[{id,revision:2,status:'research'}]},async h=>{const r=await h.run('PATCH',prefix+'/:id',{params:{id},body:{revision:1,notes:'stale'}});assert.equal(r.code,409);assert.equal(h.calls.length,1);}));
test('valid patch uses optimistic concurrency and does not modify any other table',withHarness({reply:(url,opt)=>opt.method==='GET'?[{id,revision:1,status:'research',checklist:{}}]:[{id,revision:2,...JSON.parse(opt.body)}]},async h=>{const r=await h.run('PATCH',prefix+'/:id',{params:{id},body:{revision:1,notes:'Review'}});assert.equal(r.code,200);assert.equal(r.body.notes,'Review');assert.equal(h.calls.length,2);assert.match(h.calls[1].url,/\/pxl_corp_prospects\?id=eq\..*&revision=eq\.1$/);assert.equal(h.calls[1].opt.method,'PATCH');}));
test('invalid ID rejected before table request',withHarness({},async h=>{const r=await h.run('GET',prefix+'/:id/history',{params:{id:'not-a-uuid'}});assert.equal(r.code,400);assert.equal(h.calls.length,0);}));
