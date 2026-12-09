const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const shopeeRouteKey = (accountKey, conversationId) => JSON.stringify([accountKey, conversationId]);

export function isShopeeRouteFresh(confirmedAt, now) {
  return Number.isFinite(confirmedAt) && confirmedAt <= now && now - confirmedAt < RETENTION_MS;
}

export function pruneShopeeRoutes(routes, now) {
  return Object.fromEntries(Object.entries(routes).filter(([, entry]) => isShopeeRouteFresh(entry?.confirmed_at, now)));
}

export function readShopeeRoute(routes, accountKey, conversationId, now = Date.now()) {
  const entry = routes?.[shopeeRouteKey(accountKey, conversationId)];
  return isShopeeRouteFresh(entry?.confirmed_at, now) ? entry.routing : undefined;
}
