import {test,expect} from "bun:test";
import {expect as browserExpect} from "@playwright/test";
import {createServer} from "node:http";
import {mkdir} from "node:fs/promises";
import {join} from "node:path";
import * as oidc from "openid-client";
import * as Y from "yjs";
import {fixture,adoptFixture} from "../../test-support";
import {RuntimeService} from "../../runtime/knowledge";
import {OidcAuth,sessionHash} from "../../runtime/auth";
import {createRuntimeHandler} from "../../runtime/http";

// Real HTTP, local OIDC userinfo and a file-isolated PostgreSQL database.
// Optional Playwright mode exercises the built application, never preview/mock data.
test("OIDC/CSRF protected humans converge, reload and lose revoked access before independent publication",async()=>{
  const f=await fixture();await adoptFixture(f.pool,f.workspaceId);
  await f.pool.query("INSERT INTO access_reviewers(workspace_id,principal_id) VALUES($1,'fixture-owner')",[f.workspaceId]);
  await f.pool.query("INSERT INTO resource_readers SELECT workspace_id,kind,id,'fixture-owner' FROM resources WHERE workspace_id=$1 ON CONFLICT DO NOTHING",[f.workspaceId]);
  const provider=createServer((req,res)=>{
    const who=req.headers.authorization?.split(" ")[1]??"unknown";
    res.setHeader("content-type","application/json");res.end(JSON.stringify({sub:who,groups:[who==="editor"?"writers":"reviewers"]}));
  });
  await new Promise<void>(r=>provider.listen(0,"127.0.0.1",r));
  const issuer=`http://127.0.0.1:${(provider.address() as {port:number}).port}`;
  const config=new oidc.Configuration({issuer,userinfo_endpoint:issuer+"/userinfo"},"client","synthetic-secret");oidc.allowInsecureRequests(config);
  for(const who of ["editor","reviewer","fixture-owner"])await f.pool.query("INSERT INTO runtime_sessions(id,workspace_id,principal_id,csrf,expires_at,subject,access_token) VALUES($1,$2,$3,'csrf',now()+interval '1 hour',$3,$3)",[sessionHash("realtime-"+who),f.workspaceId,who]);
  let handle:ReturnType<typeof createRuntimeHandler>;
  const app=createServer((req,res)=>handle(req,res));await new Promise<void>(r=>app.listen(0,"127.0.0.1",r));
  const origin=`http://127.0.0.1:${(app.address() as {port:number}).port}`;
  handle=createRuntimeHandler({pool:f.pool,service:new RuntimeService(f.pool),auth:new OidcAuth(f.pool,config,origin,f.workspaceId,{writers:"editor",reviewers:"reviewer"}),origin,workspaceId:f.workspaceId,dist:join(process.cwd(),"dist")});
  const request=(path:string,body?:unknown,who="editor",csrf="csrf")=>fetch(origin+"/api/v1"+path,{method:body===undefined?"GET":"POST",headers:{Cookie:`akh_session=realtime-${who}`,Origin:origin,"X-CSRF-Token":csrf,"Content-Type":"application/json","X-Space-Id":f.workspaceId},...(body===undefined?{}:{body:JSON.stringify(body)})});
  const json=async(path:string,body?:unknown,who="editor")=>{const response=await request(path,body,who);expect(response.status,await response.clone().text()).toBeLessThan(300);return response.json() as Promise<any>;};
  const prefix="/workflows/shared-rooms";
  let browser:any;
  try {
    expect((await fetch(origin+"/api/v1"+prefix)).status).toBe(401);
    expect((await request(prefix,{pageId:"topic",baseVersion:1},"editor","wrong")).status).toBe(403);
    const room=await json(prefix,{pageId:"topic",baseVersion:1});
    const a=await json(`${prefix}/${room.id}/join`,{}),b=await json(`${prefix}/${room.id}/join`,{},"reviewer");
    const overLimit=new Y.Doc();
    try {
      Y.applyUpdate(overLimit,Buffer.from(a.state,"base64"));
      overLimit.getText("body").insert(0,Array.from({length:101},(_,i)=>`[f](/api/v1/storage/attachments/file-slot/versions/${i+1})`).join("\n"));
      const rejected=await request(`${prefix}/${room.id}/sync`,{clientId:a.clientId,update:Buffer.from(Y.encodeStateAsUpdate(overLimit)).toString("base64")});
      expect(rejected.status).toBe(413);expect(await rejected.json()).toMatchObject({code:"SHARED_ATTACHMENT_LIMIT"});
    } finally {overLimit.destroy();}
    const da=new Y.Doc(),db=new Y.Doc();Y.applyUpdate(da,Buffer.from(a.state,"base64"));Y.applyUpdate(db,Buffer.from(b.state,"base64"));
    da.getText("body").insert(0,"A ");db.getText("body").insert(0,"B ");
    await Promise.all([["editor",a,da],["reviewer",b,db]].map(([who,c,d]:any)=>json(`${prefix}/${room.id}/sync`,{clientId:c.clientId,update:Buffer.from(Y.encodeStateAsUpdate(d)).toString("base64")},who)));
    const reloaded=await json(`${prefix}/${room.id}/join`,{});expect(reloaded.content).toContain("A ");expect(reloaded.content).toContain("B ");
    await json(`${prefix}/${room.id}/leave`,{clientId:a.clientId});await json(`${prefix}/${room.id}/leave`,{clientId:b.clientId},"reviewer");
    if(process.env.AKH_REALTIME_SCREENSHOT_DIR){
      const pw=await import(process.env.AKH_PLAYWRIGHT_MODULE!);browser=await pw.chromium.launch({headless:true,channel:"chrome"});
      await mkdir(process.env.AKH_REALTIME_SCREENSHOT_DIR,{recursive:true});
      for(const width of [1440,390]){
        const contexts=await Promise.all(["editor","reviewer"].map(async who=>{const context=await browser.newContext({viewport:{width,height:1000}});await context.addCookies([{name:"akh_session",value:"realtime-"+who,url:origin}]);return context;}));
        const pages=await Promise.all(contexts.map(async c=>{const page=await c.newPage();await page.goto(`${origin}/?app=1&space=${f.workspaceId}&document=topic#workflows`);await page.getByRole("combobox",{name:"참여할 공동 초안"}).selectOption(room.id);await page.getByRole("textbox",{name:"공동 초안 Markdown 본문",exact:true}).waitFor();return page;}));
        const text=(p:any)=>p.getByRole("textbox",{name:"공동 초안 Markdown 본문",exact:true});
        // Both contexts type before either one-second sync can acknowledge.
        await Promise.all(pages.map(async(p,i)=>{await text(p).focus();await text(p).press("ControlOrMeta+End");await text(p).pressSequentially(` ${i===0?"alpha":"beta"}-${width}`);}));
        await browserExpect.poll(async()=>await text(pages[0]).inputValue(),{timeout:10000}).toContain(`beta-${width}`);
        await browserExpect.poll(async()=>await text(pages[1]).inputValue(),{timeout:10000}).toContain(`alpha-${width}`);
        await browserExpect.poll(async()=>await pages[0].getByLabel("공동 초안 저장 상태").innerText(),{timeout:10000}).toContain("DB 저장 확인");
        // Empty Markdown remains editable after its committed deletion.
        await text(pages[0]).fill("");await browserExpect.poll(async()=>await pages[0].getByLabel("공동 초안 저장 상태").innerText(),{timeout:10000}).toContain("DB 저장 확인");
        expect(await text(pages[0]).count()).toBe(1);
        await text(pages[0]).fill(`restored alpha-${width} beta-${width}`);
        await browserExpect.poll(async()=>await text(pages[1]).inputValue(),{timeout:10000}).toContain("restored");
        await browserExpect.poll(async()=>await pages[0].getByLabel("공동 초안 저장 상태").innerText(),{timeout:10000}).toContain("DB 저장 확인");
        // An unacknowledged edit stays only in memory while the transport is offline.
        // Hold acknowledgements while admitting the edit. Immediate abort before
        // fill can race the intentional error-state input guard and never admit
        // the edit whose survival this scenario is meant to verify.
        let releaseSync!:()=>void;
        const syncHeld=new Promise<void>(resolve=>{releaseSync=resolve;});
        await pages[0].route("**/sync",async(route:any)=>{await syncHeld;await route.abort("internetdisconnected");});
        try {
          await text(pages[0]).fill(`restored alpha-${width} beta-${width} memory-pending`);
          await browserExpect.poll(async()=>await pages[0].getByLabel("공동 초안 저장 상태").innerText(),{timeout:10000}).toMatch(/저장 대기|저장·권한 확인 중/);
          expect(await text(pages[0]).inputValue()).toContain("memory-pending");
          await contexts[0].setOffline(true);await pages[0].evaluate(()=>window.dispatchEvent(new Event("offline")));
        } finally {releaseSync();}
        await browserExpect.poll(async()=>await pages[0].getByLabel("공동 초안 저장 상태").innerText(),{timeout:10000}).toContain("오프라인");expect(await text(pages[0]).count()).toBe(0);
        await pages[0].unroute("**/sync");
        await contexts[0].setOffline(false);await pages[0].evaluate(()=>window.dispatchEvent(new Event("online")));
        await text(pages[0]).waitFor();await browserExpect.poll(async()=>await text(pages[0]).inputValue(),{timeout:10000}).toContain("memory-pending");await browserExpect.poll(async()=>await pages[0].getByLabel("공동 초안 저장 상태").innerText(),{timeout:10000}).toContain("DB 저장 확인");
        await pages[0].reload();await pages[0].getByRole("combobox",{name:"참여할 공동 초안"}).selectOption(room.id);await text(pages[0]).waitFor();expect(await text(pages[0]).inputValue()).toContain("restored");
        for(let i=0;i<2;i++){
          expect(await pages[i].evaluate(()=>document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
          await pages[i].getByRole("region",{name:"공동 초안",exact:true}).screenshot({path:join(process.env.AKH_REALTIME_SCREENSHOT_DIR,`shared-${width}-${i===0?"editor":"peer"}.png`)});
        }
        // Revocation removes even the protected room's metadata/body projection.
        await f.pool.query("DELETE FROM resource_readers WHERE workspace_id=$1 AND kind='source' AND principal_id='reviewer'",[f.workspaceId]);
        await browserExpect.poll(async()=>await text(pages[1]).count(),{timeout:10000}).toBe(0);
        expect((await request(`${prefix}/${room.id}/join`,{},"reviewer")).status).toBeGreaterThanOrEqual(400);
        await f.pool.query("INSERT INTO resource_readers VALUES($1,'source','source-a','reviewer')",[f.workspaceId]);
        await Promise.all(contexts.map(c=>c.close()));
      }
    }
    const saved=await json(`${prefix}/${room.id}/sync`,{clientId:reloaded.clientId});
    const proposal=await json(`${prefix}/${room.id}/submit`,{expectedRevision:saved.committedRevision,reason:"two-human shared draft"});
    for(const who of ["editor","reviewer"])expect((await request(`/changesets/${proposal.id}/approve`,{hash:proposal.hash},who)).status).toBe(403);
    await json(`/changesets/${proposal.id}/approve`,{hash:proposal.hash},"fixture-owner");
    const publication=await fetch(origin+`/api/v1/changesets/${proposal.id}/publish`,{method:"POST",headers:{Cookie:"akh_session=realtime-fixture-owner",Origin:origin,"X-CSRF-Token":"csrf","Content-Type":"application/json","Idempotency-Key":"realtime-publish","X-Space-Id":f.workspaceId},body:JSON.stringify({hash:proposal.hash})});
    expect(publication.status,await publication.clone().text()).toBe(200);
    expect((await publication.json() as any).versions.topic).toBe(2);
    await f.pool.query("DELETE FROM runtime_sessions WHERE id=$1",[sessionHash("realtime-editor")]);
    expect((await request(`${prefix}/${room.id}/sync`,{clientId:reloaded.clientId})).status).toBe(401);
  } finally {
    await browser?.close();await Promise.all([app,provider].map(s=>new Promise<void>(r=>s.close(()=>r()))));await f.pool.end();
  }
},120000);
