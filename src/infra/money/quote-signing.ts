import { createHmac, timingSafeEqual } from "node:crypto";
import { canonicalQuote, quoteExpired, type Quote } from "../../domain/quote.ts";
export function signQuote(q:Quote, key:string): string {
  return createHmac("sha256",key).update(canonicalQuote(q)).digest("hex");
}
export function verifyQuote(q:Quote, sig:string, key:string, now:Date): {ok:boolean;reason?:string} {
  if(quoteExpired(q,now)) return {ok:false,reason:"quote expired"};
  const exp=signQuote(q,key);
  const ok=sig.length===exp.length&&timingSafeEqual(Buffer.from(sig),Buffer.from(exp));
  return ok?{ok:true}:{ok:false,reason:"signature mismatch"};
}
