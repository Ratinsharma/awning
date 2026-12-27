import { DomainError } from "./money.ts";
export interface QuoteLine { productId:string; name:string; qty:number; unitCents:number; allergens:string[]|null }
export interface Quote { id:string; shopId:string; lines:QuoteLine[]; totalCents:number; currency:string; policyVersion:number; issuedAt:string; expiresAt:string }
export function buildQuote(id:string, shopId:string, lines:QuoteLine[], currency:string, policyVersion:number, now:Date, ttlMinutes=10): Quote {
  if (!lines.length) throw new DomainError("empty_quote","Quote needs lines");
  const totalCents = lines.reduce((s,l)=>{ if(!Number.isInteger(l.qty)||l.qty<=0) throw new DomainError("qty_invalid","qty"); return s+l.qty*l.unitCents; },0);
  return { id, shopId, lines, totalCents, currency, policyVersion,
    issuedAt:now.toISOString(), expiresAt:new Date(now.getTime()+ttlMinutes*60_000).toISOString() };
}
export function quoteExpired(q:Quote, now:Date): boolean { return now.getTime() >= Date.parse(q.expiresAt); }
export function canonicalQuote(q:Quote): string {
  return JSON.stringify([q.id,q.shopId,q.currency,q.totalCents,q.policyVersion,q.expiresAt,
    q.lines.map(l=>[l.productId,l.qty,l.unitCents])]);
}
