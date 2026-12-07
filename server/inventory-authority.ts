import { normalizeShopifyStoreUrl } from "@shared/shopify-urls";

/**
 * Boutiques dont Shopify est la référence du stock. Le stock y est tenu à
 * l'emplacement Shopify (rapport d'entrepôt importé dans Shopify) ; Zoho n'y
 * suit pas les quantités. Pour ces boutiques :
 *  - la synchro Shopify → Système D garde toujours la quantité Shopify ;
 *  - le writeback Zoho → Shopify n'écrit jamais.
 *
 * Mapei (tnt5ar-ki) : les articles MK* ne sont pas suivis en stock dans Zoho
 * Inventory ; un zohoInventoryQuantity à 0 effacerait le stock Shopify.
 *
 * SHOPIFY_STOCK_AUTHORITY_STORES (liste séparée par des virgules) remplace la
 * liste par défaut.
 */
const DEFAULT_SHOPIFY_STOCK_AUTHORITY_STORES = ["tnt5ar-ki.myshopify.com"];

export function shopifyStockAuthorityStores(
  env: string | undefined = process.env.SHOPIFY_STOCK_AUTHORITY_STORES,
): Set<string> {
  const configured = env?.split(",").map((value) => normalizeShopifyStoreUrl(value)).filter(Boolean);
  return new Set(configured && configured.length > 0 ? configured : DEFAULT_SHOPIFY_STOCK_AUTHORITY_STORES);
}

export function isShopifyStockAuthority(
  storeUrl: string | null | undefined,
  stores: Set<string> = shopifyStockAuthorityStores(),
): boolean {
  const host = normalizeShopifyStoreUrl(storeUrl);
  return !!host && stores.has(host);
}
