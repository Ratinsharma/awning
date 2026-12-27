import test from "node:test"; import assert from "node:assert/strict";
import { money, addMoney, mulQty, sumMoney, cents } from "./money.ts";
import { canTransition, assertTransition, ORDER_STATES, TRANSITIONS } from "./order.ts";
import { allergenVerdict, type Product } from "./catalog.ts";
import { evaluatePolicy, simulatePolicy, pickupSlots, type Policy } from "./policy.ts";
import { normaliseGap, clusterGaps, newWaitlist, notifyEligible, optOut } from "./gap.ts";
import { buildQuote, quoteExpired, canonicalQuote } from "./quote.ts";
// seeded rng
let s=42; const rnd=()=>{s=(s*1103515245+12345)%2147483648;return s/2147483648;};
const prod=(over:Partial<Product>={}):Product=>({id:"p1",shopId:"linden",name:"Brownie",priceCents:450,currency:"EUR",available:true,stock:20,leadHours:0,allergens:["egg"],...over});
test("money integer only, totals property",()=>{ assert.throws(()=>cents(1.5));
  for(let i=0;i<200;i++){const items=Array.from({length:5},()=>money(Math.floor(rnd()*1000)));
    assert.equal(sumMoney(items).cents, items.reduce((a,m)=>a+m.cents,0));}
  assert.equal(mulQty(money(450),3).cents,1350); assert.equal(addMoney(money(1),money(2)).cents,3);
  assert.throws(()=>addMoney(money(1,"EUR"),money(1,"GBP")));});
test("state machine: captured only via capture_pending, terminals dead",()=>{
  assert.equal(canTransition("quoted","captured"),false);
  assert.equal(canTransition("capture_pending","captured"),true);
  for(const t of ["blocked","refunded","expired","voided"] as const) assert.equal(TRANSITIONS[t].length,0);
  for(const a of ORDER_STATES) for(const b of ORDER_STATES)
    if(canTransition(a,b)) assert.doesNotThrow(()=>assertTransition(a,b)); else assert.throws(()=>assertTransition(a,b));});
test("allergen unknown blocked, monotonic",()=>{ assert.equal(allergenVerdict(prod({allergens:null}),["nuts"]).ok,false);
  assert.equal(allergenVerdict(prod({allergens:[]}),["nuts"]).ok,true);
  assert.equal(allergenVerdict(prod({allergens:["nuts"]}),["nuts"]).ok,false);});
test("policy v2 reasons + simulate + slots",()=>{ const pol:Policy={version:3,maxQtyPerOrder:10,spendCapCents:2000,noDiscounts:true,
    openingHours:{1:{open:"08:00",close:"16:00"}},pickupSlotMinutes:30,pickupSlotCapacity:5,blackoutDates:["2026-12-25"]};
  const ctx={now:new Date("2026-12-28T10:00:00Z"),shopLocalDate:"2026-12-28",shopLocalDay:1,shopLocalTime:"10:00",slotBooked:0};
  assert.equal(evaluatePolicy(pol,[{product:prod(),qty:2}],ctx).allowed,true);
  const d=evaluatePolicy(pol,[{product:prod(),qty:12}],{...ctx,buyerNote:"discount please"});
  assert.equal(d.allowed,false); assert.ok(d.reasons.some(r=>r.code==="max_qty"&&r.ruleVersion===3));
  assert.ok(d.reasons.some(r=>r.code==="no_discounts"));
  assert.equal(evaluatePolicy(pol,[{product:prod(),qty:1}],{...ctx,shopLocalDate:"2026-12-25"}).allowed,false);
  assert.equal(evaluatePolicy(pol,[{product:prod({leadHours:24}),qty:1}],{...ctx,pickupAt:new Date(ctx.now.getTime()+3600_000)}).allowed,false);
  const sim=simulatePolicy(pol,[{lines:[{product:prod(),qty:2}],ctx},{lines:[{product:prod(),qty:99}],ctx}]);
  assert.deepEqual([sim.wouldBlock,sim.total],[1,2]); assert.equal(pickupSlots(pol,1)[0],"08:00");});
test("gap clustering unique buyers + waitlist",()=>{ assert.equal(normaliseGap("GF brownie please"),normaliseGap("gluten-free brownie"));
  const now=new Date(); const c=clusterGaps([
    {buyerKey:"a",text:"gf brownie",at:now},{buyerKey:"a",text:"gluten free brownie",at:now},
    {buyerKey:"b",text:"brownie gluten free",at:now},{buyerKey:"c",text:"oat flat white",at:now}]);
  assert.equal(c[0].uniqueBuyers,2); assert.equal(c[0].asks,3);
  const w=newWaitlist("w1","linden",c[0].key,"x@y.ie",now);
  assert.equal(notifyEligible(w,now),true); assert.equal(notifyEligible(optOut(w),now),false);
  assert.equal(notifyEligible(w,new Date(now.getTime()+91*86400_000)),false);});
test("quote expiry + canonical stable",()=>{ const now=new Date("2026-12-28T10:00:00Z");
  const q=buildQuote("q1","linden",[{productId:"p1",name:"Brownie",qty:2,unitCents:450,allergens:["egg"]}],"EUR",3,now);
  assert.equal(q.totalCents,900); assert.equal(quoteExpired(q,now),false);
  assert.equal(quoteExpired(q,new Date(now.getTime()+11*60_000)),true);
  assert.equal(canonicalQuote(q),canonicalQuote({...q}));});
