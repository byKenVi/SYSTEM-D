/**
 * Rapprochement du catalogue Shopify avec la table products (règles pures :
 * aucun accès base ni réseau).
 *
 * Shopify peut remplacer les variantes d'un produit (ex. Mapei : 187 produits
 * « une couleur = un produit » regroupés en 19 parents à variantes). Les SKU
 * restent, les identifiants Shopify changent. Une ligne products est donc
 * retrouvée :
 *  1. par shopifyVariantId ;
 *  2. sinon par SKU, sur le même contact, parmi les lignes non archivées dont
 *     la variante n'est plus active. L'id de la ligne est conservé : commandes
 *     et demandes de réapprovisionnement y font référence.
 * Seules les variantes de produits ACTIVE comptent : une variante archivée qui
 * porte le même SKU est ignorée.
 */
import { normalizeShopifyStoreUrl } from "@shared/shopify-urls";
import { isArchivedCatalogProduct } from "@shared/catalog-visibility";
import type { InsertProduct, Product } from "@shared/schema";
import type { NormalizedProduct as ShopifyNormalizedProduct } from "./shopify-api";

/** Variante Shopify (ou WooCommerce) normalisée. */
export type IncomingVariant = Omit<ShopifyNormalizedProduct, "shopifyStatus" | "shopifyHandle"> & {
  shopifyStatus: string | null;
  shopifyHandle: string | null;
};
type NormalizedProduct = IncomingVariant;

export type ReconcileRow = Pick<
  Product,
  | "id"
  | "contactId"
  | "sku"
  | "shopifyVariantId"
  | "shopifyStoreUrl"
  | "shopifyStatus"
  | "pushedToZoho"
  | "zohoInventoryQuantity"
  | "name"
>;

export interface ReconcileOptions {
  contactId: number;
  storeUrl: string;
  /** Shopify est la référence du stock (Zoho n'écrase jamais la quantité). */
  shopifyStockAuthority: boolean;
  /**
   * Ne garder que les variantes de produits actifs et archiver les lignes dont
   * la variante a disparu. Désactivé pour WooCommerce (statuts différents).
   */
  activeOnly: boolean;
  now?: Date;
}

export interface ReconcileUpdate {
  id: number;
  match: "variant" | "sku";
  previousVariantId: string | null;
  sku: string | null;
  data: Partial<InsertProduct>;
}

export interface ReconcileArchive {
  id: number;
  sku: string | null;
  name: string;
  reason: "variant_gone" | "duplicate_sku";
  /** Libère shopifyVariantId pour qu'une ligne plus ancienne le reprenne (index unique). */
  releaseVariant: boolean;
}

export interface StockDiscrepancy {
  id: number;
  name: string;
  sku: string | null;
  zohoQuantity: number;
  shopifyQuantity: number;
}

export interface CatalogReconcilePlan {
  updates: ReconcileUpdate[];
  creates: InsertProduct[];
  archives: ReconcileArchive[];
  ignoredInactive: number;
  discrepancies: StockDiscrepancy[];
}

export function skuKey(sku: string | null | undefined): string | null {
  const value = sku?.trim().toUpperCase();
  return value || null;
}

function isActive(product: NormalizedProduct): boolean {
  return (product.shopifyStatus ?? "").trim().toLowerCase() === "active";
}

function shopifyFields(product: NormalizedProduct, storeUrl: string, now: Date) {
  return {
    shopifyProductId: product.shopifyProductId,
    shopifyVariantId: product.shopifyVariantId,
    shopifyInventoryItemId: product.shopifyInventoryItemId,
    shopifyStoreUrl: storeUrl,
    name: product.name,
    sku: product.sku,
    barcode: product.barcode,
    description: product.description,
    imageUrl: product.imageUrl,
    vendor: product.vendor,
    productType: product.productType,
    tags: product.tags,
    weight: product.weight,
    weightUnit: product.weightUnit,
    price: product.price,
    compareAtPrice: product.compareAtPrice,
    shopifyStatus: product.shopifyStatus,
    shopifyHandle: product.shopifyHandle,
    lastSyncedAt: now,
  };
}

/**
 * Quantité à afficher. Shopify fait foi, sauf pour une boutique dont Zoho est
 * la référence et un produit poussé vers Zoho (un 0 Zoho face à un stock
 * Shopify positif est traité comme une anomalie : on garde Shopify).
 */
export function chooseInventoryQuantity(
  shopifyQuantity: number,
  row: Pick<ReconcileRow, "pushedToZoho" | "zohoInventoryQuantity"> | undefined,
  shopifyStockAuthority: boolean,
): { quantity: number; discrepancy: boolean } {
  if (shopifyStockAuthority || !row?.pushedToZoho || row.zohoInventoryQuantity == null) {
    return { quantity: shopifyQuantity, discrepancy: false };
  }
  if (row.zohoInventoryQuantity === 0 && shopifyQuantity > 0) {
    return { quantity: shopifyQuantity, discrepancy: true };
  }
  return { quantity: row.zohoInventoryQuantity, discrepancy: false };
}

export function planCatalogReconcile(
  existing: readonly ReconcileRow[],
  incoming: readonly NormalizedProduct[],
  options: ReconcileOptions,
): CatalogReconcilePlan {
  const now = options.now ?? new Date();
  const store = normalizeShopifyStoreUrl(options.storeUrl);
  const candidates = options.activeOnly ? incoming.filter(isActive) : [...incoming];
  const ignoredInactive = incoming.length - candidates.length;
  const liveVariantIds = new Set(candidates.map((product) => product.shopifyVariantId));

  const rows = existing.filter((row) => row.contactId === options.contactId);
  const sameStore = (row: ReconcileRow) =>
    !row.shopifyStoreUrl || normalizeShopifyStoreUrl(row.shopifyStoreUrl) === store;
  const byVariant = new Map<string, ReconcileRow>();
  const bySku = new Map<string, ReconcileRow[]>();
  for (const row of [...rows].sort((a, b) => a.id - b.id)) {
    if (row.shopifyVariantId) byVariant.set(row.shopifyVariantId, row);
    const key = skuKey(row.sku);
    if (key) bySku.set(key, [...(bySku.get(key) ?? []), row]);
  }

  const claimed = new Set<number>();
  const plan: CatalogReconcilePlan = { updates: [], creates: [], archives: [], ignoredInactive, discrepancies: [] };

  for (const product of candidates) {
    let row = byVariant.get(product.shopifyVariantId);
    let match: ReconcileUpdate["match"] = "variant";
    const key = skuKey(product.sku);

    // Une ligne plus ancienne du même SKU dont la variante n'existe plus porte
    // l'historique : elle reprend la variante. Une ligne plus récente qui la
    // détenait (doublon créé par une synchro antérieure) est archivée.
    if (key) {
      const older = (bySku.get(key) ?? []).find((candidate) =>
        candidate !== row
        && (!row || candidate.id < row.id)
        && !claimed.has(candidate.id)
        && !isArchivedCatalogProduct(candidate)
        && sameStore(candidate)
        && !(candidate.shopifyVariantId && liveVariantIds.has(candidate.shopifyVariantId)));
      if (older) {
        if (row && !claimed.has(row.id)) {
          plan.archives.push({ id: row.id, sku: row.sku, name: row.name, reason: "duplicate_sku", releaseVariant: true });
          claimed.add(row.id);
        }
        row = older;
        match = "sku";
      }
    }

    if (row && claimed.has(row.id)) row = undefined;

    const { quantity, discrepancy } = chooseInventoryQuantity(product.inventoryQuantity, row, options.shopifyStockAuthority);
    if (row) {
      claimed.add(row.id);
      if (discrepancy) {
        plan.discrepancies.push({
          id: row.id,
          name: row.name,
          sku: row.sku,
          zohoQuantity: row.zohoInventoryQuantity!,
          shopifyQuantity: product.inventoryQuantity,
        });
      }
      plan.updates.push({
        id: row.id,
        match,
        previousVariantId: row.shopifyVariantId,
        sku: product.sku,
        data: { ...shopifyFields(product, options.storeUrl, now), inventoryQuantity: quantity },
      });
    } else {
      plan.creates.push({
        contactId: options.contactId,
        ...shopifyFields(product, options.storeUrl, now),
        inventoryQuantity: product.inventoryQuantity,
        zohoInventoryQuantity: null,
        pushedToZoho: false,
        zohoItemId: null,
      });
    }
  }

  // Lignes Shopify de cette boutique dont la variante n'est plus vendue. Un
  // catalogue actif vide (erreur côté Shopify) n'archive rien.
  if (options.activeOnly && candidates.length > 0) {
    for (const row of rows) {
      if (claimed.has(row.id) || !row.shopifyVariantId || liveVariantIds.has(row.shopifyVariantId)) continue;
      if (!sameStore(row) || isArchivedCatalogProduct(row)) continue;
      plan.archives.push({ id: row.id, sku: row.sku, name: row.name, reason: "variant_gone", releaseVariant: false });
    }
  }

  return plan;
}
