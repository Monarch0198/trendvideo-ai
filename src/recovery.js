import { createHmac } from "node:crypto";

// Only one order per cookie. Never accept another order's cookie or fall back
// to it when the client explicitly supplied a (possibly invalid) credential.
const validId = id => typeof id === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(id);
const cookieName = id => "__Host-tv-" + id;

export function rememberOrder(response, id, token, seconds = 30 * 86400) {
  if (validId(id) && /^[a-zA-Z0-9_-]{1,128}$/.test(token) && seconds > 0) {
    response.headers.append("Set-Cookie",
      `${cookieName(id)}=${token}; Path=/; Max-Age=${Math.min(seconds, 30 * 86400)}; Secure; HttpOnly; SameSite=Lax`);
  }
  return response;
}

export function credential(request, id, supplied) {
  const header = request.headers.get("Authorization");
  if (header !== null) return /^Bearer (\S+)$/i.exec(header)?.[1];
  if (supplied != null) return supplied;

  // Cookie-based writes require a same-origin JSON request. Sibling domains
  // are not trusted, even if they are on the site's general CORS allowlist.
  const origin = request.headers.get("Origin");
  if (!validId(id) || (origin && origin !== new URL(request.url).origin)) return;
  if (request.method !== "GET" && (!origin ||
      !/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") || ""))) return;
  const prefix = cookieName(id) + "=";
  return request.headers.get("Cookie")?.split(/;\s*/)
    .find(pair => pair.startsWith(prefix))?.slice(prefix.length);
}

// Use only with a validated, high-entropy order credential and a live SQL
// expiry check. The derived key cannot be used as an order credential.
export function photoKey(token, id) {
  return createHmac("sha256", token).update("tv-photo-v1:" + id).digest("base64");
}

export function httpsUrl(value) {
  if (typeof value !== "string" || value.length > 8192) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  } catch {
    return false;
  }
}
