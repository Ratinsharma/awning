import { createHmac, timingSafeEqual } from "node:crypto";
/** PayPal webhook core. Verifier is an interface: HMAC impl is for local/tests
 *  and is NOT PayPal certificate verification (deferred, needs PayPal webhook id + cert fetch). */
export interface WebhookVerifier { verify(rawBody:string, headers:Record<string,string>): boolean }
export function hmacVerifier(secret:string): WebhookVerifier {
  return { verify(raw,headers){ const sig=headers["x-awning-signature"]??"";
    const exp=createHmac("sha256",secret).update(raw).digest("hex");
    return sig.length===exp.length && timingSafeEqual(Buffer.from(sig),Buffer.from(exp)); } };
}
export interface WebhookEvent { id:string; event_type:string; resource?:Record<string,unknown> }
export type WebhookOutcome="processed"|"duplicate"|"parked"|"rejected";
export class WebhookProcessor {
  seen=new Set<string>(); parked:WebhookEvent[]=[]; processed:WebhookEvent[]=[];
  capturedOrders=new Set<string>(); verifier:WebhookVerifier;
  constructor(verifier:WebhookVerifier){this.verifier=verifier;}
  markCaptured(orderId:string){this.capturedOrders.add(orderId);}
  handle(raw:string,headers:Record<string,string>):WebhookOutcome{
    if(!this.verifier.verify(raw,headers)) return "rejected";
    let ev:WebhookEvent; try{ev=JSON.parse(raw);}catch{return "rejected";}
    if(!ev.id||!ev.event_type) return "rejected";
    if(this.seen.has(ev.id)) return "duplicate";
    this.seen.add(ev.id);
    const orderId=String(ev.resource?.["custom_id"]??ev.resource?.["id"]??"");
    if(ev.event_type.includes("REFUND") && orderId && !this.capturedOrders.has(orderId)){
      this.parked.push(ev); return "parked"; }
    if(ev.event_type.includes("CAPTURE")&&orderId) this.capturedOrders.add(orderId);
    this.processed.push(ev);
    // re-drive parked refunds now capture known
    this.parked=this.parked.filter(p=>{const oid=String(p.resource?.["custom_id"]??"");
      if(this.capturedOrders.has(oid)){this.processed.push(p);return false;} return true;});
    return "processed";
  }
}
