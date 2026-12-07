/**
 * Applique le rapprochement Shopify → products. Point d'entrée unique pour
 * l'import manuel, la synchro planifiée et la synchro lancée à la main.
 */
import type { InsertActivityLog, InsertProduct, Product } from "@shared/schema";
import { isShopifyStockAuthority } from "./inventory-authority";
import { planCatalogReconcile, type CatalogReconcilePlan, type IncomingVariant } from "./shopify-catalog-reconcile";

export interface CatalogSyncStore {
  getProductsByContactId(contactId: number): Promise<Product[]>;
  updateProduct(id: number, data: Partial<InsertProduct>): Promise<Product | undefined>;
  upsertProductByShopifyVariant(contactId: number, shopifyVariantId: string, data: InsertProduct): Promise<Product>;
  createActivityLog(data: InsertActivityLog): Promise<unknown>;
}

export interface CatalogSyncResult {
  updated: number;
  rematchedBySku: number;
  created: number;
  archived: number;
  errors: string[];
  plan: CatalogReconcilePlan;
}

export async function applyCatalogPlan(
  store: Pick<CatalogSyncStore, "updateProduct" | "upsertProductByShopifyVariant">,
  contactId: number,
  plan: CatalogReconcilePlan,
): Promise<Omit<CatalogSyncResult, "plan">> {
  const result = { updated: 0, rematchedBySku: 0, created: 0, archived: 0, errors: [] as string[] };
  const run = async (label: string, step: () => Promise<unknown>) => {
    try {
      await step();
      return true;
    } catch (error: any) {
      result.errors.push(`${label} : ${error?.message ?? "erreur inconnue"}`);
      return false;
    }
  };

  // 1. Libérer les variantes détenues par des doublons (index unique contact + variante).
  for (const archive of plan.archives.filter((entry) => entry.releaseVariant)) {
    if (await run(`archivage #${archive.id}`, () => store.updateProduct(archive.id, { shopifyVariantId: null, shopifyStatus: "archived" }))) {
      result.archived++;
    }
  }
  // 2. Mettre à jour les lignes retrouvées (par variante ou par SKU).
  for (const update of plan.updates) {
    if (await run(`mise à jour #${update.id} (${update.sku ?? "sans SKU"})`, () => store.updateProduct(update.id, update.data))) {
      result.updated++;
      if (update.match === "sku") result.rematchedBySku++;
    }
  }
  // 3. Archiver les lignes dont la variante n'est plus vendue (jamais supprimées).
  for (const archive of plan.archives.filter((entry) => !entry.releaseVariant)) {
    if (await run(`archivage #${archive.id}`, () => store.updateProduct(archive.id, { shopifyStatus: "archived" }))) {
      result.archived++;
    }
  }
  // 4. Créer seulement ce qu'aucun SKU ne couvre.
  for (const create of plan.creates) {
    if (await run(`création ${create.sku ?? create.shopifyVariantId}`, () =>
      store.upsertProductByShopifyVariant(contactId, create.shopifyVariantId!, create))) {
      result.created++;
    }
  }
  return result;
}

export async function syncShopifyCatalog(
  store: CatalogSyncStore,
  integration: { contactId: number; storeUrl: string; platform?: string | null },
  normalized: readonly IncomingVariant[],
): Promise<CatalogSyncResult> {
  const platform = integration.platform ?? "shopify";
  const existing = await store.getProductsByContactId(integration.contactId);
  const plan = planCatalogReconcile(existing, normalized, {
    contactId: integration.contactId,
    storeUrl: integration.storeUrl,
    shopifyStockAuthority: isShopifyStockAuthority(integration.storeUrl),
    activeOnly: platform === "shopify",
  });

  for (const discrepancy of plan.discrepancies) {
    await store.createActivityLog({
      type: "zoho_inventory_sync",
      status: "error",
      message: `Stock discrepancy for "${discrepancy.name}" (SKU: ${discrepancy.sku || "—"}): Zoho reports 0 but Shopify has ${discrepancy.shopifyQuantity}. Keeping Shopify value.`,
    }).catch(() => {});
  }

  const result = await applyCatalogPlan(store, integration.contactId, plan);
  if (result.rematchedBySku > 0 || result.archived > 0 || result.errors.length > 0) {
    await store.createActivityLog({
      type: "shopify_catalog_reconcile",
      status: result.errors.length > 0 ? "error" : "success",
      message: `Catalogue ${integration.storeUrl} : ${result.rematchedBySku} produit(s) rattaché(s) par SKU, ${result.archived} archivé(s), ${result.created} créé(s)${result.errors.length ? `, ${result.errors.length} erreur(s) : ${result.errors.slice(0, 3).join(" | ")}` : ""}.`,
    }).catch(() => {});
  }
  return { ...result, plan };
}
