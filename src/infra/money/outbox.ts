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

/* ---------------- DB-backed outbox (migration 0004 `outbox`) ----------------
 * Rows are written in the same statement as the state change they describe
 * (persist.ts). This drain is the worker side: claim due pending rows,
 * deliver at-least-once, back off on failure, dead-letter after
 * maxAttempts. A handler that cannot deliver yet because a credential /
 * channel is missing throws BlockedDelivery: the row stays pending
 * (attempts not burned, retry in an hour) instead of dying — e.g.
 * waitlist.notify while WhatsApp/email credentials and contact
 * envelope-encryption keys do not exist. That is a blocker, not a
 * failure, and last_error records it exactly. */
import type { SqlLike } from "./persist.ts";

export class BlockedDelivery extends Error {}

export interface DbOutboxRow {
  id: string; shopId: string; kind: string; payload: unknown; attempts: number;
}

export async function enqueueOutboxRows(
  sql: SqlLike,
  rows: { id: string; shopId: string; kind: string; payload: Record<string, unknown> }[],
): Promise<number> {
  if (rows.length === 0) return 0;
  const params: unknown[] = [];
  const values = rows.map((row) => {
    const p = (v: unknown) => `$${params.push(v)}`;
    return `(${p(row.id)}, ${p(row.shopId)}, ${p(row.kind)}, ${p(JSON.stringify(row.payload))}::jsonb)`;
  }).join(", ");
  const inserted = await sql.query<{ id: string }>(
    `insert into outbox (id, shop_id, kind, payload) values ${values} on conflict (id) do nothing returning id`,
    params,
  );
  return inserted.length;
}

export async function drainOutboxDb(
  sql: SqlLike,
  deliver: (row: DbOutboxRow) => Promise<void>,
  options: { limit?: number; maxAttempts?: number; now?: Date; rand?: () => number } = {},
): Promise<{ delivered: number; retried: number; dead: number; blocked: number }> {
  const limit = options.limit ?? 20;
  const maxAttempts = options.maxAttempts ?? 5;
  const now = options.now ?? new Date();
  const due = await sql.query<{ id: string; shop_id: string; kind: string; payload: unknown; attempts: number }>(
    `select id, shop_id, kind, payload, attempts from outbox
     where status = 'pending' and next_at <= $1 order by created_at limit $2`,
    [now.toISOString(), limit],
  );
  let delivered = 0, retried = 0, dead = 0, blocked = 0;
  for (const row of due) {
    // Claim: bump attempts + push next_at out. A concurrent drain that
    // loses this update (attempts already moved) skips the row.
    const claimed = await sql.query<{ id: string }>(
      `update outbox set attempts = attempts + 1,
         next_at = $2::timestamptz + ($3::bigint * interval '1 millisecond')
       where id = $1 and status = 'pending' and attempts = $4 returning id`,
      [row.id, now.toISOString(), backoffMs(row.attempts + 1, options.rand), row.attempts],
    );
    if (claimed.length === 0) continue;
    const attempts = row.attempts + 1;
    try {
      await deliver({
        id: row.id, shopId: row.shop_id, kind: row.kind,
        payload: typeof row.payload === "string" ? JSON.parse(row.payload) : row.payload,
        attempts,
      });
      await sql.query(
        `update outbox set status = 'delivered', last_error = null where id = $1`, [row.id],
      );
      delivered++;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (err instanceof BlockedDelivery) {
        await sql.query(
          `update outbox set attempts = attempts - 1, last_error = $2,
             next_at = $3::timestamptz + interval '1 hour' where id = $1`,
          [row.id, `blocked: ${message}`, now.toISOString()],
        );
        blocked++;
      } else if (attempts >= maxAttempts) {
        await sql.query(
          `update outbox set status = 'dead', last_error = $2 where id = $1`, [row.id, message],
        );
        dead++;
      } else {
        await sql.query(`update outbox set last_error = $2 where id = $1`, [row.id, message]);
        retried++;
      }
    }
  }
  return { delivered, retried, dead, blocked };
}
