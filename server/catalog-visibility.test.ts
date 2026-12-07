import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { isArchivedCatalogProduct, isPortalVisibleProduct } from "@shared/catalog-visibility";

test("un produit archivé n'est pas visible au portail ; les autres statuts le restent", () => {
  assert.equal(isPortalVisibleProduct({ shopifyStatus: "archived" }), false);
  assert.equal(isPortalVisibleProduct({ shopifyStatus: " ARCHIVED " }), false);
  assert.equal(isPortalVisibleProduct({ shopifyStatus: "active" }), true);
  assert.equal(isPortalVisibleProduct({ shopifyStatus: null }), true);
  assert.equal(isArchivedCatalogProduct({}), false);
});

test("boutique, produits, tableau de bord et réapprovisionnement masquent les produits archivés", () => {
  const routes = readFileSync(new URL("./routes.ts", import.meta.url), "utf8");

  // Liste du portail (boutique, produits, réapprovisionnement) et vue admin « voir comme ».
  assert.match(routes, /\(await storage\.getProductsByContactIds\(productContactIds\)\)\.filter\(isPortalVisibleProduct\);\r?\n\s*const deduped/);
  assert.match(routes, /const products = \(await storage\.getProductsByContactIds\(productContactIds\)\)\.filter\(isPortalVisibleProduct\);/);
  // Tableau de bord client et vue admin.
  assert.match(routes, /allProducts\.filter\(\(p\) => p\.contactId === contactId && isPortalVisibleProduct\(p\)\)/);
  assert.equal(routes.match(/LOW_STOCK_THRESHOLD && p\.shopifyProductId && isPortalVisibleProduct\(p\)/g)?.length, 2);
  // Ni demande de réapprovisionnement ni achat sur un produit retiré.
  assert.equal(routes.match(/if \(isArchivedCatalogProduct\(product\)\)/g)?.length, 2);
  // L'historique garde le nom du produit retiré.
  assert.equal(routes.match(/withRestockProductNames\(requests\)/g)?.length, 2);
});

test("la fiche produit bloque l'achat d'un produit retiré et affiche un message lisible", () => {
  const detail = readFileSync(new URL("../client/src/pages/portal/product-detail.tsx", import.meta.url), "utf8");
  assert.match(detail, /const immediatePurchaseBlocked = withdrawn \|\|/);
  assert.match(detail, /apiErrorMessage\(error, /);
});
