/**
 * Structured discovery builders (PLAN §4: schema.org JSON-LD, llms.txt,
 * agent.json, per-shop sitemap — freshness is the ranking signal).
 *
 * Pure builders from shop + menu input: no I/O, no invented facts. Prices
 * come from integer cents; allergens are copied verbatim (never inferred —
 * unknown allergens are omitted, not guessed). Owner-supplied text is
 * newline-stripped in llms.txt so a shop name cannot inject fake sections
 * into an agent-facing document.
 */
import type { Shop } from "./tenancy.ts";

export type DiscoveryMenuItem = {
  sku: string;
  name: string;
  detail?: string;
  priceCents: number;
  currency?: string;
  available: boolean;
  /** Owner-declared allergens only; omit when unknown. */
  allergens?: readonly string[];
};

export type DiscoveryShop = Shop & {
  description?: string;
  address?: string;
  phone?: string;
  /** schema.org openingHours strings, e.g. "Mo-Fr 08:00-16:00". */
  openingHours?: readonly string[];
  /** ISO timestamp of last board update — the freshness signal. */
  boardUpdatedAt?: string;
};

function base(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

export function shopUrl(baseUrl: string, slug: string): string {
  return `${base(baseUrl)}/shops/${encodeURIComponent(slug)}`;
}

/** Per-shop MCP endpoint (route: src/routes/shops/$slug/mcp.ts). */
export function shopMcpUrl(baseUrl: string, slug: string): string {
  return `${shopUrl(baseUrl, slug)}/mcp`;
}

/** Integer cents -> decimal string ("450" cents -> "4.50"). No float money. */
export function centsToDecimal(cents: number): string {
  if (!Number.isInteger(cents) || cents < 0) throw new Error(`centsToDecimal: invalid cents ${cents}`);
  const whole = Math.floor(cents / 100);
  const frac = String(cents % 100).padStart(2, "0");
  return `${whole}.${frac}`;
}

function oneLine(text: string): string {
  return text.replace(/[\r\n]+/g, " ").trim();
}

/** schema.org LocalBusiness (CafeOrCoffeeShop) + Menu JSON-LD object.
 *  Serialise with JSON.stringify inside <script type="application/ld+json">;
 *  callers must still escape `</script>` if embedding owner text in HTML. */
export function buildLocalBusinessJsonLd(
  shop: DiscoveryShop,
  menu: readonly DiscoveryMenuItem[],
  baseUrl: string,
): Record<string, unknown> {
  const url = shopUrl(baseUrl, shop.slug);
  const jsonLd: Record<string, unknown> = {
    "@context": "https://schema.org",
    "@type": "CafeOrCoffeeShop",
    "@id": url,
    name: shop.name,
    url,
    currenciesAccepted: shop.currency,
    hasMenu: {
      "@type": "Menu",
      "@id": `${url}#menu`,
      name: `${shop.name} board`,
      hasMenuSection: {
        "@type": "MenuSection",
        name: "Board",
        hasMenuItem: menu.map((item) => ({
          "@type": "MenuItem",
          name: item.name,
          ...(item.detail ? { description: item.detail } : {}),
          offers: {
            "@type": "Offer",
            price: centsToDecimal(item.priceCents),
            priceCurrency: item.currency ?? shop.currency,
            availability: item.available ? "https://schema.org/InStock" : "https://schema.org/OutOfStock",
          },
        })),
      },
    },
    potentialAction: {
      "@type": "OrderAction",
      target: shopMcpUrl(baseUrl, shop.slug),
      description: `Order from ${shop.name} via its MCP endpoint (browse/quote/order scopes).`,
    },
  };
  if (shop.description) jsonLd.description = shop.description;
  if (shop.address) jsonLd.address = { "@type": "PostalAddress", streetAddress: shop.address };
  if (shop.phone) jsonLd.telephone = shop.phone;
  if (shop.openingHours && shop.openingHours.length > 0) jsonLd.openingHours = [...shop.openingHours];
  if (shop.boardUpdatedAt) jsonLd.dateModified = shop.boardUpdatedAt;
  return jsonLd;
}

/** llms.txt (https://llmstxt.org) for one shop. */
export function buildLlmsTxt(shop: DiscoveryShop, menu: readonly DiscoveryMenuItem[], baseUrl: string): string {
  const lines: string[] = [
    `# ${oneLine(shop.name)}`,
    "",
    `> ${oneLine(shop.description ?? `Café board for ${shop.name}. Prices in ${shop.currency}, timezone ${shop.timezone}.`)}`,
    "",
    `- Shop: ${shopUrl(baseUrl, shop.slug)}`,
    `- MCP endpoint: ${shopMcpUrl(baseUrl, shop.slug)} (per-shop; anonymous browse/ask, API key scopes browse/quote/order)`,
    `- Agent manifest: ${shopUrl(baseUrl, shop.slug)}/agent.json`,
  ];
  if (shop.boardUpdatedAt) lines.push(`- Board updated: ${oneLine(shop.boardUpdatedAt)}`);
  lines.push("", "## Board", "");
  if (menu.length === 0) lines.push("- (board is empty)");
  for (const item of menu) {
    const price = `${item.currency ?? shop.currency} ${centsToDecimal(item.priceCents)}`;
    const state = item.available ? "" : " (sold out)";
    const allergens = item.allergens && item.allergens.length > 0 ? ` Allergens: ${item.allergens.map(oneLine).join(", ")}.` : "";
    lines.push(`- ${oneLine(item.name)} — ${price}${state}${item.detail ? ` — ${oneLine(item.detail)}` : ""}${allergens}`);
  }
  lines.push("", "Allergens are owner-declared; if an item lists none, ask the shop — do not assume it is allergen-free.", "");
  return lines.join("\n");
}

/** agent.json manifest: how a buyer agent reaches this shop. */
export function buildAgentJson(
  shop: DiscoveryShop,
  menu: readonly DiscoveryMenuItem[],
  baseUrl: string,
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    name: shop.name,
    slug: shop.slug,
    url: shopUrl(baseUrl, shop.slug),
    currency: shop.currency,
    timezone: shop.timezone,
    demo: shop.demo,
    ...(shop.boardUpdatedAt ? { boardUpdatedAt: shop.boardUpdatedAt } : {}),
    mcp: {
      url: shopMcpUrl(baseUrl, shop.slug),
      transport: "streamable-http",
      auth: {
        anonymous: ["browse", "ask", "place-order"],
        apiKey: { header: "Authorization: Bearer <key>", scopes: ["browse", "quote", "order"] },
      },
    },
    discovery: {
      jsonLd: `${shopUrl(baseUrl, shop.slug)}#menu`,
      llmsTxt: `${shopUrl(baseUrl, shop.slug)}/llms.txt`,
    },
    menu: menu.map((item) => ({
      sku: item.sku,
      name: item.name,
      priceCents: item.priceCents,
      currency: item.currency ?? shop.currency,
      available: item.available,
      ...(item.allergens && item.allergens.length > 0 ? { allergens: [...item.allergens] } : {}),
    })),
  };
}

export type SitemapEntry = { loc: string; lastmod?: string; changefreq?: string };

/** Sitemap entries for a set of shops (shop page + llms.txt per shop). */
export function sitemapEntries(shops: readonly DiscoveryShop[], baseUrl: string): SitemapEntry[] {
  const entries: SitemapEntry[] = [{ loc: `${base(baseUrl)}/`, changefreq: "daily" }];
  for (const shop of shops) {
    const lastmod = shop.boardUpdatedAt?.slice(0, 10);
    entries.push({
      loc: shopUrl(baseUrl, shop.slug),
      ...(lastmod ? { lastmod } : {}),
      changefreq: "daily",
    });
    entries.push({
      loc: `${shopUrl(baseUrl, shop.slug)}/llms.txt`,
      ...(lastmod ? { lastmod } : {}),
      changefreq: "daily",
    });
  }
  return entries;
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

export function buildSitemapXml(entries: readonly SitemapEntry[]): string {
  const urls = entries
    .map((e) =>
      [
        "  <url>",
        `    <loc>${escapeXml(e.loc)}</loc>`,
        ...(e.lastmod ? [`    <lastmod>${escapeXml(e.lastmod)}</lastmod>`] : []),
        ...(e.changefreq ? [`    <changefreq>${escapeXml(e.changefreq)}</changefreq>`] : []),
        "  </url>",
      ].join("\n"),
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
}
