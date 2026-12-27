/**
 * Structured JSON logging for order paths. One line per event:
 * {ts, level, event, shop, orderId?, ...fields}. PII/secret-shaped keys
 * are redacted by name; string values are truncated. Never log buyer
 * notes, tokens, secrets, signatures or PayPal credentials — the
 * redaction list is a backstop, not a licence to pass them in.
 */
const REDACT_KEY =
  /token|secret|password|authorization|cookie|signature|notes?|email|phone|address|client_?id|api_?key/i;

export type LogFields = Record<string, unknown>;

function sanitize(fields: LogFields): LogFields {
  const out: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (REDACT_KEY.test(key)) {
      out[key] = "[redacted]";
    } else if (typeof value === "string") {
      out[key] = value.length > 200 ? `${value.slice(0, 200)}…` : value;
    } else if (typeof value === "number" || typeof value === "boolean" || value === null) {
      out[key] = value;
    } else {
      out[key] = "[object]";
    }
  }
  return out;
}

export function log(
  level: "info" | "warn" | "error",
  event: string,
  fields: LogFields & { shop?: string; orderId?: string } = {},
): void {
  const line = JSON.stringify({
    ts: new Date().toISOString(),
    level,
    event,
    ...sanitize(fields),
  });
  if (level === "error") console.error(line);
  else if (level === "warn") console.warn(line);
  else console.info(line);
}
