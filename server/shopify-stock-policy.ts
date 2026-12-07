/**
 * Règles de stock Shopify (pures : aucun accès base ni réseau).
 */
import { isArchivedCatalogProduct } from "@shared/catalog-visibility";
import type { Product } from "@shared/schema";
import { isShopifyStockAuthority, shopifyStockAuthorityStores } from "./inventory-authority";
import type { ShopifyVariantLiveState } from "./shopify-api";

export type WritebackProduct = Pick<
  Product,
  | "id"
  | "pushedToZoho"
  | "zohoInventoryQuantity"
  | "shopifyInventoryItemId"
  | "shopifyVariantId"
  | "shopifyStoreUrl"
  | "shopifyStatus"
>;

/**
 * Produits dont le stock Zoho peut être écrit sur Shopify, avant vérification
 * en direct. Exclus : boutiques dont Shopify est la référence du stock (Mapei),
 * produits archivés, produits sans variante ni article de stock.
 */
export function selectWritebackCandidates<T extends WritebackProduct>(
  products: readonly T[],
  authorityStores: Set<string> = shopifyStockAuthorityStores(),
): T[] {
  return products.filter((product) =>
    product.pushedToZoho
    && product.zohoInventoryQuantity != null
    && !!product.shopifyInventoryItemId
    && !!product.shopifyStoreUrl
    && !isArchivedCatalogProduct(product)
    && !isShopifyStockAuthority(product.shopifyStoreUrl, authorityStores));
}

export type WritebackSkipReason =
  | "variant_missing"
  | "product_not_active"
  | "inventory_item_mismatch"
  | "not_tracked";

/**
 * Ne garde que les articles de stock qui appartiennent, en direct sur Shopify,
 * à une variante suivie d'un produit ACTIVE. Jamais d'écriture sur l'article
 * de stock d'une variante archivée ou remplacée.
 */
export function filterLiveWritebackTargets<T extends WritebackProduct>(
  candidates: readonly T[],
  live: ReadonlyMap<string, ShopifyVariantLiveState>,
): { writable: T[]; skipped: Array<{ product: T; reason: WritebackSkipReason }> } {
  const writable: T[] = [];
  const skipped: Array<{ product: T; reason: WritebackSkipReason }> = [];
  for (const product of candidates) {
    const state = product.shopifyVariantId ? live.get(product.shopifyVariantId) : undefined;
    let reason: WritebackSkipReason | null = null;
    if (!state) reason = "variant_missing";
    else if (state.productStatus.toUpperCase() !== "ACTIVE") reason = "product_not_active";
    else if (state.inventoryItemId !== product.shopifyInventoryItemId) reason = "inventory_item_mismatch";
    else if (!state.tracked) reason = "not_tracked";
    if (reason) skipped.push({ product, reason });
    else writable.push(product);
  }
  return { writable, skipped };
}

export type CheckoutStockDecision =
  | { ok: true }
  | { ok: false; status: 409; message: string; available: number | null };

/** Refus clair avant tout débit quand Shopify ne peut pas honorer la quantité. */
export function evaluateCheckoutStock(
  live: Pick<ShopifyVariantLiveState, "available" | "inventoryPolicy" | "tracked" | "productStatus"> | null | undefined,
  quantity: number,
): CheckoutStockDecision {
  if (!live) {
    return { ok: false, status: 409, message: "Ce produit n’est plus vendu.", available: null };
  }
  if (live.productStatus.toUpperCase() !== "ACTIVE") {
    return { ok: false, status: 409, message: "Ce produit n’est plus vendu.", available: null };
  }
  if (live.tracked && live.inventoryPolicy.toUpperCase() === "DENY" && live.available < quantity) {
    const available = Math.max(0, live.available);
    return {
      ok: false,
      status: 409,
      available,
      message: available === 0
        ? "Ce produit est en rupture de stock."
        : `Stock insuffisant : il reste ${available} unité${available > 1 ? "s" : ""}.`,
    };
  }
  return { ok: true };
}

/** userErrors Shopify d'un orderCreate refusé faute de stock (politique DENY). */
export function isShopifyStockRejection(message: string | null | undefined): boolean {
  return /inventory|stock|not enough|insufficient|unavailable|not available|sold out/i.test(message ?? "");
}
