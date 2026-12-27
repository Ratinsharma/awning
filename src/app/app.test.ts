import test from "node:test"; import assert from "node:assert/strict";
import { log } from "./log.ts";
import { liveness, readiness } from "./health.ts";
import { DemandLoop } from "./waitlist.ts";
import { FakeNotifier } from "../infra/channels/notify.ts";
test("log + health",async()=>{ log("info","order_placed",{orderId:"o1",token:"x"});
  assert.equal(liveness().ok,true);
  assert.equal((await readiness({},async()=>{})).ok,true);
  assert.equal((await readiness({NODE_ENV:"production"},async()=>{throw new Error("down")})).ok,false);});
test("demand loop closes: ask -> cluster -> notify -> convert",async()=>{
  const d=new DemandLoop(); const now=new Date();
  d.ask("a","gf brownie","a@x.ie",now); d.ask("b","gluten free brownie","b@x.ie",now); d.ask("c","oat flat white",undefined,now);
  assert.equal(d.inbox()[0].uniqueBuyers,2);
  const n=new FakeNotifier();
  const sent=await d.notifyOnAdd(d.inbox()[0].key,"Gluten-free brownie","https://x/order",n,now);
  assert.equal(sent,2); assert.equal(n.sent.length,2);
  assert.equal(await d.notifyOnAdd(d.inbox()[0].key,"Gluten-free brownie","https://x",n,now),0);
  assert.equal(d.convert("w_1","o99"),"o99");});
