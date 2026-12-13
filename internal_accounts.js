import { internalJson } from "./internal_token.js";

function authBase() {
  const host = process.env.AUTH_HOST || "127.0.0.1";
  const port = process.env.AUTH_PORT || 4000;
  return `http://${host}:${port}`;
}

export async function accountIsSuspended(id) {
  if (!/^[a-f0-9]{24}$/.test(id || "")) return false;
  const { response, payload } = await internalJson(`${authBase()}/internal/accounts/${id}`);
  if (response.status === 404) return false;
  if (!response.ok) throw new Error("Could not check this account.");
  return payload?.suspended === true;
}

export async function setAccountSuspension(id, suspended, reason) {
  const { response, payload } = await internalJson(`${authBase()}/internal/accounts/${id}/suspension`, {
    method: "POST",
    body: { suspended: Boolean(suspended), reason: reason || "" }
  });
  if (response.status === 404) {
    const error = new Error("That account was not found.");
    error.status = 404;
    throw error;
  }
  if (!response.ok) {
    const error = new Error(payload?.error || "That account could not be updated.");
    error.status = response.status === 403 ? 403 : 502;
    throw error;
  }
  return payload;
}

export async function listSuspendedAccounts() {
  const { response, payload } = await internalJson(`${authBase()}/internal/accounts?suspended=1`);
  if (!response.ok) return [];
  return Array.isArray(payload?.accounts) ? payload.accounts : [];
}
