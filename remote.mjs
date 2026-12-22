// Author: Igor Gordienko
// Integration probe only. Loopback, synthetic text, one isolated Chromium page.
import assert from "node:assert/strict";
import {rig,R,text} from "./src/harness.ts";
const {chromium}=await import(process.env.PLAYWRIGHT_CORE || "playwright-core");
const browser=await chromium.launch();
let server;
try {
  const page=await browser.newPage({offline:true});
  await page.setContent('<textarea aria-label="Draft"></textarea><button>Stop</button>');
  await page.evaluate(()=>{
    window.floor=0;
    document.querySelector("button").onclick=()=>{window.stopped=true};
  });
  const session=await rig();
  const originalFence=session.env.fence.bind(session.env);
  session.env.fence=async (ref,fence)=>{
    await originalFence(ref,fence);
    await page.evaluate(g=>window.floor=Math.max(window.floor,g),fence.generation);
  };
  const waiting=Promise.withResolvers(), resume=Promise.withResolvers();
  session.env.apply=async (_,cmd)=>{
    if(cmd.action.type!=="text")return {ok:false,reason:"unsupported"};
    if(cmd.action.text==="late"){waiting.resolve(); await resume.promise}
    return page.evaluate(({g,value})=>{
      if(window.stopped || g!==window.floor)return {ok:false,reason:"stale_fence"};
      const field=document.querySelector("textarea");
      field.focus();
      return document.execCommand("insertText",false,value)?{ok:true}:{ok:false,reason:"action_failed"};
    },{g:cmd.fence.generation,value:cmd.action.text});
  };
  const clients=new Map(["human","agent","viewer"].map(role=>[role,crypto.randomUUID()]));
  const generation=await session.join("agent","agent");
  await session.attach("human");
  server=Bun.serve({hostname:"127.0.0.1",port:0,async fetch(req){
    const who=[...clients].find(([,id])=>req.headers.get("Authorization")==="Bearer "+id)?.[0];
    if(!who || req.method!=="POST")return new Response(null,{status:403});
    const {op,g,seq,value}=await req.json();
    if(op==="view")return Response.json(await page.locator("textarea").inputValue());
    if(who==="viewer")return Response.json("denied");
    if(op==="take")return Response.json(await session.host.acquireInput({...R,clientId:who,kind:who}));
    if(op==="return" && who==="human")return Response.json(await session.host.transferInput({...R,clientId:who,generation:g,to:{clientId:"agent",kind:"agent"}}));
    if(op==="write" && Number.isSafeInteger(g) && Number.isSafeInteger(seq) && typeof value==="string")
      return Response.json(await session.send(who,g,seq,text(value)));
    return Response.json("denied");
  }});
  const call=async(who,op,g,seq,value)=>(await fetch(server.url,{method:"POST",headers:{Authorization:"Bearer "+clients.get(who)},body:JSON.stringify({op,g,seq,value})})).json();
  assert.equal((await fetch(server.url,{method:"POST"})).status,403);
  assert.equal(await call("viewer","write",generation,1,"bad"),"denied");
  assert.equal((await call("agent","write",generation,1,"A")).status,"applied");
  const pending=call("agent","write",generation,2,"late");
  await waiting.promise;
  const h=await call("human","take");
  assert(h.ok);
  resume.resolve();
  assert.equal((await pending).status,"rejected");
  assert.equal((await call("agent","take")).reason,"held_by_human");
  assert.equal((await call("agent","write",generation,1,"A")).replayed,true);
  assert.equal((await call("human","write",h.generation,1,"H")).status,"applied");
  const back=await call("human","return",h.generation);
  assert(back.ok);
  assert.equal((await call("agent","write",back.generation,1,"B")).status,"applied");
  await page.getByText("Stop").click();
  assert.equal((await call("agent","write",back.generation,2,"bad")).status,"rejected");
  assert.equal(await call("viewer","view"),"AHB");
  console.log("PASS Chromium: AHB, delayed input blocked, replay safe, viewer read only, local stop");
} finally {
  server?.stop(true);
  await browser.close();
}
