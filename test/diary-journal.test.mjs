import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { runInNewContext } from "node:vm";

const source=readFileSync(new URL("../public/claude-shim.js",import.meta.url),"utf8");
const delay=()=>new Promise(resolve=>setImmediate(resolve));
function device(){
  const data=new Map(), sent=[], tabLocks=new Set();
  let outage=true, storageBlocked=false, busy=false;
  const storage={
    get length(){return data.size},
    key:i=>[...data.keys()][i],
    getItem:k=>data.get(k)??null,
    setItem:(k,v)=>{if(storageBlocked)throw Error("storage blocked");data.set(k,v)},
    removeItem:k=>data.delete(k),
  };
  const locks={async request(k,_options,fn){
    if(tabLocks.has(k))return fn(null);
    tabLocks.add(k);
    try{return await fn({name:k})}finally{tabLocks.delete(k)}
  }};
  async function tab(id="fixture"){
    const handlers=new Map(), events=[];
    const window={
      addEventListener:(name,fn)=>handlers.set(name,fn),
      dispatchEvent:e=>events.push(e),
    };
    const SC={startSession:async()=>({user:{id,role:"staff",name:"Fixture"}}),recheckOnPageshow(){},live:()=>({open:()=>false,dispose(){}}),ensureSession:async()=>true};
    class CustomEvent{constructor(type,{detail}){Object.assign(this,{type,detail})}}
    const fetch=async(url,init)=>{
      if(outage)throw Error("mock disconnect");
      const body=JSON.parse(init.body);
      sent.push({url,...body,account:init.headers.get("x-expected-user-id")});
      if(busy)return new Response(JSON.stringify({code:"aborted",message:"Document busy"}),{status:409});
      return new Response(JSON.stringify({ok:true,ver:sent.length}),{status:200});
    };
    runInNewContext(source,{SC,window,document:{addEventListener(){}},localStorage:storage,
      CustomEvent,Headers,fetch,crypto,navigator:{locks},setTimeout(){return 1},clearTimeout(){}});
    const db=await window.claude.use("db");
    await delay();
    return {db,events,online:()=>handlers.get("online")()};
  }
  return {data,sent,tab,connect:()=>{outage=false},setBusy:value=>{busy=value},blockStorage:()=>{storageBlocked=true}};
}

test("same-user tabs persist independent changes, replay once in order, and retain private legacy drafts",async()=>{
  const dev=device(), key="sfbb.queue.fixture";
  dev.data.set(key,JSON.stringify([{op:"update",path:"staff/private",patch:{notes:"unsent private"}}]));
  const [a,b]=await Promise.all([dev.tab(),dev.tab()]);
  await a.db.doc("days/2031-01-31").update({temps:{fridge:{am:{v:4.2}}}});
  await b.db.doc("days/2031-01-31").update({temps:{freezer:{am:{v:-19}}}});
  await delay();
  assert.equal([...dev.data.keys()].filter(k=>k.startsWith(key+":")).length,2);
  assert.equal((await dev.tab("other")).events.length,0,"another identity cannot see the queue");
  dev.connect();
  await Promise.all([dev.tab(),dev.tab()]);
  await delay();
  assert.deepEqual(dev.sent.map(w=>Object.keys(w.patch.temps)),[["fridge"],["freezer"]]);
  assert.ok(dev.sent.every(w=>w.account==="fixture"));
  assert.equal([...dev.data.keys()].filter(k=>k.startsWith(key+":")).length,0);
  assert.equal(JSON.parse(dev.data.get(key))[0].path,"staff/private");
});

test("when storage is blocked the journal reports changes that exist only in this tab",async()=>{
  const dev=device(), a=await dev.tab();dev.blockStorage();
  await a.db.doc("days/2031-01-31").update({temps:{fridge:{am:{v:4.2}}}});
  assert.ok(a.events.some(e=>e.detail.volatile===1&&e.detail.pending===1));
  dev.connect();a.online();await delay();
  assert.equal(dev.sent.length,1);
  assert.ok(a.events.some(e=>e.detail.volatile===0&&e.detail.pending===0));
});

test("a busy server keeps a queued Diary change for retry",async()=>{
  const dev=device(), a=await dev.tab();
  const journalSize=()=>[...dev.data.keys()].filter(k=>k.startsWith("sfbb.queue.fixture:")).length;
  const items={opening:{items:{o1:true}}};
  await a.db.doc("days/2031-01-31").update(items);
  await delay();
  dev.setBusy(true);dev.connect();a.online();
  await delay();
  assert.equal(dev.sent.length,1);
  assert.equal(journalSize(),1,"the refused attempt remains on disk");
  assert.equal(a.events.some(e=>e.type==="diary:dropped"),false);
  dev.setBusy(false);a.online();
  await delay();
  assert.deepEqual(dev.sent.map(w=>w.patch),[items,items]);
  assert.equal(journalSize(),0,"only a confirmed retry removes the write");
});
