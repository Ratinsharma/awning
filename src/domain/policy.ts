import type { Allergen, Product } from "./catalog.ts";
import { allergenVerdict } from "./catalog.ts";
export interface OpeningHours { [day: number]: { open: string; close: string } | null } // day 0=Sun, "HH:MM" shop-local
export interface Policy {
  version: number; maxQtyPerOrder?: number; spendCapCents?: number; minOrderCents?: number;
  openingHours?: OpeningHours; blackoutDates?: string[]; // YYYY-MM-DD shop-local
  pickupSlotMinutes?: number; pickupSlotCapacity?: number;
  leadHoursByCategory?: Record<string, number>; noDiscounts?: boolean;
}
export interface PolicyLine { product: Product; qty: number }
export interface PolicyContext {
  now: Date; shopLocalDate: string; shopLocalDay: number; shopLocalTime: string;
  pickupAt?: Date; slotBooked?: number; buyerNote?: string; mustAvoid?: Allergen[];
}
export interface Reason { code: string; human: string; ruleVersion: number }
export interface PolicyDecision { allowed: boolean; reasons: Reason[]; totalCents: number }
const DISCOUNT = /\b(discount|coupon|promo|%\s*off)\b/i;
export function evaluatePolicy(policy: Policy, lines: PolicyLine[], ctx: PolicyContext): PolicyDecision {
  const reasons: Reason[] = [];
  const totalCents = lines.reduce((s,l)=>s+l.product.priceCents*l.qty,0);
  const qty = lines.reduce((s,l)=>s+l.qty,0);
  const add = (code: string, human: string) => reasons.push({ code, human, ruleVersion: policy.version });
  if (lines.length === 0) add("empty_cart","Cart is empty");
  if (policy.maxQtyPerOrder !== undefined && qty > policy.maxQtyPerOrder)
    add("max_qty",`Max ${policy.maxQtyPerOrder} per order (asked ${qty})`);
  if (policy.spendCapCents !== undefined && totalCents > policy.spendCapCents)
    add("spend_cap",`Order total exceeds the spend cap`);
  if (policy.minOrderCents !== undefined && totalCents < policy.minOrderCents)
    add("min_order",`Minimum order not met`);
  if (policy.blackoutDates?.includes(ctx.shopLocalDate)) add("blackout","Shop is closed that day");
  const hours = policy.openingHours?.[ctx.shopLocalDay];
  if (policy.openingHours && (!hours || ctx.shopLocalTime < hours.open || ctx.shopLocalTime >= hours.close))
    add("closed","Shop is closed at that time");
  if (policy.pickupSlotCapacity !== undefined && (ctx.slotBooked ?? 0) >= policy.pickupSlotCapacity)
    add("slot_full","That pickup slot is full");
  for (const l of lines) {
    if (!l.product.available) add("unavailable",`${l.product.name} is sold out`);
    if (l.qty > l.product.stock) add("stock",`Only ${l.product.stock} of ${l.product.name} left`);
    const lead = Math.max(l.product.leadHours, policy.leadHoursByCategory?.[l.product.category ?? ""] ?? 0);
    if (lead > 0 && ctx.pickupAt && ctx.pickupAt.getTime() - ctx.now.getTime() < lead*3600_000)
      add("lead_time",`${l.product.name} needs ${lead}h notice`);
    const v = allergenVerdict(l.product, ctx.mustAvoid ?? []);
    if (!v.ok) add("allergen", v.reason ?? "Allergen conflict");
  }
  if (policy.noDiscounts && ctx.buyerNote && DISCOUNT.test(ctx.buyerNote))
    add("no_discounts","Discounts are not accepted");
  return { allowed: reasons.length === 0, reasons, totalCents };
}
export interface PastOrder { lines: PolicyLine[]; ctx: PolicyContext }
export function simulatePolicy(policy: Policy, past: PastOrder[]): { wouldBlock: number; total: number; byCode: Record<string,number> } {
  const byCode: Record<string,number> = {}; let wouldBlock = 0;
  for (const o of past) { const d = evaluatePolicy(policy,o.lines,o.ctx);
    if (!d.allowed) { wouldBlock++; for (const r of d.reasons) byCode[r.code]=(byCode[r.code]??0)+1; } }
  return { wouldBlock, total: past.length, byCode };
}
export function pickupSlots(policy: Policy, day: number): string[] {
  const h = policy.openingHours?.[day]; if (!h) return [];
  const step = policy.pickupSlotMinutes ?? 30; const out: string[] = [];
  const toMin = (t:string)=>{const[a,b]=t.split(":").map(Number);return a*60+b;};
  for (let m=toMin(h.open); m<toMin(h.close); m+=step)
    out.push(`${String(Math.floor(m/60)).padStart(2,"0")}:${String(m%60).padStart(2,"0")}`);
  return out;
}
