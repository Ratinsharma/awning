/** Outbox: intent written with state change; worker delivers at-least-once. */
export type OutboxStatus="pending"|"delivered"|"dead";
export interface OutboxRow { id:string; shopId:string; kind:string; payload:unknown; status:OutboxStatus;
  attempts:number; nextAt:number; createdAt:number; lastError?:string }
export interface OutboxStore { rows:OutboxRow[] }
export const newStore=():OutboxStore=>({rows:[]});
export function enqueue(store:OutboxStore,row:Omit<OutboxRow,"status"|"attempts"|"nextAt">):OutboxRow{
  const r:OutboxRow={...row,status:"pending",attempts:0,nextAt:row.createdAt};store.rows.push(r);return r;}
export function backoffMs(attempt:number,rand:()=>number=Math.random):number{
  return Math.min(60_000, 1000*2**attempt) + Math.floor(rand()*250);}
export async function drainOutbox(store:OutboxStore, now:number,
  deliver:(row:OutboxRow)=>Promise<void>, maxAttempts=5, rand:()=>number=Math.random)
  :Promise<{delivered:number;retried:number;dead:number}>{
  let delivered=0,retried=0,dead=0; const seen=new Set<string>();
  for(const row of store.rows){
    if(row.status!=="pending"||row.nextAt>now||seen.has(row.id)) continue; seen.add(row.id);
    try{ await deliver(row); row.status="delivered"; delivered++; }
    catch(err){ row.attempts++; row.lastError=err instanceof Error?err.message:String(err);
      if(row.attempts>=maxAttempts){row.status="dead";dead++;}
      else{row.nextAt=now+backoffMs(row.attempts,rand);retried++;} }
  }
  return {delivered,retried,dead};
}
