import { createHash } from "node:crypto";
import { paypalRequestId, totalsMatch } from "./paypal-id";
import {
  restCaptureOrder,
  restCreateOrder,
  restCreateProduct,
  restReadRefund,
  restRefundCapture,
  restTrackOrder,
  restVaultSetup,
  type RestCapture,
  type RestOrder,
  type RestRefund,
} from "./paypal-rest";
import { runLocalToolkit } from "./paypal-toolkit.server";

const SANDBOX = "https://api-m.sandbox.paypal.com";

export type SandboxCreds = { clientId: string; secret: string };

type Fail = { ok: false; summary: string };
type Ok<T> = { ok: true; body: T };
type MoneyTool = "create_order" | "pay_order" | "create_refund" | "create_product" | "create_shipment_tracking" | "vault";

const globalRef = globalThis as typeof globalThis & {
  __awningCreds?: SandboxCreds;
  __awningToken?: { key: string; token: string; exp: number };
};

export function sandboxMode(): "live" | "replay" {
  return globalRef.__awningCreds ? "live" : "replay";
}

export function setSandboxCreds(creds: SandboxCreds | null) {
  globalRef.__awningCreds = creds ?? undefined;
  if (!creds) globalRef.__awningToken = undefined;
}

export function getSandboxCreds(): SandboxCreds | null {
  return globalRef.__awningCreds ?? null;
}

export function money(cents: number): string {
  return (cents / 100).toFixed(2);
}

async function paypal<T>(
  path: string,
  creds: SandboxCreds,
  init?: { method?: string; body?: unknown; requestId?: string },
): Promise<Ok<T> | Fail> {
  let token: string;
  try {
    token = await accessToken(creds);
  } catch (error) {
    return { ok: false, summary: error instanceof Error ? error.message : "PayPal token failed." };
  }
  let response: Response;
  try {
    response = await fetch(`${SANDBOX}${path}`, {
      method: init?.method ?? "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        ...(init?.requestId ? { "PayPal-Request-Id": init.requestId } : {}),
      },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    return { ok: false, summary: "Could not reach PayPal sandbox." };
  }
  const text = await response.text();
  let body: unknown = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = { message: text.slice(0, 240) };
    }
  }
  if (!response.ok) return { ok: false, summary: explain(response.status, body) };
  return { ok: true, body: body as T };
}

function explain(status: number, body: unknown): string {
  if (!body || typeof body !== "object") return `PayPal returned HTTP ${status}.`;
  const record = body as {
    name?: string;
    message?: string;
    details?: { issue?: string; description?: string }[];
  };
  const issue = record.details?.[0];
  return [status, record.name, issue?.issue, issue?.description || record.message]
    .filter(Boolean)
    .join(" — ");
}

export async function accessToken(creds: SandboxCreds): Promise<string> {
  const key = createHash("sha256").update(`${creds.clientId}:${creds.secret}`).digest("hex");
  const cached = globalRef.__awningToken;
  if (cached && cached.key === key && cached.exp > Date.now()) return cached.token;
  const response = await fetch(`${SANDBOX}/v1/oauth2/token`, {
    method: "POST",
    headers: {
      Authorization: `Basic ${btoa(`${creds.clientId}:${creds.secret}`)}`,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: "grant_type=client_credentials",
    signal: AbortSignal.timeout(20000),
  });
  const body = (await response.json().catch(() => null)) as { access_token?: string; error_description?: string } | null;
  if (!response.ok || !body?.access_token) {
    throw new Error(body?.error_description || "PayPal refused those sandbox keys.");
  }
  globalRef.__awningToken = { key, token: body.access_token, exp: Date.now() + 8 * 60 * 1000 };
  return body.access_token;
}

async function callMoney<T>(input: {
  creds: SandboxCreds;
  runId: string;
  toolName: MoneyTool;
  args: unknown;
  /**
   * Explicit PayPal-Request-Id, derived by the caller from
   * shop + client idempotency key + operation (money-core.ts). The same id
   * is presented to the toolkit first and to the REST fallback second, so
   * a fallback after a toolkit timeout cannot create a second money object.
   */
  requestId?: string;
  rest: (requestId: string) => Promise<Ok<T> | Fail>;
}): Promise<Ok<T> | Fail> {
  const requestId = input.requestId ?? paypalRequestId(input.runId, input.toolName, input.args);
  if (input.toolName !== "vault") {
    let token: string;
    try {
      token = await accessToken(input.creds);
    } catch (error) {
      return { ok: false, summary: error instanceof Error ? error.message : "PayPal token failed." };
    }
    const viaToolkit = await runLocalToolkit({
      token,
      toolName: input.toolName,
      args: input.args,
      requestId,
    });
    if (viaToolkit.ok) return { ok: true, body: viaToolkit.body as T };
  }
  return input.rest(requestId);
}

export async function createCatalogProduct(
  creds: SandboxCreds,
  product: { name: string; detail: string; sku: string },
): Promise<Ok<{ id?: string }> | Fail> {
  const args = {
    name: product.name.slice(0, 127),
    type: "PHYSICAL",
    description: (product.detail || product.name).slice(0, 256),
    home_url: "https://example.com/shops/linden",
  };
  return callMoney({
    creds,
    runId: product.sku,
    toolName: "create_product",
    args,
    rest: (requestId) => restCreateProduct(creds, requestId, product),
  });
}

export type PayPalCapture = RestCapture;
export type PayPalRefund = RestRefund;

type OrderBody = {
  id?: string;
  status?: string;
  links?: { href?: string; rel?: string }[];
  purchase_units?: {
    custom_id?: string;
    amount?: { value?: string; currency_code?: string };
    payments?: { captures?: PayPalCapture[] };
    shipping?: { trackers?: { id?: string }[] };
  }[];
};

export function approvalUrl(order: OrderBody): string | null {
  const links = order.links ?? [];
  return (
    links.find((link) => link.rel === "payer-action")?.href ??
    links.find((link) => link.rel === "approve")?.href ??
    null
  );
}

export function captureIdOf(order: OrderBody): string | null {
  return captureOf(order)?.id ?? null;
}

/** First capture on the order, with status + amount for verification. */
export function captureOf(order: OrderBody): PayPalCapture | null {
  return order.purchase_units?.[0]?.payments?.captures?.[0] ?? null;
}

export async function createCheckout(input: {
  creds: SandboxCreds;
  orderId: string;
  lines: { name: string; sku: string; qty: number; unitCents: number }[];
  totalCents: number;
  requestId?: string;
}): Promise<Ok<OrderBody> | Fail> {
  if (!totalsMatch(input.lines, input.totalCents)) {
    return { ok: false, summary: "Order total does not match quantity × price." };
  }
  const args = {
    currencyCode: "EUR",
    items: input.lines.map((line) => ({
      name: line.name,
      quantity: line.qty,
      description: line.sku,
      itemCost: line.unitCents / 100,
      taxPercent: 0,
      itemTotal: (line.unitCents * line.qty) / 100,
    })),
    discount: 0,
    shippingCost: 0,
  };
  const created = await callMoney<RestOrder>({
    creds: input.creds,
    runId: input.orderId,
    toolName: "create_order",
    args,
    requestId: input.requestId,
    rest: (requestId) =>
      restCreateOrder(input.creds, requestId, {
        orderId: input.orderId,
        lines: input.lines,
        totalCents: input.totalCents,
      }),
  });
  if (!created.ok) return created;
  return { ok: true, body: asOrder(created.body) };
}

export async function readCheckout(creds: SandboxCreds, paypalOrderId: string) {
  return paypal<OrderBody>(`/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`, creds);
}

export async function captureCheckout(
  creds: SandboxCreds,
  paypalOrderId: string,
  requestId?: string,
): Promise<Ok<OrderBody> | Fail> {
  const args = { id: paypalOrderId };
  const captured = await callMoney<RestOrder>({
    creds,
    runId: paypalOrderId,
    toolName: "pay_order",
    args,
    requestId,
    rest: (requestId) => restCaptureOrder(creds, requestId, paypalOrderId),
  });
  if (!captured.ok) return captured;
  return { ok: true, body: asOrder(captured.body) };
}

export async function trackCheckout(input: {
  creds: SandboxCreds;
  paypalOrderId: string;
  captureId: string;
  trackingNumber: string;
  lines: { name: string; sku: string; qty: number }[];
  requestId?: string;
}): Promise<Ok<OrderBody> | Fail> {
  const args = {
    order_id: input.paypalOrderId,
    transaction_id: input.captureId,
    tracking_number: input.trackingNumber,
    status: "SHIPPED",
    carrier: "OTHER",
  };
  const tracked = await callMoney<RestOrder>({
    creds: input.creds,
    runId: input.captureId,
    toolName: "create_shipment_tracking",
    args,
    requestId: input.requestId,
    rest: (requestId) => restTrackOrder(input.creds, requestId, input),
  });
  if (!tracked.ok) return tracked;
  return { ok: true, body: asOrder(tracked.body) };
}

export async function refundCapture(
  creds: SandboxCreds,
  captureId: string,
  cents: number,
  currency: string,
  requestId?: string,
): Promise<Ok<PayPalRefund> | Fail> {
  const args = {
    capture_id: captureId,
    amount: { currency_code: currency, value: money(cents) },
    note_to_payer: "Awning refund",
  };
  const created = await callMoney<unknown>({
    creds,
    runId: captureId,
    toolName: "create_refund",
    args,
    requestId,
    rest: (id) => restRefundCapture(creds, id, { captureId, cents, currency }),
  });
  if (!created.ok) return created;
  const refund = asRefund(created.body);
  if (!refund.id) return { ok: false, summary: "PayPal did not return a refund id." };
  // Re-read so verification sees PayPal's stored status + amount, not just
  // whatever the create call (or the toolkit) echoed back.
  const read = await restReadRefund(creds, refund.id);
  return read.ok ? read : { ok: true, body: refund };
}

/** Normalise a refund from REST (snake) or toolkit/SDK (camel) shapes. */
function asRefund(body: unknown): PayPalRefund {
  if (!body || typeof body !== "object") return {};
  const row = body as {
    id?: string;
    status?: string;
    amount?: { value?: string; currency_code?: string; currencyCode?: string };
  };
  return {
    id: row.id,
    status: row.status,
    amount: row.amount
      ? { value: row.amount.value, currency_code: row.amount.currency_code ?? row.amount.currencyCode }
      : undefined,
  };
}

export async function openVault(creds: SandboxCreds, runId: string) {
  const args = { usage: "MERCHANT", description: "Linden regular" };
  return callMoney({
    creds,
    runId,
    toolName: "vault",
    args,
    rest: (requestId) => restVaultSetup(creds, requestId),
  });
}

export async function chargeVault(input: {
  creds: SandboxCreds;
  runId: string;
  orderId: string;
  vaultId: string;
  lines: { name: string; sku: string; qty: number; unitCents: number }[];
  totalCents: number;
}) {
  if (!totalsMatch(input.lines, input.totalCents)) {
    return { ok: false as const, summary: "Order total does not match quantity × price." };
  }
  const args = { vaultId: input.vaultId, totalCents: input.totalCents, currency: "EUR" };
  const created = await callMoney<RestOrder>({
    creds: input.creds,
    runId: input.runId,
    toolName: "vault",
    args,
    rest: (requestId) =>
      restCreateOrder(input.creds, requestId, {
        orderId: input.orderId,
        lines: input.lines,
        totalCents: input.totalCents,
        vaultId: input.vaultId,
      }),
  });
  if (!created.ok) return created;
  return { ok: true as const, body: asOrder(created.body) };
}

type RawMoney = { value?: string; currency_code?: string; currencyCode?: string };
type RawCapture = { id?: string; status?: string; amount?: RawMoney };
type RawUnit = {
  custom_id?: string;
  customId?: string;
  amount?: RawMoney;
  payments?: { captures?: RawCapture[] };
  shipping?: { trackers?: { id?: string }[] };
};

function asMoney(raw: RawMoney | undefined): { value?: string; currency_code?: string } | undefined {
  if (!raw) return undefined;
  return { value: raw.value, currency_code: raw.currency_code ?? raw.currencyCode };
}

/**
 * Normalise an order from REST (snake_case), the SDK, or the agent toolkit
 * (camelCase) into one shape. Capture status + amount are preserved in
 * every path: dropping them would make capture verification impossible.
 */
function asOrder(body: unknown): OrderBody {
  if (!body || typeof body !== "object") return {};
  const row = body as {
    id?: string;
    status?: string;
    links?: { href?: string; rel?: string }[];
    purchase_units?: RawUnit[];
    purchaseUnits?: RawUnit[];
  };
  const units = row.purchase_units ?? row.purchaseUnits;
  return {
    id: row.id,
    status: row.status,
    links: row.links,
    purchase_units: units?.map((unit) => ({
      custom_id: unit.custom_id ?? unit.customId,
      amount: asMoney(unit.amount),
      payments: {
        captures: unit.payments?.captures?.map((capture) => ({
          id: capture.id,
          status: capture.status,
          amount: asMoney(capture.amount),
        })),
      },
      shipping: unit.shipping,
    })),
  };
}
