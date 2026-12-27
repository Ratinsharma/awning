import test from "node:test"; import assert from "node:assert/strict";
import { randomBytes, createHmac } from "node:crypto";
import { postCapture, postRefund, postPlatformFee, ledgerInvariant, balances, assertPartialRefund } from "./ledger.ts";
import { newStore, enqueue, drainOutbox } from "./outbox.ts";
import { WebhookProcessor, hmacVerifier } from "./webhook.ts";
import { reconcile } from "./reconciliation.ts";
import { aesGcmBox } from "./secrets.ts";
import { signQuote, verifyQuote } from "./quote-signing.ts";
import { buildQuote } from "../../domain/quote.ts";
let s=7; const rnd=()=>{s=(s*1103515245+12345)%2147483648;return s/2147483648;};
test("ledger invariant property + balances + partial refund guard",()=>{
  for(let i=0;i<100;i++){const amt=1+Math.floor(rnd()*10000);const fee=Math.floor(amt*0.05);
    const e=[...postCapture("linden",`o${i}`,amt),...postPlatformFee("linden",`o${i}`,fee)];
    assert.equal(ledgerInvariant(e).ok,true);}
  const e=[...postCapture("linden","o1",1000),...postRefund("linden","o1",400)];
  assert.equal(ledgerInvariant(e).ok,true); assert.equal(balances(e).shop_payable,1000);
  assert.throws(()=>assertPartialRefund(1000,800,300)); assert.doesNotThrow(()=>assertPartialRefund(1000,800,200));});
test("outbox retry backoff DLQ idempotent drain",async()=>{
  const store=newStore(); enqueue(store,{id:"1",shopId:"linden",kind:"notify",payload:{},createdAt:0});
  let calls=0; const fail=async()=>{calls++;throw new Error("down");};
  let r=await drainOutbox(store,0,fail,2,()=>0); assert.equal(r.retried,1);
  r=await drainOutbox(store,store.rows[0].nextAt,fail,2,()=>0); assert.equal(r.dead,1); assert.equal(calls,2);
  const s2=newStore(); enqueue(s2,{id:"2",shopId:"linden",kind:"notify",payload:{},createdAt:0});
  r=await drainOutbox(s2,0,async()=>{},5); assert.equal(r.delivered,1);
  r=await drainOutbox(s2,0,async()=>{throw new Error("again")},5); assert.equal(r.delivered+r.dead,0);});
test("webhook dedupe, out-of-order refund parks then re-drives, bad sig rejected",()=>{
  const secret="test-secret"; const p=new WebhookProcessor(hmacVerifier(secret));
  const send=(ev:object)=>{const raw=JSON.stringify(ev);
    return p.handle(raw,{"x-awning-signature":createHmac("sha256",secret).update(raw).digest("hex")});};
  assert.equal(send({id:"e1",event_type:"PAYMENT.CAPTURE.REFUNDED",resource:{custom_id:"o1"}}),"parked");
  assert.equal(send({id:"e1",event_type:"PAYMENT.CAPTURE.REFUNDED",resource:{custom_id:"o1"}}),"duplicate");
  assert.equal(send({id:"e2",event_type:"PAYMENT.CAPTURE.COMPLETED",resource:{custom_id:"o1"}}),"processed");
  assert.equal(p.parked.length,0); assert.equal(p.processed.length,2);
  assert.equal(p.handle("{}",{"x-awning-signature":"bad"}),"rejected");});
test("reconciliation detects injected diffs",()=>{
  const now=Date.now();
  const diffs=reconcile(
    [{orderId:"o1",paypalCaptureId:"c1",amountCents:1000,currency:"EUR",capturedAt:now},
     {orderId:"o2",paypalCaptureId:"c2",amountCents:500,currency:"EUR",capturedAt:now},
     {orderId:"o3",paypalCaptureId:null,amountCents:300,currency:"EUR",capturedAt:now-3600_000}],
    [{paypalCaptureId:"c1",orderId:"o1",amountCents:999,currency:"EUR",status:"COMPLETED"},
     {paypalCaptureId:"c9",orderId:"o9",amountCents:100,currency:"EUR",status:"REFUNDED"}],now);
  assert.deepEqual(diffs.map(d=>d.kind).sort(),["amount_mismatch","missing_capture","orphan_refund","stuck_pending"]);});
test("secrets roundtrip tamper, quote sign expiry tamper",()=>{
  const box=aesGcmBox(randomBytes(32).toString("base64"));
  const blob=box.encrypt("paypal-secret"); assert.equal(box.decrypt(blob),"paypal-secret");
  assert.throws(()=>box.decrypt(blob.slice(0,-4)+"AAAA"));
  const now=new Date(); const q=buildQuote("q1","linden",[{productId:"p",name:"Tea",qty:1,unitCents:300,allergens:[]}],"EUR",1,now);
  const sig=signQuote(q,"k"); assert.equal(verifyQuote(q,sig,"k",now).ok,true);
  assert.equal(verifyQuote({...q,totalCents:1},sig,"k",now).ok,false);
  assert.equal(verifyQuote(q,sig,"k",new Date(now.getTime()+3600_000)).ok,false);});
