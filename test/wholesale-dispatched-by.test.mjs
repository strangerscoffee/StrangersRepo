// Who dispatched an order (the owner's request, 16 Dec 2026): saved on the order from now on, read from the Activity
// log for older ones, shown to admins and staff with wholesale orders access, never to customers.
import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import {startServer,SETUP_CODE} from './harness.mjs';
let srv,ADMIN,STAFF,MANAGER,staffId,managerId,A,B,grantVersion=0;
const cookieOf=r=>(r.headers.getSetCookie().find(v=>/^sf(?:bb|_wholesale)_session=[\w-]/.test(v))||'').split(';')[0];
async function call(method,path,body,cookie=ADMIN,headers={}){const r=await fetch(srv.base+path,{method,redirect:'manual',headers:{'content-type':'application/json',...(cookie?{cookie}:{}),...headers},body:body===undefined?undefined:JSON.stringify(body)});const text=await r.text();let data;try{data=JSON.parse(text)}catch{}return{status:r.status,body:data,text,cookie:cookieOf(r),headers:r.headers}}
async function ok(method,path,body,cookie=ADMIN){const r=await call(method,path,body,cookie);assert.ok(r.status>=200&&r.status<300,`${path}: ${r.status} ${r.text}`);return r}
async function customer(username){const c=(await ok('POST','/api/admin/wholesale/customers',{business:username,contact:'Private customer contact',email:username+'@example.test',address:'10 Example Street',postcode:'NR1 1AA',note:'PRIVATE_ACCOUNT_NOTE',status:'Active'})).body.customer;const account=(await ok('POST',`/api/admin/wholesale/customers/${c.id}/account`,{username})).body;const cookie=(await ok('POST','/api/wholesale/auth/change-password',{username,password:account.temporaryPassword,newPassword:username+'-own-password'},null)).cookie;const order=(await ok('POST','/api/wholesale/orders',{requestId:crypto.randomUUID(),delivery:'Delivery',reference:'STAFF-'+username,customerVersion:c.version,lines:[{productId:'brazil',pack:'kilo',grind:'beans',quantity:2,price:1800}],customerNote:'Keep these bags together.'},cookie)).body.order;return{customer:c,cookie,order}}
const access=(id=staffId)=>'/api/admin/users/'+id+'/orders-access';
async function grant(enabled,id=staffId,expected=grantVersion){const r=await ok('PUT',access(id),{ifVersion:expected,enabled});if(id===staffId)grantVersion=r.body.version;return r}
before(async()=>{
 srv=await startServer({writeLimit:4000});ADMIN=(await ok('POST','/api/auth/setup',{name:'Orders Owner',username:'owner',password:'orders-owner-password',code:SETUP_CODE},null)).cookie;
 for(const role of ['staff','manager']){const u=(await ok('POST','/api/admin/users',{name:role==='staff'?'Sam Packer':role,username:role,role,password:'temporary-password'})).body.user;const auth=await ok('POST','/api/auth/change',{username:role,password:'temporary-password',newPassword:role+'-own-password'},null);if(role==='staff'){staffId=u.id;STAFF=auth.cookie}else{managerId=u.id;MANAGER=auth.cookie}}
 A=await customer('dispatch.a');B=await customer('dispatch.b');
 await grant(true);
});
after(async()=>{await srv?.stop()});
const adminOrder=async id=>(await ok('GET','/api/admin/wholesale')).body.orders.find(o=>o.id===id);
const staffOrder=async id=>(await ok('GET','/api/staff-orders/orders/'+id,undefined,STAFF)).body.order;
async function dispatch(order,cookie,path){
 let row=cookie===ADMIN?await adminOrder(order.id):await staffOrder(order.id);
 for(const status of ['Preparing','Ready','Dispatched']){if(row.status===status)continue;
  row=(await ok('PATCH',path+order.id,{ifVersion:row.version,status,...(cookie===ADMIN?{customerId:row.customerId}:{}),...(status==='Dispatched'?{trackingUrl:'https://track.example/9'}:{})},cookie)).body.order}
 return row;
}

test('the person who dispatches an order is saved and shown to admins and staff, never the customer',async()=>{
 const shipped=await dispatch(A.order,STAFF,'/api/staff-orders/orders/');
 assert.equal(shipped.dispatchedBy,'Sam Packer');assert.ok(shipped.dispatchedAt>0);
 assert.equal((await staffOrder(A.order.id)).dispatchedBy,'Sam Packer');
 const listed=(await ok('GET','/api/staff-orders/orders?status=Dispatched',undefined,STAFF)).body.orders.find(o=>o.id===A.order.id);
 assert.equal(listed.dispatchedBy,'Sam Packer','the staff list carries it too');
 const admin=await adminOrder(A.order.id);assert.equal(admin.dispatchedBy,'Sam Packer');
 const mine=await ok('GET','/api/wholesale/orders',undefined,A.cookie);
 assert.ok(mine.body.orders.some(o=>o.id===A.order.id));assert.ok(!mine.text.includes('dispatchedBy')&&!mine.text.includes('Sam Packer'),'customers never see who dispatched it');
 // A later save while Dispatched keeps the name; moving it back clears it.
 const noted=(await ok('PATCH','/api/admin/wholesale/orders/'+A.order.id,{ifVersion:admin.version,customerId:admin.customerId,status:'Dispatched',note:'Left with reception',trackingUrl:'https://track.example/9'})).body.order;
 assert.equal(noted.dispatchedBy,'Sam Packer','an admin editing a dispatched order doesn\'t become the dispatcher');
 const back=(await ok('PATCH','/api/admin/wholesale/orders/'+A.order.id,{ifVersion:noted.version,customerId:admin.customerId,status:'Ready'})).body.order;
 assert.equal(back.dispatchedBy,undefined);
 const again=(await ok('PATCH','/api/admin/wholesale/orders/'+A.order.id,{ifVersion:back.version,customerId:admin.customerId,status:'Dispatched',trackingUrl:'https://track.example/9'})).body.order;
 assert.equal(again.dispatchedBy,'Orders Owner','dispatching it again records who did');
});

test('orders dispatched before it was saved take the name from the Activity log',async()=>{
 const shipped=await dispatch(B.order,ADMIN,'/api/admin/wholesale/orders/');
 assert.equal(shipped.dispatchedBy,'Orders Owner');
 srv.sql(`UPDATE wholesale_preview SET data=json_remove(data,'$.dispatchedBy','$.dispatchedAt') WHERE id='${B.order.id}'`);
 assert.equal((await adminOrder(B.order.id)).dispatchedBy,'Orders Owner','Admin reads it from the Activity log');
 const staff=await staffOrder(B.order.id);assert.equal(staff.dispatchedBy,'Orders Owner');assert.equal(staff.dispatchedAt,null,'no time is made up');
 const mine=await ok('GET','/api/wholesale/orders',undefined,B.cookie);assert.ok(!mine.text.includes('Orders Owner'));
 assert.equal((await call('GET','/api/staff-orders/orders/'+B.order.id,undefined,MANAGER)).status,403,'no orders access, no order');
});
