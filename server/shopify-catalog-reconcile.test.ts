import assert from "node:assert/strict";
import test from "node:test";
import type { InsertProduct, Product } from "@shared/schema";
import { planCatalogReconcile, type IncomingVariant } from "./shopify-catalog-reconcile";
import { applyCatalogPlan, syncShopifyCatalog, type CatalogSyncStore } from "./shopify-catalog-sync";

const STORE = "tnt5ar-ki.myshopify.com";
const MAPEI = 7;

function row(overrides: Partial<Product> & Pick<Product, "id" | "sku" | "shopifyVariantId">): Product {
  return {
    contactId: MAPEI,
    shopifyProductId: `old-product-${overrides.id}`,
    shopifyStoreUrl: STORE,
    name: `Ancien ${overrides.sku}`,
    barcode: null,
    description: null,
    imageUrl: null,
    vendor: null,
    productType: null,
    tags: null,
    weight: null,
    weightUnit: null,
    price: "1.10",
    compareAtPrice: null,
    inventoryQuantity: 0,
    zohoInventoryQuantity: null,
    shopifyStatus: "active",
    shopifyHandle: null,
    shopifyInventoryItemId: `old-item-${overrides.id}`,
    pushedToZoho: false,
    zohoItemId: null,
    lastSyncedAt: null,
    createdAt: null,
    ...overrides,
  } as Product;
}

function variant(overrides: Partial<IncomingVariant> & Pick<IncomingVariant, "shopifyVariantId" | "sku">): IncomingVariant {
  return {
    shopifyProductId: "9693893263449",
    shopifyInventoryItemId: `item-${overrides.shopifyVariantId}`,
    name: `Mapecoat I24 - ${overrides.sku}`,
    barcode: null,
    description: null,
    imageUrl: `https://cdn.example/${overrides.sku}.png`,
    vendor: "Mapei",
    productType: null,
    tags: null,
    weight: null,
    weightUnit: null,
    price: "1.10",
    compareAtPrice: null,
    inventoryQuantity: 10,
    shopifyStatus: "active",
    shopifyHandle: "mapecoat-i24",
    ...overrides,
  };
}

const options = { contactId: MAPEI, storeUrl: STORE, shopifyStockAuthority: true, activeOnly: true };

/** Table products en mémoire qui applique l'index unique (contactId, shopifyVariantId). */
function memoryStore(initial: Product[]): CatalogSyncStore & { rows: Product[] } {
  const rows = initial.map((r) => ({ ...r }));
  let nextId = Math.max(0, ...rows.map((r) => r.id)) + 1;
  const assertUnique = (contactId: number, variantId: string | null | undefined, selfId?: number) => {
    if (!variantId) return;
    const clash = rows.find((r) => r.contactId === contactId && r.shopifyVariantId === variantId && r.id !== selfId);
    if (clash) throw new Error(`duplicate key products_contact_variant_unique (${contactId}, ${variantId})`);
  };
  return {
    rows,
    async getProductsByContactId(contactId) {
      return rows.filter((r) => r.contactId === contactId).map((r) => ({ ...r }));
    },
    async updateProduct(id, data) {
      const target = rows.find((r) => r.id === id);
      if (!target) return undefined;
      if (data.shopifyVariantId !== undefined) assertUnique(target.contactId, data.shopifyVariantId, id);
      Object.assign(target, data);
      return { ...target };
    },
    async upsertProductByShopifyVariant(contactId, variantId, data: InsertProduct) {
      const existing = rows.find((r) => r.contactId === contactId && r.shopifyVariantId === variantId);
      if (existing) {
        Object.assign(existing, data);
        return { ...existing };
      }
      const created = { ...(data as Product), id: nextId++, createdAt: null };
      rows.push(created);
      return { ...created };
    },
    async createActivityLog() {
      return undefined;
    },
  };
}

test("une variante au nouvel identifiant est rattachée par SKU à la ligne existante, dont l'id est conservé", () => {
  const plan = planCatalogReconcile(
    [row({ id: 41, sku: "MK140", shopifyVariantId: "43337867264089", name: "Mapecoat I24 - Bleu Brillant (9775)" })],
    [variant({ shopifyVariantId: "47785317007449", sku: "MK140", name: "Mapecoat I24 - Bleu Brillant (9775)", inventoryQuantity: 94 })],
    options,
  );

  assert.equal(plan.creates.length, 0);
  assert.equal(plan.archives.length, 0);
  assert.equal(plan.updates.length, 1);
  assert.equal(plan.updates[0].id, 41);
  assert.equal(plan.updates[0].match, "sku");
  assert.equal(plan.updates[0].previousVariantId, "43337867264089");
  assert.equal(plan.updates[0].data.shopifyVariantId, "47785317007449");
  assert.equal(plan.updates[0].data.shopifyProductId, "9693893263449");
  assert.equal(plan.updates[0].data.shopifyInventoryItemId, "item-47785317007449");
  assert.equal(plan.updates[0].data.imageUrl, "https://cdn.example/MK140.png");
  assert.equal(plan.updates[0].data.inventoryQuantity, 94);
});

test("une variante archivée au même SKU est ignorée : ni rattachement, ni stock additionné", () => {
  const plan = planCatalogReconcile(
    [row({ id: 41, sku: "MK140", shopifyVariantId: "43337867264089" })],
    [
      variant({ shopifyVariantId: "43337867264089", sku: "MK140", shopifyStatus: "archived", inventoryQuantity: 7 }),
      variant({ shopifyVariantId: "47785317007449", sku: "MK140", inventoryQuantity: 94 }),
    ],
    options,
  );

  assert.equal(plan.ignoredInactive, 1);
  assert.deepEqual(plan.updates.map((u) => [u.id, u.data.shopifyVariantId, u.data.inventoryQuantity]), [[41, "47785317007449", 94]]);
  assert.equal(plan.creates.length, 0);
});

test("un SKU qui n'existe plus que sur un produit archivé passe en archived, sans suppression", () => {
  const plan = planCatalogReconcile(
    [
      row({ id: 1, sku: "MK01", shopifyVariantId: "43337865363545" }),
      row({ id: 9, sku: "9339", shopifyVariantId: "43337865330777" }),
      row({ id: 10, sku: "MK10", shopifyVariantId: "43337865625689" }),
    ],
    [
      variant({ shopifyVariantId: "43337865363545", sku: "MK01", shopifyStatus: "archived" }),
      variant({ shopifyVariantId: "43337865330777", sku: "9339", shopifyStatus: "archived" }),
      variant({ shopifyVariantId: "43337865625689", sku: "MK10", inventoryQuantity: 385 }),
    ],
    options,
  );

  assert.deepEqual(plan.archives.map((a) => [a.id, a.reason, a.releaseVariant]).sort(), [[1, "variant_gone", false], [9, "variant_gone", false]]);
  assert.deepEqual(plan.updates.map((u) => [u.id, u.match]), [[10, "variant"]]);
});

test("un doublon créé par une synchro antérieure rend la variante à la ligne d'origine", () => {
  const plan = planCatalogReconcile(
    [
      row({ id: 41, sku: "MK140", shopifyVariantId: "43337867264089" }),
      row({ id: 300, sku: "MK140", shopifyVariantId: "47785317007449" }),
    ],
    [variant({ shopifyVariantId: "47785317007449", sku: "MK140" })],
    options,
  );

  assert.deepEqual(plan.archives.map((a) => [a.id, a.reason, a.releaseVariant]), [[300, "duplicate_sku", true]]);
  assert.deepEqual(plan.updates.map((u) => [u.id, u.match, u.data.shopifyVariantId]), [[41, "sku", "47785317007449"]]);
  assert.equal(plan.creates.length, 0);
});

test("le rattachement par SKU ne vise que le même contact et une ligne non archivée", () => {
  const plan = planCatalogReconcile(
    [
      row({ id: 5, sku: "MK140", shopifyVariantId: "old", contactId: 99 }),
      row({ id: 6, sku: "MK140", shopifyVariantId: "older", shopifyStatus: "archived" }),
    ],
    [variant({ shopifyVariantId: "47785317007449", sku: "MK140" })],
    options,
  );

  assert.equal(plan.updates.length, 0);
  assert.equal(plan.creates.length, 1);
  assert.equal(plan.creates[0].contactId, MAPEI);
});

test("une ligne qui détient déjà une variante active n'est pas volée par un second variant au même SKU", () => {
  const plan = planCatalogReconcile(
    [row({ id: 41, sku: "MK140", shopifyVariantId: "A" })],
    [variant({ shopifyVariantId: "A", sku: "MK140" }), variant({ shopifyVariantId: "B", sku: "MK140" })],
    options,
  );

  assert.deepEqual(plan.updates.map((u) => [u.id, u.match]), [[41, "variant"]]);
  assert.deepEqual(plan.creates.map((c) => c.shopifyVariantId), ["B"]);
});

test("Mapei : un stock Zoho ne remplace jamais le stock Shopify", () => {
  const existing = [row({ id: 41, sku: "MK140", shopifyVariantId: "A", pushedToZoho: true, zohoInventoryQuantity: 3 })];
  const incoming = [variant({ shopifyVariantId: "A", sku: "MK140", inventoryQuantity: 94 })];

  assert.equal(planCatalogReconcile(existing, incoming, options).updates[0].data.inventoryQuantity, 94);
  assert.equal(planCatalogReconcile(existing, incoming, { ...options, shopifyStockAuthority: false }).updates[0].data.inventoryQuantity, 3);
});

test("un catalogue actif vide n'archive rien", () => {
  const plan = planCatalogReconcile([row({ id: 41, sku: "MK140", shopifyVariantId: "A" })], [], options);
  assert.equal(plan.archives.length, 0);
});

test("synchro répétée : index unique respecté, aucun doublon, ids conservés, stock exact", async () => {
  const store = memoryStore([
    row({ id: 1, sku: "MK01", shopifyVariantId: "43337865363545" }),
    row({ id: 10, sku: "MK10", shopifyVariantId: "43337865625689", pushedToZoho: true, zohoItemId: "zoho-mk10" }),
    row({ id: 41, sku: "MK140", shopifyVariantId: "43337867264089", zohoItemId: "zoho-mk140" }),
    row({ id: 300, sku: "MK140", shopifyVariantId: "47785317007449" }),
    row({ id: 42, sku: "MK79", shopifyVariantId: "43337800000079", inventoryQuantity: 12 }),
  ]);
  const shopify = [
    variant({ shopifyVariantId: "43337865363545", sku: "MK01", shopifyStatus: "archived", inventoryQuantity: 42 }),
    variant({ shopifyVariantId: "43337867264089", sku: "MK140", shopifyStatus: "archived", inventoryQuantity: 0 }),
    variant({ shopifyVariantId: "43337800000079", sku: "MK79", shopifyStatus: "archived", inventoryQuantity: 5 }),
    variant({ shopifyVariantId: "43337865625689", sku: "MK10", inventoryQuantity: 385 }),
    variant({ shopifyVariantId: "47785317007449", sku: "MK140", inventoryQuantity: 94 }),
    variant({ shopifyVariantId: "47785640329305", sku: "MK79", inventoryQuantity: 0 }),
  ];
  const integration = { contactId: MAPEI, storeUrl: STORE, platform: "shopify" };

  const first = await syncShopifyCatalog(store, integration, shopify);
  assert.deepEqual(first.errors, []);
  assert.equal(first.created, 0);

  const second = await syncShopifyCatalog(store, integration, shopify);
  assert.deepEqual(second.errors, []);
  assert.equal(second.created, 0);
  assert.equal(second.rematchedBySku, 0);
  assert.equal(second.archived, 0);

  const visible = store.rows.filter((r) => r.shopifyStatus !== "archived");
  assert.deepEqual(visible.map((r) => [r.id, r.sku, r.shopifyVariantId]).sort(), [
    [10, "MK10", "43337865625689"],
    [41, "MK140", "47785317007449"],
    [42, "MK79", "47785640329305"],
  ]);
  assert.equal(visible.reduce((sum, r) => sum + r.inventoryQuantity, 0), 385 + 94 + 0);
  assert.equal(store.rows.find((r) => r.id === 41)?.zohoItemId, "zoho-mk140");
  assert.equal(store.rows.find((r) => r.id === 10)?.pushedToZoho, true);
  assert.equal(store.rows.length, 5, "aucune ligne créée ni supprimée");
});

test("l'ordre d'application libère la variante avant de la réattribuer", async () => {
  const store = memoryStore([
    row({ id: 41, sku: "MK140", shopifyVariantId: "old" }),
    row({ id: 300, sku: "MK140", shopifyVariantId: "new" }),
  ]);
  const plan = planCatalogReconcile(await store.getProductsByContactId(MAPEI), [variant({ shopifyVariantId: "new", sku: "MK140" })], options);
  const result = await applyCatalogPlan(store, MAPEI, plan);

  assert.deepEqual(result.errors, []);
  assert.equal(store.rows.find((r) => r.id === 41)?.shopifyVariantId, "new");
  assert.equal(store.rows.find((r) => r.id === 300)?.shopifyVariantId, null);
  assert.equal(store.rows.find((r) => r.id === 300)?.shopifyStatus, "archived");
});
