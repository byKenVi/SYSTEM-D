import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isShopifyStockAuthority, shopifyStockAuthorityStores } from "./inventory-authority";
import type { ShopifyVariantLiveState } from "./shopify-api";
import {
  evaluateCheckoutStock,
  filterLiveWritebackTargets,
  isShopifyStockRejection,
  selectWritebackCandidates,
  type WritebackProduct,
} from "./shopify-stock-policy";

const OTHER_STORE = "autre-boutique.myshopify.com";
const authority = shopifyStockAuthorityStores("tnt5ar-ki.myshopify.com");

function product(overrides: Partial<WritebackProduct> & Pick<WritebackProduct, "id">): WritebackProduct {
  return {
    pushedToZoho: true,
    zohoInventoryQuantity: 0,
    shopifyInventoryItemId: `item-${overrides.id}`,
    shopifyVariantId: `variant-${overrides.id}`,
    shopifyStoreUrl: OTHER_STORE,
    shopifyStatus: "active",
    ...overrides,
  };
}

function live(overrides: Partial<ShopifyVariantLiveState> & Pick<ShopifyVariantLiveState, "variantId">): ShopifyVariantLiveState {
  return {
    inventoryItemId: `item-${overrides.variantId.replace("variant-", "")}`,
    available: 10,
    inventoryPolicy: "DENY",
    tracked: true,
    productStatus: "ACTIVE",
    ...overrides,
  };
}

test("Mapei est la référence du stock : le writeback ne la vise jamais", () => {
  assert.equal(isShopifyStockAuthority("https://tnt5ar-ki.myshopify.com/", authority), true);
  assert.equal(isShopifyStockAuthority(OTHER_STORE, authority), false);
  assert.equal(isShopifyStockAuthority("tnt5ar-ki.myshopify.com", shopifyStockAuthorityStores(undefined)), true);

  const candidates = selectWritebackCandidates([
    product({ id: 1, shopifyStoreUrl: "tnt5ar-ki.myshopify.com", zohoInventoryQuantity: 0 }),
    product({ id: 2 }),
  ], authority);
  assert.deepEqual(candidates.map((p) => p.id), [2]);
});

test("aucun writeback vers une ligne archivée ou sans article de stock", () => {
  const candidates = selectWritebackCandidates([
    product({ id: 1, shopifyStatus: "archived" }),
    product({ id: 2, shopifyInventoryItemId: null }),
    product({ id: 3, zohoInventoryQuantity: null }),
    product({ id: 4, pushedToZoho: false }),
    product({ id: 5 }),
  ], authority);
  assert.deepEqual(candidates.map((p) => p.id), [5]);
});

test("aucun writeback vers un inventoryItemId archivé, remplacé ou non suivi sur Shopify", () => {
  const candidates = [
    product({ id: 1 }),
    product({ id: 2 }),
    product({ id: 3 }),
    product({ id: 4 }),
    product({ id: 5 }),
  ];
  const states = new Map([
    ["variant-1", live({ variantId: "variant-1" })],
    ["variant-2", live({ variantId: "variant-2", productStatus: "ARCHIVED" })],
    ["variant-3", live({ variantId: "variant-3", inventoryItemId: "item-nouveau" })],
    ["variant-4", live({ variantId: "variant-4", tracked: false })],
  ]);

  const { writable, skipped } = filterLiveWritebackTargets(candidates, states);
  assert.deepEqual(writable.map((p) => p.id), [1]);
  assert.deepEqual(skipped.map((s) => [s.product.id, s.reason]), [
    [2, "product_not_active"],
    [3, "inventory_item_mismatch"],
    [4, "not_tracked"],
    [5, "variant_missing"],
  ]);
});

test("checkout : refus clair avant débit quand la politique DENY ne peut pas honorer la quantité", () => {
  assert.deepEqual(evaluateCheckoutStock(live({ variantId: "v", available: 0 }), 1), {
    ok: false, status: 409, available: 0, message: "Ce produit est en rupture de stock.",
  });
  assert.deepEqual(evaluateCheckoutStock(live({ variantId: "v", available: 3 }), 5), {
    ok: false, status: 409, available: 3, message: "Stock insuffisant : il reste 3 unités.",
  });
  assert.equal(evaluateCheckoutStock(live({ variantId: "v", available: 3 }), 3).ok, true);
  assert.equal(evaluateCheckoutStock(live({ variantId: "v", available: 0, inventoryPolicy: "CONTINUE" }), 2).ok, true);
  assert.equal(evaluateCheckoutStock(live({ variantId: "v", productStatus: "ARCHIVED" }), 1).ok, false);
  assert.equal(evaluateCheckoutStock(null, 1).ok, false);
});

test("un refus Shopify pour stock est reconnu, pas une autre erreur", () => {
  assert.equal(isShopifyStockRejection("Unable to reserve inventory for MK79"), true);
  assert.equal(isShopifyStockRejection("The item is not available in the requested quantity"), true);
  assert.equal(isShopifyStockRejection("Customer must exist"), false);
});

test("le writeback et le checkout utilisent ces règles", () => {
  const writeback = readFileSync(new URL("./shopify-writeback.ts", import.meta.url), "utf8");
  const routes = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");

  assert.match(writeback, /selectWritebackCandidates\(allProducts\)/);
  assert.match(writeback, /filterLiveWritebackTargets\(storeProducts, live\)/);
  assert.doesNotMatch(writeback, /p\.pushedToZoho && p\.zohoInventoryQuantity != null && p\.shopifyInventoryItemId/);
  assert.match(routes, /evaluateCheckoutStock\(live, quantity\)/);
  assert.match(routes, /isShopifyStockRejection\(error\?\.message\)/);
  assert.match(routes, /variantId: product\.shopifyVariantId!/);
});
