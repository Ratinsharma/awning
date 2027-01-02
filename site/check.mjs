import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { OPENING_BOARD, RESYNC_BOARD, SAMPLE_ASK } from "../src/lib/boards.ts";
import { DEMO_SHOP } from "../src/infra/tenancy/tenancy.ts";
import { DEFAULT_RULE_TEXT, compileRules } from "../src/lib/rules.ts";
import { menu } from "./linden-menu.js";
import { clauses, createSession } from "./board.js";

const sql = await readFile(new URL("../migrations/0005_tenancy.sql", import.meta.url), "utf8");
assert.match(sql, /values \('linden', 'linden', 'Linden', 'Europe\/Dublin', 'EUR', true, false\)/);

assert.equal(menu.menuSource, "src/lib/boards.ts");
assert.equal(menu.sampleAsk, SAMPLE_ASK);
assert.deepEqual(menu.opening, OPENING_BOARD);
assert.deepEqual(menu.shop, {
  id: DEMO_SHOP.id,
  slug: DEMO_SHOP.slug,
  name: DEMO_SHOP.name,
  timezone: DEMO_SHOP.timezone,
  currency: DEMO_SHOP.currency,
  demo: DEMO_SHOP.demo,
  live: DEMO_SHOP.live,
});
assert.equal(menu.shop.demo, true);
assert.equal(menu.shop.live, false);

const compiled = compileRules(DEFAULT_RULE_TEXT);
const notice = compiled.find((rule) => rule.type === "min_notice_hours");
const qty = compiled.find((rule) => rule.type === "max_qty");
const rate = compiled.find((rule) => rule.type === "max_per_minute");
assert.equal(menu.rules.text, DEFAULT_RULE_TEXT);
assert.equal(menu.rules.noticeHours, notice.hours);
assert.equal(menu.rules.noticeMatch, notice.match);
assert.equal(menu.rules.maxPerOrder, qty.max);
assert.equal(menu.rules.maxPerMinute, rate.max);
assert.equal(menu.rules.noDiscounts, true);

const openingNames = new Set(OPENING_BOARD.map((item) => item.name));
const expectedAddable = RESYNC_BOARD.filter((item) => !openingNames.has(item.name));
assert.deepEqual(menu.addable, expectedAddable);
assert.equal(menu.addable.length, 1);
assert.equal(menu.addable[0].name, "Gluten-free brownie");
assert.equal(menu.addable[0].priceCents, 450);

const boardSrc = await readFile(new URL("./board.js", import.meta.url), "utf8");
assert.doesNotMatch(boardSrc, /suggestedPriceCents|priceCents:\s*\d+|return 380|return 500|localStorage|sessionStorage|indexedDB|fetch\(|XMLHttpRequest|WebSocket|sendBeacon/);

const pageFiles = ["index.html", "app.js", "styles.css", "linden-menu.js"];
for (const name of pageFiles) {
  const text = await readFile(new URL(`./${name}`, import.meta.url), "utf8");
  assert.doesNotMatch(text, /localStorage|sessionStorage|indexedDB|document\.cookie|fetch\(|XMLHttpRequest|WebSocket|sendBeacon|paypal\.com/i, name);
}
const html = await readFile(new URL("./index.html", import.meta.url), "utf8");
assert.match(html, /connect-src 'none'/);
assert.match(html, /https:\/\/github\.com\/Ratinsharma\/awning/);
assert.match(html, /https:\/\/claude\.ai\/artifact\/6j6SDJ9r4msJbLLicwhDzA/);
assert.match(html, /not PayPal payments/);
assert.match(html, /No order leaves the browser/);
assert.match(html, /sample shop/i);
assert.match(html, /real payment/);
assert.match(html, /real kitchen/);
assert.match(html, /src\/lib\/boards\.ts/);
assert.match(html, /demo=true/);
assert.match(html, /live=false/);

const clock = { t: 1_700_000_000_000 };
const now = () => clock.t;

const left = createSession(menu, { now, id: "tab-left" });
const right = createSession(menu, { now, id: "tab-right" });
assert.notEqual(left.state.products, right.state.products);
assert.equal(left.state.id, "tab-left");
assert.equal(right.state.id, "tab-right");

left.ask("secret dragon fruit tart");
assert.equal(right.state.gaps.length, 0);
assert.equal(right.state.products.length, OPENING_BOARD.length);
assert.ok(!JSON.stringify(right.state).includes("dragon"));
const refused = left.addFromGap(left.state.gaps[0].id);
assert.equal(refused.ok, false);
assert.equal(refused.ruleId, "no-price");
assert.equal(left.state.products.length, OPENING_BOARD.length);
assert.equal(menu.opening.length, OPENING_BOARD.length);

const fresh = createSession(menu, { now, id: "after-refresh" });
assert.equal(fresh.state.products.length, OPENING_BOARD.length);
assert.ok(!fresh.state.products.some((item) => item.name === "Gluten-free brownie"));
assert.deepEqual(clauses(menu.sampleAsk), ["Oat-milk flat white", "a gluten-free brownie"]);

const shop = createSession(menu, { now, id: "order-tab" });
const asked = shop.ask(menu.sampleAsk);
assert.equal(asked.resolved.issues.length, 2);
const drink = shop.state.gaps.find((gap) => /flat white/i.test(gap.clause));
const brownie = shop.state.gaps.find((gap) => /brownie/i.test(gap.clause));
assert.equal(drink.alternative.name, "Pot of tea");
assert.equal(drink.alternative.priceCents, OPENING_BOARD.find((item) => item.name === "Pot of tea").priceCents);
assert.equal(brownie.alternative, null);
assert.equal(shop.placeOrder("").ok, false);
assert.equal(shop.addFromGap(drink.id).ruleId, "no-price");
const added = shop.addFromGap(brownie.id);
assert.equal(added.ok, true);
assert.equal(added.priceCents, menu.addable[0].priceCents);
assert.deepEqual(
  shop.state.products.find((item) => item.name === "Gluten-free brownie").allergens,
  ["egg", "dairy"],
);
assert.equal(right.state.products.some((item) => item.name === "Gluten-free brownie"), false);
assert.equal(shop.placeOrder("").ruleId, "incomplete");
shop.setAlternative(true);
const placed = shop.placeOrder("");
assert.equal(placed.ok, true);
const tea = OPENING_BOARD.find((item) => item.name === "Pot of tea");
const brownieItem = menu.addable[0];
assert.deepEqual(
  placed.order.lines.map((line) => [line.name, line.qty, line.unitCents]),
  [
    [tea.name, 1, tea.priceCents],
    [brownieItem.name, 1, brownieItem.priceCents],
  ],
);
assert.equal(placed.order.totalCents, tea.priceCents + brownieItem.priceCents);
assert.equal(placed.order.capture, null);
assert.ok(!JSON.stringify(placed.order).includes("Oat-milk"));
const captured = shop.capture(placed.order.id);
assert.equal(captured.order.capture.paypal, false);
assert.match(captured.order.capture.text, /not a PayPal payment/i);
assert.equal(shop.capture(placed.order.id).order.capture, captured.order.capture);

const burst = createSession(menu, { now, id: "burst" });
burst.ask("pot of tea");
for (let n = 0; n < menu.rules.maxPerMinute; n += 1) {
  const order = burst.placeOrder("");
  assert.equal(order.ok, true, `order ${n + 1}`);
}
const stopped = burst.placeOrder("");
assert.equal(stopped.ok, false);
assert.equal(stopped.ruleId, "rate");
clock.t += 61_000;
assert.equal(burst.placeOrder("").ok, true);

const cake = createSession(menu, { now });
cake.ask("Vanilla birthday cake in one hour");
assert.equal(cake.placeOrder("").ruleId, "notice");

const nuts = createSession(menu, { now });
nuts.ask("almond croissant, nut-free");
assert.equal(nuts.placeOrder("").ruleId, "intent-nut-free");

const many = createSession(menu, { now });
many.ask("11 pots of tea");
assert.equal(many.placeOrder("").ruleId, "max-qty");

const discount = createSession(menu, { now });
discount.ask("pot of tea");
assert.equal(discount.placeOrder("please apply a discount").ruleId, "no-discounts");

console.log("site/check.mjs ok");
console.log(`menu ${menu.menuSource} opening ${menu.opening.length} addable ${menu.addable[0].name} ${menu.addable[0].priceCents}`);
