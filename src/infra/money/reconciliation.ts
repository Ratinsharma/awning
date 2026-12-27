export interface ProviderTxn { paypalCaptureId:string; orderId:string; amountCents:number; currency:string; status:string }
export interface LedgerCapture { orderId:string; paypalCaptureId:string|null; amountCents:number; currency:string; capturedAt:number }
export interface ReconDiff { kind:"missing_capture"|"amount_mismatch"|"orphan_refund"|"stuck_pending"; orderId:string; detail:string; autoHealSafe:boolean }
export function reconcile(ledger:LedgerCapture[], provider:ProviderTxn[], now:number, stuckMs=15*60_000): ReconDiff[] {
  const diffs:ReconDiff[]=[]; const byCapture=new Map(provider.map(p=>[p.paypalCaptureId,p]));
  const ledgerCaptures=new Set(ledger.map(l=>l.paypalCaptureId).filter(Boolean));
  for(const l of ledger){
    if(!l.paypalCaptureId){ if(now-l.capturedAt>stuckMs) diffs.push({kind:"stuck_pending",orderId:l.orderId,detail:"no PayPal capture id",autoHealSafe:false}); continue; }
    const p=byCapture.get(l.paypalCaptureId);
    if(!p) diffs.push({kind:"missing_capture",orderId:l.orderId,detail:`capture ${l.paypalCaptureId} not at provider`,autoHealSafe:false});
    else if(p.amountCents!==l.amountCents||p.currency!==l.currency)
      diffs.push({kind:"amount_mismatch",orderId:l.orderId,detail:`ledger ${l.amountCents}${l.currency} vs provider ${p.amountCents}${p.currency}`,autoHealSafe:false});
  }
  for(const p of provider) if(!ledgerCaptures.has(p.paypalCaptureId))
    diffs.push({kind:p.status.includes("REFUND")?"orphan_refund":"missing_capture",orderId:p.orderId,
      detail:`provider ${p.paypalCaptureId} not in ledger`,autoHealSafe:p.status==="COMPLETED"});
  return diffs;
}
