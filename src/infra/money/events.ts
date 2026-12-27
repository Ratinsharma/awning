export interface OrderEvent { id:string; shopId:string; orderId:string; actor:"owner"|"staff"|"buyer"|"agent"|"system";
  kind:string; fromState?:string; toState?:string; reason?:string; idempotencyKey?:string; at:string }
let seq=0;
export function orderEvent(e:Omit<OrderEvent,"id"|"at">, now=new Date()): OrderEvent {
  return {...e,id:`ev_${now.getTime().toString(36)}_${(++seq).toString(36)}`,at:now.toISOString()};
}
