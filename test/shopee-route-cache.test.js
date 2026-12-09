import assert from "node:assert/strict";
import test from "node:test";
import { pruneShopeeRoutes, readShopeeRoute, shopeeRouteKey } from "../extension/lib/shopee-route-cache.js";

test("Shopee routes survive serialization, stay isolated by shop, and expire after 30 days", () => {
  const now = Date.UTC(2026, 11, 1);
  const day = 86_400_000;
  const routing = { version: 1, fields: { to_id: "123" }, observed_at: new Date(now).toISOString() };
  const key = shopeeRouteKey("shop-a", "chat");
  const routes = JSON.parse(JSON.stringify({ [key]: { routing, confirmed_at: now } }));
  assert.deepEqual(readShopeeRoute(routes, "shop-a", "chat", now + 30 * day - 1), routing);
  assert.equal(readShopeeRoute(routes, "shop-b", "chat", now), undefined);
  assert.equal(readShopeeRoute(routes, "shop-a", "chat", now + 30 * day), undefined);
  assert.deepEqual(pruneShopeeRoutes(routes, now + 30 * day), {});
});
