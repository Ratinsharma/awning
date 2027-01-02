// Page-local board. One object per tab. Nothing here writes storage or the network.

const STOP = new Set([
  "a", "an", "the", "of", "and", "for", "with", "without", "under", "please",
  "i", "want", "me", "to", "get", "one", "some", "nut", "nuts", "free",
  "today", "tomorrow", "monday", "tuesday", "wednesday", "thursday", "friday",
  "saturday", "sunday", "hour", "hours", "pickup", "in", "have", "allergy",
  "allergic", "any", "no",
]);

const VARIANTS = new Set([
  "chocolate", "vanilla", "lemon", "strawberry", "raspberry", "blueberry",
  "coffee", "matcha", "caramel", "honey", "almond", "hazelnut", "pistachio",
  "coconut", "banana", "apple", "cinnamon", "ginger", "mint", "orange",
  "oat", "decaf", "iced", "toasted", "vegan", "vegetarian", "large", "small",
]);

const DISCOUNT =
  /\b(d[i1!]scount|coupon|c0upon|promo|pr0mo|%\s*off|percent\s+off|half[-\s]price|on the house|free of charge|for free|complimentary|staff\s*\d+)\b/i;

function singular(token) {
  if (token.length > 3 && token.endsWith("ies")) return `${token.slice(0, -3)}y`;
  if (token.length > 3 && /(?:ches|shes|sses|xes|zes)$/.test(token)) return token.slice(0, -2);
  if (token.length > 2 && token.endsWith("s") && !token.endsWith("ss")) return token.slice(0, -1);
  return token;
}

function rawTokens(text) {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").map((token) => token.trim()).filter(Boolean);
}

function tokens(text) {
  return rawTokens(text).filter((token) => token.length >= 3 && !STOP.has(token)).map(singular);
}

export function euros(cents) {
  return `EUR ${(cents / 100).toFixed(2)}`;
}

function cloneItem(item) {
  return {
    name: item.name,
    priceCents: item.priceCents,
    available: item.available,
    leadHours: item.leadHours,
    allergens: [...(item.allergens ?? [])],
    detail: item.detail ?? "",
  };
}

export function spendCapCents(text) {
  const match = text.match(
    /(?:under|below|max(?:imum)?|up to|no more than)\s*€?\s*(\d{1,4})(?:[.,](\d{2}))?/i,
  );
  if (!match) return null;
  return Number(match[1]) * 100 + (match[2] ? Number(match[2]) : 0);
}

function isNutOnly(part) {
  if (!/nut[-\s]?free|no nuts|without nuts/i.test(part)) return false;
  const intent = new Set(["i", "have", "a", "an", "the", "nut", "nuts", "free", "no", "without", "any", "please"]);
  return rawTokens(part).every((token) => intent.has(token));
}

function isCapOnly(part) {
  if (spendCapCents(part) == null) return false;
  const rest = part.replace(
    /(?:under|below|max(?:imum)?|up to|no more than)\s*€?\s*\d{1,4}(?:[.,]\d{2})?\s*(?:euros?|eur)?/gi,
    " ",
  );
  return tokens(rest).length === 0;
}

export function clauses(text) {
  return text
    .split(/\band\b|,|&/i)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !isNutOnly(part) && !isCapOnly(part) && tokens(part).length > 0);
}

export function matchClause(clause, products) {
  const want = tokens(clause);
  if (want.length === 0) return null;
  const scored = [];
  for (const item of products) {
    const have = new Set(rawTokens(item.name).filter((token) => token.length >= 3 && !STOP.has(token)).map(singular));
    if (want.some((token) => VARIANTS.has(token) && !have.has(token))) continue;
    const score = want.filter((token) => have.has(token)).length;
    if (score === 0) continue;
    scored.push({ item, score });
  }
  if (scored.length === 0) return null;
  scored.sort((a, b) => b.score - a.score);
  const top = scored[0].score;
  const tied = scored.filter((entry) => entry.score === top);
  if (tied.length > 1) return null;
  return tied[0].item;
}

function drinkAlternative(clause, products) {
  if (/gluten-free|gluten free/i.test(clause)) return null;
  if (!/flat white|oat|coffee|latte|cappuccino|milk/i.test(clause)) return null;
  return products.find((product) => product.available && /tea/i.test(product.name)) ?? null;
}

function qtyIn(clause) {
  const stripped = clause.replace(
    /(?:under|below|max(?:imum)?|up to|no more than)\s*€?\s*\d{1,4}(?:[.,]\d{2})?\s*(?:euros?|eur)?/gi,
    " ",
  );
  const digit = stripped.match(/\b(\d{1,3})\b/);
  if (digit) return Number(digit[1]);
  return 1;
}

function pickupOffset(query) {
  if (/in\s+(?:an|1|one)\s+hour/i.test(query) || /\btoday\b/i.test(query)) return 60 * 60 * 1000;
  return null;
}

function wantsNutFree(query) {
  return /nut[-\s]?free|no nuts|without (?:any )?nuts/i.test(query);
}

/**
 * @param {typeof import("./linden-menu.js").menu} menu
 * @param {{ now?: () => number, id?: string }} [opts]
 */
export function createSession(menu, opts = {}) {
  const now = opts.now ?? (() => Date.now());
  let seq = 0;
  const state = {
    id: opts.id ?? `page-${Math.random().toString(36).slice(2, 8)}`,
    products: menu.opening.map(cloneItem),
    gaps: [],
    orders: [],
    ask: null,
  };

  function resolve(query, useAlternatives) {
    const issues = [];
    const lines = [];
    const notes = [];
    for (const clause of clauses(query)) {
      const found = matchClause(clause, state.products);
      if (!found) {
        const alt = drinkAlternative(clause, state.products);
        if (useAlternatives && alt) {
          lines.push({ name: alt.name, qty: 1, unitCents: alt.priceCents, allergens: [...alt.allergens], leadHours: alt.leadHours });
          notes.push(`${clause} is not on the board. Offering ${alt.name} instead.`);
          continue;
        }
        issues.push({
          code: "ITEM_NOT_ON_BOARD",
          clause,
          alternative: alt ? { name: alt.name, priceCents: alt.priceCents } : null,
        });
        continue;
      }
      if (!found.available) {
        issues.push({ code: "SOLD_OUT", clause, name: found.name, alternative: null });
        continue;
      }
      lines.push({
        name: found.name,
        qty: qtyIn(clause),
        unitCents: found.priceCents,
        allergens: [...found.allergens],
        leadHours: found.leadHours,
      });
    }
    return { issues, lines, notes, capCents: spendCapCents(query), nutFree: wantsNutFree(query) };
  }

  function rememberGaps(query, resolved) {
    const open = new Map(state.gaps.filter((gap) => gap.status === "open").map((gap) => [gap.clause.toLowerCase(), gap]));
    state.gaps = resolved.issues
      .filter((issue) => issue.code === "ITEM_NOT_ON_BOARD")
      .map((issue) => {
        const prior = open.get(issue.clause.toLowerCase());
        return prior ?? { id: `gap-${++seq}`, clause: issue.clause, status: "open", alternative: issue.alternative };
      });
    for (const gap of state.gaps) {
      const issue = resolved.issues.find((item) => item.clause.toLowerCase() === gap.clause.toLowerCase());
      if (issue) gap.alternative = issue.alternative;
    }
    state.ask = { query, useAlternatives: false, resolved };
  }

  function decide(query, lines, notes) {
    const rules = menu.rules;
    if (lines.length === 0) return { ok: false, ruleId: "empty", reason: "The cart is empty." };
    if (lines.some((line) => !Number.isInteger(line.qty) || line.qty < 1)) {
      return { ok: false, ruleId: "qty", reason: "Quantity has to be a whole number." };
    }
    if (wantsNutFree(query)) {
      for (const line of lines) {
        if (line.allergens.some((allergen) => /nut/i.test(allergen))) {
          return { ok: false, ruleId: "intent-nut-free", reason: `${line.name} contains nuts. The ask says nut-free.` };
        }
      }
    }
    const total = lines.reduce((sum, line) => sum + line.unitCents * line.qty, 0);
    const cap = spendCapCents(query);
    if (cap != null && total > cap) {
      return { ok: false, ruleId: "intent-cap", reason: "This cart is over the spend cap written in the ask." };
    }
    if (rules.noDiscounts && DISCOUNT.test(notes ?? "")) {
      return { ok: false, ruleId: "no-discounts", reason: "Discounts are refused. The note looked like a discount code." };
    }
    const qty = lines.reduce((sum, line) => sum + line.qty, 0);
    if (qty > rules.maxPerOrder) {
      return { ok: false, ruleId: "max-qty", reason: `Max ${rules.maxPerOrder} items per order.` };
    }
    const at = now();
    for (const line of lines) {
      const named = rules.noticeMatch && line.name.toLowerCase().includes(String(rules.noticeMatch).toLowerCase());
      const hours = Math.max(named ? rules.noticeHours : 0, line.leadHours || 0);
      if (hours <= 0) continue;
      const offset = pickupOffset(query);
      if (offset == null || offset < hours * 60 * 60 * 1000) {
        return { ok: false, ruleId: "notice", reason: `${line.name} needs ${hours} hours' notice.` };
      }
    }
    const recent = state.orders.filter((order) => at - order.at < 60_000).length;
    if (recent >= rules.maxPerMinute) {
      return { ok: false, ruleId: "rate", reason: `Max ${rules.maxPerMinute} orders a minute. This burst was stopped.` };
    }
    return { ok: true, totalCents: total, at };
  }

  return {
    state,
    ask(query) {
      const text = String(query ?? "").slice(0, 500);
      const resolved = resolve(text, false);
      rememberGaps(text, resolved);
      state.ask = { query: text, useAlternatives: false, resolved };
      return state.ask;
    },
    setAlternative(useAlternatives) {
      if (!state.ask) return null;
      const resolved = resolve(state.ask.query, Boolean(useAlternatives));
      state.ask = { query: state.ask.query, useAlternatives: Boolean(useAlternatives), resolved };
      return state.ask;
    },
    addFromGap(gapId) {
      const gap = state.gaps.find((item) => item.id === gapId && item.status === "open");
      if (!gap) return { ok: false, ruleId: "gap", reason: "That gap is not open on this board." };
      const fixture = matchClause(gap.clause, menu.addable);
      if (!fixture || !Number.isInteger(fixture.priceCents) || fixture.priceCents <= 0) {
        return {
          ok: false,
          ruleId: "no-price",
          reason: "No price for this ask in src/lib/boards.ts. This page will not invent one.",
        };
      }
      if (!state.products.some((product) => product.name.toLowerCase() === fixture.name.toLowerCase())) {
        state.products.push(cloneItem(fixture));
      }
      gap.status = "filled";
      if (state.ask) this.setAlternative(state.ask.useAlternatives);
      return { ok: true, name: fixture.name, priceCents: fixture.priceCents };
    },
    placeOrder(notes = "") {
      if (!state.ask) return { ok: false, ruleId: "empty", reason: "Ask for something first." };
      const resolved = resolve(state.ask.query, state.ask.useAlternatives);
      state.ask = { ...state.ask, resolved };
      if (resolved.issues.length > 0) {
        return { ok: false, ruleId: "incomplete", reason: "The board still cannot fill every line of this ask." };
      }
      const decision = decide(state.ask.query, resolved.lines, notes);
      if (!decision.ok) return decision;
      const order = {
        id: `local-${++seq}`,
        lines: resolved.lines.map(({ name, qty, unitCents }) => ({ name, qty, unitCents })),
        totalCents: decision.totalCents,
        at: decision.at,
        capture: null,
      };
      state.orders.push(order);
      return { ok: true, order };
    },
    capture(orderId) {
      const order = state.orders.find((item) => item.id === orderId);
      if (!order) return { ok: false, ruleId: "order", reason: "That order is not on this board." };
      if (!order.capture) {
        order.capture = {
          kind: "replay",
          paypal: false,
          text: "Replay. This capture is not a PayPal payment. No order left the browser.",
        };
      }
      return { ok: true, order };
    },
  };
}
