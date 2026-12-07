/**
 * Réaligne le catalogue Mapei de Système D sur Shopify après le regroupement
 * des produits en variantes (WK46-2026).
 *
 * Par défaut : SIMULATION. Rien n'est écrit, ni en base ni sur Shopify. Le
 * script lit Shopify (produits ACTIVE) et la base, compare au CSV d'inventaire,
 * puis affiche le plan : lignes mises à jour, archivées, créées.
 *
 *   npx tsx scripts/realign-mapei-catalog.ts
 *
 * Écriture (une transaction ; tout ou rien) :
 *
 *   npx tsx scripts/realign-mapei-catalog.ts --apply --confirm-host=<hôte affiché>
 *
 * Options :
 *   --csv=<chemin>         CSV sku;description_inventaire;quantite (défaut : scripts/data/inventaire-mapei-wk46-2026.csv)
 *   --integration=<id>     intégration Shopify à utiliser si plusieurs visent la boutique Mapei
 *   --archive-related      archive aussi les lignes Mapei périmées des autres fiches du même client
 *
 * Shell Replit : DATABASE_URL vise la base de DÉVELOPPEMENT (hôte « helium »).
 * Pour la production, préfixer avec l'URL de la base de production.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { eq, inArray, sql } from "drizzle-orm";
import { products, type InsertProduct, type Product } from "@shared/schema";
import { normalizeShopifyStoreUrl } from "@shared/shopify-urls";
import { isArchivedCatalogProduct } from "@shared/catalog-visibility";
import { db, pool } from "../server/db";
import { storage } from "../server/storage";
import { fetchAllProducts, normalizeProducts } from "../server/shopify-api";
import { resolveClientProductContactIds } from "../server/client-product-scope";
import { planCatalogReconcile, skuKey, type CatalogReconcilePlan } from "../server/shopify-catalog-reconcile";
import { applyCatalogPlan } from "../server/shopify-catalog-sync";

const MAPEI_STORE = "tnt5ar-ki.myshopify.com";
const EXPECTED_ACTIVE = 189;
const EXPECTED_TOTAL = 52_484;

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

function readCsv(path: string): Map<string, number> {
  const quantities = new Map<string, number>();
  const lines = readFileSync(path, "utf8").replace(/^﻿/, "").split(/\r?\n/).filter((line) => line.trim());
  for (const line of lines.slice(1)) {
    const parts = line.split(";");
    const sku = skuKey(parts[0]);
    const quantity = Number(parts[parts.length - 1]);
    if (!sku || !Number.isInteger(quantity)) throw new Error(`Ligne CSV illisible : ${line}`);
    if (quantities.has(sku)) throw new Error(`SKU en double dans le CSV : ${sku}`);
    quantities.set(sku, quantity);
  }
  return quantities;
}

/** État de la table après le plan, calculé sans rien écrire. */
function simulate(rows: Product[], plan: CatalogReconcilePlan, contactId: number): Product[] {
  const byId = new Map(rows.map((row) => [row.id, { ...row }]));
  for (const archive of plan.archives) {
    const row = byId.get(archive.id)!;
    row.shopifyStatus = "archived";
    if (archive.releaseVariant) row.shopifyVariantId = null;
  }
  for (const update of plan.updates) Object.assign(byId.get(update.id)!, update.data);
  let nextId = -1;
  for (const create of plan.creates) byId.set(nextId, { ...(create as Product), id: nextId--, contactId, createdAt: null });
  return Array.from(byId.values());
}

function summarize(label: string, rows: Product[], csv: Map<string, number>) {
  const visible = rows.filter((row) => !isArchivedCatalogProduct(row) && row.shopifyStoreUrl && normalizeShopifyStoreUrl(row.shopifyStoreUrl) === MAPEI_STORE);
  const bySku = new Map<string, Product[]>();
  for (const row of visible) {
    const key = skuKey(row.sku) ?? "(sans SKU)";
    bySku.set(key, [...(bySku.get(key) ?? []), row]);
  }
  const duplicates = Array.from(bySku.entries()).filter(([, group]) => group.length > 1);
  const missing = Array.from(csv.keys()).filter((sku) => !bySku.has(sku));
  const extra = Array.from(bySku.keys()).filter((sku) => !csv.has(sku));
  const wrongQty = visible.filter((row) => {
    const expected = csv.get(skuKey(row.sku) ?? "");
    return expected !== undefined && row.inventoryQuantity !== expected;
  });
  const total = visible.reduce((sum, row) => sum + row.inventoryQuantity, 0);
  console.log(`\n${label}`);
  console.log(`  Articles visibles au portail : ${visible.length} (attendu ${EXPECTED_ACTIVE})`);
  console.log(`  Somme des stocks             : ${total} (attendu ${EXPECTED_TOTAL})`);
  console.log(`  SKU en double                : ${duplicates.length}${duplicates.length ? ` → ${duplicates.slice(0, 10).map(([sku, g]) => `${sku}×${g.length}`).join(", ")}` : ""}`);
  console.log(`  SKU du CSV absents           : ${missing.length}${missing.length ? ` → ${missing.slice(0, 15).join(", ")}` : ""}`);
  console.log(`  SKU visibles hors CSV        : ${extra.length}${extra.length ? ` → ${extra.slice(0, 15).join(", ")}` : ""}`);
  console.log(`  Stock différent du CSV       : ${wrongQty.length}`);
  for (const sku of ["MK79", "MK180", "MK182"]) {
    const row = visible.find((candidate) => skuKey(candidate.sku) === sku);
    console.log(`  ${sku.padEnd(6)} : ${row ? `${row.inventoryQuantity}${row.inventoryQuantity === 0 ? " (Rupture)" : ""}` : "absent"}`);
  }
  return { visible: visible.length, total, duplicates: duplicates.length, missing: missing.length, extra: extra.length, wrongQty: wrongQty.length };
}

async function main() {
  const apply = process.argv.includes("--apply");
  const archiveRelated = process.argv.includes("--archive-related");
  const csvPath = arg("csv") ?? fileURLToPath(new URL("./data/inventaire-mapei-wk46-2026.csv", import.meta.url));
  const host = new URL(process.env.DATABASE_URL!).hostname;
  console.log(`Base de données : ${host}`);
  console.log(`Mode            : ${apply ? "ÉCRITURE" : "simulation (aucune écriture)"}`);
  if (apply && arg("confirm-host") !== host) {
    throw new Error(`--apply exige --confirm-host=${host} (hôte de la base visée).`);
  }

  // 1. Intégration Mapei.
  const integrations = (await storage.getShopifyIntegrations())
    .filter((integration) => normalizeShopifyStoreUrl(integration.storeUrl) === MAPEI_STORE);
  const requested = arg("integration");
  const integration = requested
    ? integrations.find((candidate) => candidate.id === Number(requested))
    : integrations.length === 1 ? integrations[0] : undefined;
  if (!integration) {
    throw new Error(`Intégration Mapei ambiguë ou absente (${integrations.map((i) => `#${i.id} contact ${i.contactId}${i.isActive ? "" : " inactive"}`).join(", ") || "aucune"}). Préciser --integration=<id>.`);
  }
  console.log(`Intégration     : #${integration.id}, contact ${integration.contactId}, ${integration.storeUrl}`);

  // 2. Shopify (lecture seule) et CSV.
  const csv = readCsv(csvPath);
  const incoming = normalizeProducts(await fetchAllProducts(integration.storeUrl, integration.accessToken));
  const active = incoming.filter((variant) => variant.shopifyStatus === "active");
  const shopifyQty = new Map(active.map((variant) => [skuKey(variant.sku) ?? "", variant.inventoryQuantity]));
  const csvVsShopify = Array.from(csv.entries()).filter(([sku, qty]) => shopifyQty.get(sku) !== qty);
  const shopifyOnly = Array.from(shopifyQty.keys()).filter((sku) => !csv.has(sku));
  console.log(`\nShopify : ${active.length} variantes actives, stock total ${active.reduce((s, v) => s + v.inventoryQuantity, 0)}`);
  console.log(`CSV     : ${csv.size} SKU, stock total ${Array.from(csv.values()).reduce((s, q) => s + q, 0)}`);
  console.log(`Écarts CSV ↔ Shopify : ${csvVsShopify.length}${csvVsShopify.length ? ` → ${csvVsShopify.slice(0, 15).map(([sku, qty]) => `${sku} CSV ${qty} / Shopify ${shopifyQty.get(sku) ?? "absent"}`).join(", ")}` : ""}`);
  console.log(`SKU actifs Shopify hors CSV : ${shopifyOnly.length}${shopifyOnly.length ? ` → ${shopifyOnly.join(", ")}` : ""}`);

  // 3. Plan pour la fiche de l'intégration.
  const existing = await storage.getProductsByContactId(integration.contactId);
  const plan = planCatalogReconcile(existing, incoming, {
    contactId: integration.contactId,
    storeUrl: integration.storeUrl,
    shopifyStockAuthority: true,
    activeOnly: true,
  });
  const updatesByVariant = plan.updates.filter((update) => update.match === "variant");
  const updatesBySku = plan.updates.filter((update) => update.match === "sku");
  const qtyChanges = plan.updates.filter((update) => existing.find((row) => row.id === update.id)?.inventoryQuantity !== update.data.inventoryQuantity);
  console.log(`\nPLAN (contact ${integration.contactId}, ${existing.length} lignes products existantes)`);
  console.log(`  Mises à jour                       : ${plan.updates.length}`);
  console.log(`    dont rattachées par SKU          : ${updatesBySku.length} (nouveaux identifiants de variante, produit, stock)`);
  console.log(`    dont même variante (rafraîchies) : ${updatesByVariant.length}`);
  console.log(`    dont stock modifié               : ${qtyChanges.length}`);
  console.log(`  Archivées (shopifyStatus=archived) : ${plan.archives.length}`);
  for (const archive of plan.archives) console.log(`    #${archive.id} ${archive.sku ?? "(sans SKU)"} — ${archive.name} [${archive.reason === "duplicate_sku" ? "doublon : variante rendue à la ligne d'origine" : "plus vendu"}]`);
  console.log(`  Créées                             : ${plan.creates.length}`);
  for (const create of plan.creates) console.log(`    + ${create.sku ?? "(sans SKU)"} — ${create.name}`);
  console.log(`  Variantes non actives ignorées     : ${plan.ignoredInactive}`);
  console.log(`  Lignes supprimées                  : 0 (jamais)`);

  // 4. Autres fiches du même client (lignes Mapei répliquées).
  const contact = await storage.getContact(integration.contactId);
  const relatedIds = contact
    ? resolveClientProductContactIds(contact, await storage.getContacts()).filter((id) => id !== integration.contactId)
    : [];
  const liveVariantIds = new Set(active.map((variant) => variant.shopifyVariantId));
  const relatedRows = relatedIds.length ? await storage.getProductsByContactIds(relatedIds) : [];
  // Copies du catalogue Mapei sur les autres fiches du client : la synchro ne
  // les met jamais à jour (stock et variantes périmés). La fiche de
  // l'intégration fait foi ; toute copie d'un SKU qu'elle porte est archivée.
  const integrationSkus = new Set(
    [...plan.updates.map((update) => skuKey(update.sku)), ...plan.creates.map((create) => skuKey(create.sku))]
      .filter((sku): sku is string => !!sku),
  );
  const relatedStale = relatedRows.filter((row) =>
    normalizeShopifyStoreUrl(row.shopifyStoreUrl) === MAPEI_STORE
    && !isArchivedCatalogProduct(row)
    && ((!!row.shopifyVariantId && !liveVariantIds.has(row.shopifyVariantId)) || integrationSkus.has(skuKey(row.sku) ?? "")));
  console.log(`\nAutres fiches du client (${relatedIds.join(", ") || "aucune"}) : ${relatedRows.length} lignes, ${relatedStale.length} copies périmées ou en double de la fiche ${integration.contactId}${relatedStale.length ? (archiveRelated ? " → archivées (--archive-related)" : " → inchangées (ajouter --archive-related pour les archiver)") : ""}`);

  // 5. Zoho / writeback.
  const zohoRows = existing.filter((row) => row.pushedToZoho);
  const zohoWithQty = zohoRows.filter((row) => row.zohoInventoryQuantity != null);
  const zohoDiff = zohoWithQty.filter((row) => csv.get(skuKey(row.sku) ?? "") !== row.zohoInventoryQuantity);
  console.log(`\nZoho : ${zohoRows.length} ligne(s) pushedToZoho, ${zohoWithQty.length} avec zohoInventoryQuantity, ${zohoDiff.length} différente(s) du CSV`);
  for (const row of zohoDiff.slice(0, 20)) console.log(`    ${row.sku ?? "(sans SKU)"} : Zoho ${row.zohoInventoryQuantity} / CSV ${csv.get(skuKey(row.sku) ?? "") ?? "absent"} (zohoItemId ${row.zohoItemId ?? "—"})`);
  console.log(`  Writeback : la boutique Mapei est exclue (Shopify fait foi) ; aucune écriture de stock Zoho → Shopify.`);
  const noZohoId = plan.updates.filter((update) => !existing.find((row) => row.id === update.id)?.zohoItemId);
  console.log(`  Lignes actives sans zohoItemId (inchangé, à rapprocher si besoin) : ${noZohoId.length}`);

  // 6. Résultat attendu.
  const allRows = [...existing, ...relatedRows];
  summarize("AVANT", allRows, csv);
  const afterRows = simulate(allRows, plan, integration.contactId).map((row) =>
    archiveRelated && relatedStale.some((stale) => stale.id === row.id) ? { ...row, shopifyStatus: "archived" } : row);
  const after = summarize("APRÈS (simulé)", afterRows, csv);

  const blocking = csvVsShopify.length > 0 || after.duplicates > 0 || after.missing > 0 || after.wrongQty > 0;
  if (!apply) {
    console.log(`\nSimulation terminée. ${blocking ? "⚠ Écarts à examiner avant --apply." : "Aucun écart bloquant."}`);
    console.log(`Pour appliquer : npx tsx scripts/realign-mapei-catalog.ts --apply --confirm-host=${host}${archiveRelated ? " --archive-related" : ""}`);
    return;
  }
  if (blocking) throw new Error("Écarts bloquants (voir ci-dessus) : rien n'a été écrit.");

  // 7. Écriture, tout ou rien.
  await db.transaction(async (tx) => {
    const txStore = {
      async updateProduct(id: number, data: Partial<InsertProduct>) {
        const [row] = await tx.update(products).set(data).where(eq(products.id, id)).returning();
        return row;
      },
      async upsertProductByShopifyVariant(_contactId: number, _variantId: string, data: InsertProduct) {
        const { id: _id, createdAt: _createdAt, ...updateData } = data as any;
        const [row] = await tx.insert(products).values(data).onConflictDoUpdate({
          target: [products.contactId, products.shopifyVariantId],
          targetWhere: sql`${products.shopifyVariantId} IS NOT NULL`,
          set: updateData,
        }).returning();
        return row;
      },
    };
    const result = await applyCatalogPlan(txStore, integration.contactId, plan);
    if (result.errors.length > 0) throw new Error(`Annulé (${result.errors.length} erreur(s)) : ${result.errors.slice(0, 5).join(" | ")}`);
    if (archiveRelated && relatedStale.length > 0) {
      await tx.update(products).set({ shopifyStatus: "archived" }).where(inArray(products.id, relatedStale.map((row) => row.id)));
    }
    console.log(`\nÉcrit : ${result.updated} mises à jour (${result.rematchedBySku} par SKU), ${result.archived + (archiveRelated ? relatedStale.length : 0)} archivées, ${result.created} créées.`);
  });

  await storage.createActivityLog({
    type: "shopify_catalog_reconcile",
    status: "success",
    message: `Réalignement Mapei WK46-2026 : ${plan.updates.length} mises à jour (${updatesBySku.length} par SKU), ${plan.archives.length} archivées, ${plan.creates.length} créées.`,
  });

  const verified = summarize("VÉRIFICATION (relu en base)", [
    ...(await storage.getProductsByContactId(integration.contactId)),
    ...(relatedIds.length ? await storage.getProductsByContactIds(relatedIds) : []),
  ], csv);
  const ok = verified.visible === EXPECTED_ACTIVE && verified.total === EXPECTED_TOTAL && verified.duplicates === 0 && verified.missing === 0 && verified.wrongQty === 0;
  console.log(ok ? "\n✓ Critères atteints." : "\n⚠ Critères non atteints : voir ci-dessus.");
}

main()
  .then(async () => {
    await pool.end();
    process.exit(0);
  })
  .catch(async (error) => {
    console.error("Erreur :", error?.message ?? error);
    await pool.end().catch(() => {});
    process.exit(1);
  });
