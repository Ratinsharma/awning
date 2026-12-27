/** Demand gaps: normalise, cluster, count unique buyers, waitlist lifecycle. */
const SYNONYMS: Record<string,string> = { gf:"gluten free", "gluten-free":"gluten free", veggie:"vegetarian", decaf:"decaffeinated" };
export function normaliseGap(text: string): string {
  let t = text.toLowerCase().replace(/[^a-z0-9\s-]/g," ").replace(/\s+/g," ").trim();
  for (const [k,v] of Object.entries(SYNONYMS)) t = t.replace(new RegExp(`\\b${k}\\b`,"g"), v);
  t = t.replace(/\b(please|can i get|do you have|any|a|an|the|some)\b/g," ").replace(/\s+/g," ").trim();
  return t.split(" ").sort().join(" "); // word-order invariant cluster key
}
export interface GapAsk { buyerKey: string; text: string; at: Date; willingnessCents?: number }
export interface GapCluster { key: string; label: string; uniqueBuyers: number; asks: number; lastAt: Date; estWeeklyValueCents: number }
export function clusterGaps(asks: GapAsk[], typicalPriceCents = 450): GapCluster[] {
  const map = new Map<string,{label:string;buyers:Set<string>;asks:number;lastAt:Date}>();
  for (const a of asks) { const key = normaliseGap(a.text); if (!key) continue;
    const e = map.get(key) ?? { label:a.text, buyers:new Set(), asks:0, lastAt:a.at };
    e.buyers.add(a.buyerKey); e.asks++; if (a.at>e.lastAt) e.lastAt=a.at; map.set(key,e); }
  return [...map.entries()].map(([key,e])=>({ key, label:e.label, uniqueBuyers:e.buyers.size,
    asks:e.asks, lastAt:e.lastAt, estWeeklyValueCents:e.buyers.size*typicalPriceCents }))
    .sort((a,b)=>b.estWeeklyValueCents-a.estWeeklyValueCents || b.uniqueBuyers-a.uniqueBuyers);
}
export type WaitlistStatus = "active"|"opted_out"|"expired"|"notified"|"converted";
export interface WaitlistEntry { id:string; shopId:string; gapKey:string; contact:string; consentAt:Date; expiresAt:Date; status:WaitlistStatus }
export function newWaitlist(id:string, shopId:string, gapKey:string, contact:string, now:Date): WaitlistEntry {
  return { id, shopId, gapKey, contact, consentAt:now, expiresAt:new Date(now.getTime()+90*86400_000), status:"active" };
}
export function notifyEligible(e: WaitlistEntry, now: Date): boolean {
  return e.status==="active" && now < e.expiresAt;
}
export function optOut(e: WaitlistEntry): WaitlistEntry { return { ...e, status:"opted_out" }; }
