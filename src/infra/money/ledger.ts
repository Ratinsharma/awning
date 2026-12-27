/** Double-entry-lite ledger. Append-only; balances rebuildable from entries. */
export const ACCOUNTS = ["buyer_clearing","shop_payable","platform_fee","paypal_fees","refunds","chargebacks"] as const;
export type Account = typeof ACCOUNTS[number];
export interface LedgerEntry { id:string; shopId:string; orderId:string; account:Account; debitCents:number; creditCents:number; currency:string; kind:string; at:string }
let seq=0; const eid=()=>`le_${Date.now().toString(36)}_${(++seq).toString(36)}`;
function pair(shopId:string,orderId:string,kind:string,currency:string,at:string,
  debit:Account,credit:Account,amount:number): LedgerEntry[] {
  if(!Number.isInteger(amount)||amount<=0) throw new Error(`ledger amount ${amount}`);
  return [
    {id:eid(),shopId,orderId,account:debit,debitCents:amount,creditCents:0,currency,kind,at},
    {id:eid(),shopId,orderId,account:credit,debitCents:0,creditCents:amount,currency,kind,at}];
}
export const postCapture=(s:string,o:string,amt:number,cur="EUR",at=new Date().toISOString())=>
  pair(s,o,"capture",cur,at,"buyer_clearing","shop_payable",amt);
export const postRefund=(s:string,o:string,amt:number,cur="EUR",at=new Date().toISOString())=>
  pair(s,o,"refund",cur,at,"refunds","buyer_clearing",amt);
export const postPlatformFee=(s:string,o:string,amt:number,cur="EUR",at=new Date().toISOString())=>
  amt===0?[]:pair(s,o,"platform_fee",cur,at,"shop_payable","platform_fee",amt);
export const postChargeback=(s:string,o:string,amt:number,cur="EUR",at=new Date().toISOString())=>
  pair(s,o,"chargeback",cur,at,"chargebacks","buyer_clearing",amt);
export function ledgerInvariant(entries:LedgerEntry[]): {ok:boolean; byOrder:Record<string,{debit:number;credit:number}>} {
  const byOrder:Record<string,{debit:number;credit:number}>={};
  for(const e of entries){const k=`${e.orderId}:${e.currency}`;byOrder[k]??={debit:0,credit:0};
    byOrder[k].debit+=e.debitCents;byOrder[k].credit+=e.creditCents;}
  return { ok:Object.values(byOrder).every(v=>v.debit===v.credit), byOrder };
}
export function balances(entries:LedgerEntry[]): Record<string,number> {
  const out:Record<string,number>={};
  for(const e of entries) out[e.account]=(out[e.account]??0)+e.creditCents-e.debitCents;
  return out;
}
export function assertPartialRefund(capturedCents:number, alreadyRefundedCents:number, refundCents:number): void {
  if(!Number.isInteger(refundCents)||refundCents<=0) throw new Error("refund amount");
  if(alreadyRefundedCents+refundCents>capturedCents) throw new Error("refund exceeds captured");
}
