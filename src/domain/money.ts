/** Branded money: integer minor units only. A raw number is not money. */
export type Cents = number & { readonly __cents: unique symbol };
export type Currency = string & { readonly __currency: unique symbol };
export interface Money { cents: Cents; currency: Currency }
export class DomainError extends Error { code: string; constructor(code: string, message: string) { super(message); this.name = "DomainError"; this.code = code; } }
export function cents(n: number): Cents {
  if (!Number.isInteger(n)) throw new DomainError("money_not_integer", `Money must be integer minor units, got ${n}`);
  return n as Cents;
}
export function currency(code: string): Currency {
  if (!/^[A-Z]{3}$/.test(code)) throw new DomainError("currency_invalid", `Currency must be ISO 4217 alpha-3, got ${code}`);
  return code as Currency;
}
export function money(c: number, cur = "EUR"): Money { return { cents: cents(c), currency: currency(cur) }; }
function same(a: Money, b: Money) { if (a.currency !== b.currency) throw new DomainError("currency_mismatch", `${a.currency} vs ${b.currency}`); }
export function addMoney(a: Money, b: Money): Money { same(a,b); return { cents: cents(a.cents+b.cents), currency: a.currency }; }
export function subMoney(a: Money, b: Money): Money { same(a,b); return { cents: cents(a.cents-b.cents), currency: a.currency }; }
export function mulQty(m: Money, qty: number): Money {
  if (!Number.isInteger(qty) || qty < 0) throw new DomainError("qty_invalid", `qty ${qty}`);
  return { cents: cents(m.cents*qty), currency: m.currency };
}
export function sumMoney(items: Money[], cur = "EUR"): Money { return items.reduce(addMoney, money(0, cur)); }
export function cmpMoney(a: Money, b: Money): number { same(a,b); return a.cents-b.cents; }
export function formatMoney(m: Money, locale = "en-IE"): string {
  return new Intl.NumberFormat(locale, { style: "currency", currency: m.currency }).format(m.cents/100);
}
