/** EU 14 allergens. Unknown allergens are never inferred. */
export const EU_ALLERGENS = ["gluten","crustaceans","egg","fish","peanuts","soy","dairy","nuts","celery","mustard","sesame","sulphites","lupin","molluscs"] as const;
export type Allergen = typeof EU_ALLERGENS[number];
export interface Product {
  id: string; shopId: string; name: string; priceCents: number; currency: string;
  available: boolean; stock: number; leadHours: number; category?: string;
  allergens: Allergen[] | null; // null = owner has not confirmed; never guess
}
export function allergenVerdict(p: Product, mustAvoid: Allergen[]): { ok: boolean; reason?: string } {
  if (mustAvoid.length === 0) return { ok: true };
  if (p.allergens === null) return { ok: false, reason: `Allergens for ${p.name} are not confirmed by the owner` };
  const hit = p.allergens.filter(a => mustAvoid.includes(a));
  return hit.length ? { ok: false, reason: `${p.name} contains ${hit.join(", ")}` } : { ok: true };
}
export function isAllergen(v: string): v is Allergen { return (EU_ALLERGENS as readonly string[]).includes(v); }
