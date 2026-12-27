import { DomainError } from "./money.ts";
/** Order states. DB statuses (0003) are a subset; domain adds pre/post states. */
export const ORDER_STATES = ["quoted","blocked","owner_review","awaiting_approval","approved","capture_pending","captured","tracked","fulfilled","refund_proposed","refund_pending","partially_refunded","refunded","expired","voided","needs_attention"] as const;
export type OrderState = typeof ORDER_STATES[number];
export const TRANSITIONS: Record<OrderState, readonly OrderState[]> = {
  quoted: ["blocked","owner_review","awaiting_approval","expired","voided"],
  blocked: [],
  owner_review: ["awaiting_approval","blocked","expired","voided","needs_attention"],
  awaiting_approval: ["approved","capture_pending","expired","voided","needs_attention"],
  approved: ["capture_pending","voided","needs_attention"],
  capture_pending: ["captured","needs_attention","voided"],
  captured: ["tracked","fulfilled","refund_proposed","refund_pending","needs_attention"],
  tracked: ["fulfilled","refund_proposed","refund_pending"],
  fulfilled: ["refund_proposed","refund_pending"],
  refund_proposed: ["refund_pending","captured","fulfilled","needs_attention"],
  refund_pending: ["partially_refunded","refunded","needs_attention"],
  partially_refunded: ["refund_pending","refunded","needs_attention"],
  refunded: [],
  expired: [],
  voided: [],
  needs_attention: ["awaiting_approval","capture_pending","captured","refund_pending","refunded","voided","blocked"],
};
export const TERMINAL: ReadonlySet<OrderState> = new Set(["blocked","refunded","expired","voided"]);
export function canTransition(from: OrderState, to: OrderState): boolean { return TRANSITIONS[from].includes(to); }
export function assertTransition(from: OrderState, to: OrderState): void {
  if (!canTransition(from,to)) throw new DomainError("illegal_transition", `Order cannot go ${from} -> ${to}`);
}
export function isTerminal(s: OrderState): boolean { return TERMINAL.has(s); }
/** Captured is reachable only via capture_pending (never directly from quote). */
export function reachableWithoutApproval(): boolean { return canTransition("quoted","captured"); }
