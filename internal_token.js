import { createHash, timingSafeEqual } from "node:crypto";

export function internalAuthorized(headerValue) {
  const expected = process.env.INTERNAL_API_TOKEN || "";
  const got = typeof headerValue === "string" ? headerValue : "";
  if (!expected || !got) return false;
  const left = createHash("sha256").update(expected).digest();
  const right = createHash("sha256").update(got).digest();
  return timingSafeEqual(left, right);
}

export async function internalJson(url, { method = "GET", body, timeout = 2000 } = {}) {
  const response = await fetch(url, {
    method,
    headers: {
      "x-internal-token": process.env.INTERNAL_API_TOKEN || "",
      ...(body === undefined ? {} : { "content-type": "application/json" })
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeout)
  });
  let payload = null;
  try { payload = await response.json(); } catch { payload = null; }
  return { response, payload };
}
