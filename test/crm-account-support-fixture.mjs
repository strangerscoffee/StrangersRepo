export const base='/api/admin/crm', account=base+'/customers/consumer%3Aalice/account/support', service='linked-support-fixture';
export const worker=`
const reference='HELP-AABBCCDD',customerId='alice',createdAt='2026-11-27T12:00:00.000Z';
let resolved=false,revision=1,flaw='',submissions=[];
export default {async fetch(req){
  const u=new URL(req.url);
  if(u.hostname==='fixture.invalid'){
    if(req.method==='POST')flaw=await req.text();
    return Response.json(submissions);
  }
  if(u.origin!=='https://strangers-coffee-retail-demo.magicloom512.chatgpt.site'||!req.headers.has('x-strangers-service-signature'))return new Response(null,{status:401});
  const order={reference:'SC-DEADBEEF',createdAt,status:'completed',method:'collection',version:2,total:1200,
    collection:{name:'Market café',date:'2026-12-04'},lines:[{product:{name:'House Blend'},size:'250 g',grind:'Beans',qty:1}],packedLines:[0],timeline:[]};
  if(u.pathname==='/api/control/consumer')return Response.json({connected:true,orders:[],customers:[],products:[],readiness:[],settings:{}});
  if(u.pathname==='/api/control/consumer/orders'){
    const requested=u.searchParams.get('q');
    if(u.searchParams.get('status')!=='all')return Response.json({orders:[],count:0,summary:{}});
    // Search may also return a contact match; an exact link must never open it.
    return Response.json({orders:requested===order.reference?[{...order,reference:'SC-AAAAAAAA'},order]:[{...order,reference:'SC-AAAAAAAA'}],count:2,summary:{}});
  }
  if(u.pathname==='/consumer-support-service/message'){submissions.push(req.headers.has('authorization'));return Response.json({reference},{status:202});}
  if(!u.pathname.startsWith('/api/control/consumer/crm/support'))return new Response(null,{status:404});
  if(flaw==='outage')return new Response(null,{status:503});
  const mode=flaw==='mode'?'live':'preview',open=u.searchParams.get('open')==='1',cid=u.searchParams.get('customer');
  if(u.pathname.endsWith('/statuses')){
    const ids=JSON.parse(u.searchParams.get('ids'));
    if(ids.includes('absent-local-account'))return new Response(null,{status:500});
    return Response.json({schemaVersion:1,mode,statuses:flaw==='owner'?[{customerId:'unrequested',reference,createdAt}]:
      !resolved && ids.includes('alice')?[{customerId:'alice',reference,createdAt}]:[]});
  }
  if(req.method==='PATCH'){
    const data=await req.json();if(cid!=='alice')return new Response(null,{status:404});
    if(data.revision!==revision)return new Response(null,{status:409});
    resolved=data.resolved;revision++;
    return Response.json({schemaVersion:1,mode,customerId,reference,revision,resolved});
  }
  const m={reference,createdAt,customerId:flaw==='owner'?'other':customerId};
  const relatedOrder=flaw==='legacy'?undefined:{reference:flaw==='wrong-order'?'SC-AAAAAAAA':order.reference,method:'collection',
    location:'Market café',collectionDate:'2026-12-04',items:[{name:'House Blend',size:'250 g',quantity:1,secret:'private marker'}],moreItems:0,secret:'private marker'};
  const messages=open?resolved?[]:[m,{...m,reference:'HELP-88888888',customerId:'absent-local-account'}]:
    cid!=='alice'?[]:[{...m,subject:'Collection time',message:'Can I collect my coffee on Friday?',email:'alice@example.invalid',orderReference:order.reference,relatedOrder,resolved,revision,unneeded:'private marker'}];
  return Response.json({schemaVersion:1,mode,open,customerId:cid,messages,nextCursor:null});
}};`;
