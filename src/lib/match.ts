const STOP = new Set([
  "a",
  "an",
  "the",
  "of",
  "and",
  "for",
  "with",
  "without",
  "under",
  "please",
  "i",
  "want",
  "me",
  "to",
  "get",
  "one",
  "some",
  "nut",
  "nuts",
  "free",
  "today",
  "tomorrow",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "hour",
  "hours",
  "pickup",
  "in",
  "have",
  "allergy",
  "allergic",
  "any",
  "no",
]);

export const WORD_NUMBERS: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  sixteen: 16,
  seventeen: 17,
  eighteen: 18,
  nineteen: 19,
  twenty: 20,
};

/** Singularise a plain English plural token ("scones" -> "scone"). */
export function singular(token: string): string {
  if (token.length > 3 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && /(?:ches|shes|sses|xes|zes)$/.test(token)) return token.slice(0, -2);
  if (token.length > 2 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

function rawTokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .split(" ")
    .map((token) => token.trim())
    .filter(Boolean);
}

function tokens(text: string): string[] {
  return rawTokens(text)
    .filter((token) => token.length >= 3 && !STOP.has(token) && !(token in WORD_NUMBERS))
    .map(singular);
}

/**
 * Canonical allergens a buyer asked to be free of, in the order stated.
 * Allergens are never inferred from an item name here: this only reads the
 * buyer's own dietary modifiers ("gluten-free", "without nuts",
 * "nut allergy", "gf", ...). Whether an item actually contains the
 * allergen is decided from the board's owner-confirmed allergen list.
 */
export function dietaryFreeFrom(text: string): string[] {
  const lower = ` ${text.toLowerCase()} `;
  const found: Array<{ allergen: string; at: number }> = [];
  const add = (allergen: string, pattern: RegExp) => {
    const match = pattern.exec(lower);
    if (match && !found.some((entry) => entry.allergen === allergen)) {
      found.push({ allergen, at: match.index });
    }
  };
  add(
    "nuts",
    /\bnut[-\s]?free\b|\bno nuts?\b|\bwithout (?:any )?nuts?\b|\bfree from nuts?\b|\bnut allergy\b|\ballergic to nuts?\b|\bpeanut[-\s]?free\b/,
  );
  add(
    "gluten",
    /\bgluten[-\s]?free\b|\bno gluten\b|\bwithout (?:any )?gluten\b|\bfree from gluten\b|\bgluten allergy\b|\ballergic to gluten\b|\bgf\b/,
  );
  add(
    "dairy",
    /\bdairy[-\s]?free\b|\bmilk[-\s]?free\b|\blactose[-\s]?free\b|\bno dairy\b|\bwithout (?:any )?dairy\b|\bfree from dairy\b|\bdairy allergy\b|\ballergic to dairy\b/,
  );
  add(
    "egg",
    /\begg[-\s]?free\b|\bno eggs?\b|\bwithout (?:any )?eggs?\b|\bfree from eggs?\b|\begg allergy\b|\ballergic to eggs?\b/,
  );
  add(
    "soy",
    /\bsoy[-\s]?free\b|\bsoya[-\s]?free\b|\bno soy\b|\bwithout (?:any )?soy\b|\bsoy allergy\b/,
  );
  return found.sort((a, b) => a.at - b.at).map((entry) => entry.allergen);
}

export function wantsNutFree(text: string): boolean {
  return dietaryFreeFrom(text).includes("nuts");
}

/** A clause that only states a nut-free intent, e.g. "no nuts", "I have a nut allergy". */
function isNutIntentClause(part: string): boolean {
  if (!wantsNutFree(part)) return false;
  const intentWords = new Set([
    "i",
    "have",
    "a",
    "an",
    "the",
    "nut",
    "nuts",
    "peanut",
    "free",
    "no",
    "without",
    "any",
    "allergy",
    "allergic",
    "to",
    "please",
    "im",
  ]);
  return rawTokens(part).every((token) => intentWords.has(token));
}

/** A clause that only states a spend cap, e.g. "under €60", "max 60 euros". */
function isCapOnlyClause(part: string): boolean {
  if (spendCapCents(part) == null) return false;
  const rest = part
    .toLowerCase()
    .replace(
      /(?:under|below|max(?:imum)?|up to|no more than|cap(?:ped)?(?: at)?|budget(?: of)?)?\s*€?\s*\d{1,4}(?:[.,]\d{2})?\s*(?:euros?|eur|cap)?/g,
      " ",
    );
  return rawTokens(rest).every((token) => STOP.has(token));
}

export function clauses(text: string): string[] {
  return text
    .split(/\band\b|,|&/i)
    .map((part) => part.replace(/\([^)]*\)/g, " ").trim())
    .filter((part) => part.length > 0 && !isNutIntentClause(part) && !isCapOnlyClause(part))
    .filter((part) => tokens(part).length > 0);
}

// Variant words that describe *which* item is wanted. If the buyer asks for
// one of these and the matched board item does not carry it in its name,
// selling the plain item would be a silent substitution: clarify instead.
const VARIANT_TOKENS = new Set([
  "chocolate",
  "vanilla",
  "lemon",
  "strawberry",
  "raspberry",
  "blueberry",
  "coffee",
  "matcha",
  "caramel",
  "honey",
  "almond",
  "hazelnut",
  "pistachio",
  "coconut",
  "banana",
  "apple",
  "cinnamon",
  "ginger",
  "mint",
  "orange",
  "oat",
  "decaf",
  "iced",
  "toasted",
  "vegan",
  "vegetarian",
  "large",
  "small",
]);

function hasExplicitQty(clause: string): boolean {
  if (/\b\d+\b/.test(stripCapAndDuration(clause))) return true;
  return rawTokens(clause).some(
    (token) => token in WORD_NUMBERS || token === "a" || token === "an",
  );
}

export function matchClause<T extends { name: string; allergens?: string[] }>(
  clause: string,
  products: T[],
): T | null {
  const want = tokens(clause);
  if (want.length === 0) return null;
  const wantRaw = rawTokens(clause).filter(
    (token) => token.length >= 3 && !STOP.has(token) && !(token in WORD_NUMBERS),
  );
  // Dietary modifiers gate here (except nut-free, which authorize() blocks
  // explicitly): a gluten-free ask must never be matched to an item whose
  // owner-confirmed allergens include gluten, or whose allergens are
  // unknown. Unknown means ask the shop, never guess.
  const freeFrom = dietaryFreeFrom(clause).filter((allergen) => allergen !== "nuts");
  const explicitQty = hasExplicitQty(clause);

  const scored: Array<{ item: T; score: number; exact: boolean }> = [];
  for (const item of products) {
    const haveRaw = rawTokens(item.name).filter((token) => token.length >= 3 && !STOP.has(token));
    const have = new Set(haveRaw.map(singular));
    const score = want.filter((token) => have.has(token)).length;
    if (score === 0) continue;
    // A named variant the item does not carry is a different item.
    if (want.some((token) => VARIANT_TOKENS.has(token) && !have.has(token))) continue;
    // Dietary gate against owner-confirmed allergens only.
    if (freeFrom.length > 0) {
      if (!item.allergens) continue;
      const allergens = item.allergens.map((allergen) => allergen.toLowerCase());
      const unknown = allergens.some((allergen) => /unknown/.test(allergen));
      if (unknown || freeFrom.some((allergen) => allergens.includes(allergen))) continue;
    }
    // A bare plural ("scones", "teas") states no quantity: clarify rather
    // than guess one. With an explicit quantity ("2 scones", "two scones")
    // the plural is just grammar. A plural that is the item's own name
    // ("chips" for "Chips") is not a bare plural.
    if (!explicitQty) {
      const barePlural = wantRaw.some(
        (token) =>
          singular(token) !== token && have.has(singular(token)) && !haveRaw.includes(token),
      );
      if (barePlural) continue;
    }
    const exact = have.size === want.length && want.every((token) => have.has(token));
    scored.push({ item, score, exact });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0];
  const tied = scored.filter((entry) => entry.score === top.score);
  if (tied.length > 1) {
    // Ambiguous ("tea cake" ties tea and cake): clarify, unless exactly one
    // candidate is the full name the buyer asked for.
    const exact = tied.filter((entry) => entry.exact);
    if (exact.length === 1) return exact[0].item;
    return null;
  }
  return top.item;
}

/** Remove spend-cap amounts and durations so they are never read as quantity. */
function stripCapAndDuration(clause: string): string {
  return clause
    .toLowerCase()
    .replace(
      /(?:under|below|max(?:imum)?|up to|no more than|cap(?:ped)?(?: at)?|budget(?: of)?)\s*€?\s*\d{1,4}(?:[.,]\d{2})?\s*(?:euros?|eur)?/g,
      " ",
    )
    .replace(/€\s*\d{1,4}(?:[.,]\d{2})?\s*(?:cap)?/g, " ")
    .replace(/\b\d{1,4}(?:[.,]\d{2})?\s*(?:euros?|eur)\b/g, " ")
    .replace(/\bin\s+(?:an?|\d+|one|two|three)\s+(?:hours?|minutes?|days?)\b/g, " ")
    .replace(/\b\d+\s*(?:hours?|minutes?)\b/g, " ");
}

export function qtyIn(clause: string): number {
  const stripped = stripCapAndDuration(clause);
  const digit = stripped.match(/\b(\d{1,3})\b/);
  if (digit) return Number(digit[1]); // an explicit 0 stays 0: authorize() blocks it
  for (const token of rawTokens(stripped)) {
    if (token in WORD_NUMBERS) return WORD_NUMBERS[token];
  }
  return 1;
}

const WEEKDAYS: Record<string, number> = {
  sunday: 0,
  monday: 1,
  tuesday: 2,
  wednesday: 3,
  thursday: 4,
  friday: 5,
  saturday: 6,
};

export function pickupFrom(text: string, now: Date): Date | null {
  if (/in\s*(?:an|1|one)\s*hour/i.test(text) || /\btoday\b/i.test(text)) {
    return new Date(now.getTime() + 60 * 60 * 1000);
  }
  // Date-only pickups use the same 10:00 convention as "Saturday" always
  // has: a named day resolves to 10:00 UTC that day, never to a guessed
  // time that would sneak past a notice rule. authorize() still blocks
  // when that moment is inside the notice window.
  if (/\btomorrow\b/i.test(text)) {
    const when = new Date(now);
    when.setUTCDate(when.getUTCDate() + 1);
    when.setUTCHours(10, 0, 0, 0);
    return when;
  }
  const weekday = text
    .toLowerCase()
    .match(/\b(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (weekday) {
    const when = new Date(now);
    const add = (WEEKDAYS[weekday[1]] - when.getUTCDay() + 7) % 7 || 7;
    when.setUTCDate(when.getUTCDate() + add);
    when.setUTCHours(10, 0, 0, 0);
    return when;
  }
  return null;
}

export function spendCapCents(text: string): number | undefined {
  const match = text.match(
    /(?:under|below|max(?:imum)?|up to|no more than|cap(?:ped)?(?: at)?|budget(?: of)?|€|eur)\s*€?\s*(\d{1,4})(?:[.,](\d{2}))?/i,
  );
  if (!match) {
    const euros = text.match(/\b(\d{1,4})(?:[.,](\d{2}))?\s*(?:euros?|eur)\b/i);
    if (!euros) return undefined;
    return Number(euros[1]) * 100 + (euros[2] ? Number(euros[2]) : 0);
  }
  return Number(match[1]) * 100 + (match[2] ? Number(match[2]) : 0);
}

/**
 * The cap authorize() must enforce. A buyer-stated cap in the query text can
 * only ever *lower* a server-verified mandate cap, never raise it: typing
 * "under €60" must not defeat a €10 mandate. With no mandate, the
 * buyer-stated cap is the buyer's own limit on their own order.
 */
export function effectiveSpendCapCents(
  query: string,
  mandateCapCents?: number | null,
): number | undefined {
  const stated = spendCapCents(query);
  if (mandateCapCents == null || !Number.isFinite(mandateCapCents)) return stated;
  const mandate = Math.max(0, Math.floor(mandateCapCents));
  return stated == null ? mandate : Math.min(stated, mandate);
}
