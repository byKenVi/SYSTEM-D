/**
 * Inventaire EN LECTURE SEULE des données de test encore visibles en production.
 * Rien n'est écrit, ni en base ni ailleurs.
 *
 * Les personnes visées sont passées en arguments (aucun courriel dans le code) :
 *
 *   npx tsx scripts/inventory-test-data.ts \
 *     --email=a@example.com --email=b@example.com \
 *     --name="Kevin TECHMA" --name="Simon Bibeau" \
 *     --shopify-customer=10041519374425 --shopify-customer=9563011416153 \
 *     --shopify-order=7472182362201 ... \
 *     --out=nettoyage.json
 *
 * Le fichier --out liste les identifiants candidats, table par table. Le
 * relire et retirer ce qui doit rester avant toute suppression. Les fiches
 * contact qui portent une intégration Shopify ou des produits sont PROTÉGÉES :
 * elles ne sont jamais proposées, et rien n'est sélectionné par leur id.
 */
import { writeFileSync } from "node:fs";
import { pool } from "../server/db";

function args(name: string): string[] {
  const prefix = `--${name}=`;
  return process.argv.filter((value) => value.startsWith(prefix)).map((value) => value.slice(prefix.length).trim()).filter(Boolean);
}

const emails = args("email").map((value) => value.toLowerCase());
const names = args("name");
const customerIds = args("shopify-customer");
const customerGids = customerIds.map((id) => `gid://shopify/Customer/${id}`);
const orderIds = args("shopify-order");
const out = args("out")[0];
const namePatterns = names.map((value) => `%${value.replace(/[%_]/g, "")}%`);

async function rows<T = any>(text: string, values: unknown[]): Promise<T[]> {
  return (await pool.query(text, values)).rows as T[];
}

function show(title: string, list: any[], format: (row: any) => string) {
  console.log(`\n${title} : ${list.length}`);
  for (const row of list) console.log(`  ${format(row)}`);
}

const money = (cents: number | null) => cents == null ? "—" : `${(cents / 100).toFixed(2)} $`;
const day = (value: Date | string | null) => value ? new Date(value).toISOString().slice(0, 10) : "—";

async function main() {
  if (emails.length + names.length + customerIds.length + orderIds.length === 0) {
    throw new Error("Préciser au moins un --email, --name, --shopify-customer ou --shopify-order.");
  }
  console.log(`Base de données : ${new URL(process.env.DATABASE_URL!).hostname}`);
  console.log("Mode            : LECTURE SEULE");

  // Fiches contact correspondantes ; protégées si elles portent le catalogue.
  const contacts = await rows(
    `SELECT c.id, c.name, c.email, c.company_name, c.status, c.user_id,
            (SELECT count(*)::int FROM shopify_integrations i WHERE i.contact_id = c.id) AS integrations,
            (SELECT count(*)::int FROM products p WHERE p.contact_id = c.id) AS products,
            (SELECT count(*)::int FROM systemd_orders o WHERE o.contact_id = c.id) AS orders
       FROM contacts c
      WHERE lower(c.email) = ANY($1) OR c.name ILIKE ANY($2)
      ORDER BY c.id`,
    [emails, namePatterns],
  );
  const protectedContacts = contacts.filter((c) => c.integrations > 0 || c.products > 0);
  const testContacts = contacts.filter((c) => !protectedContacts.includes(c));
  const testContactIds = testContacts.map((c) => c.id);
  show("Fiches contact correspondantes", contacts, (c) =>
    `#${c.id} ${c.name} <${c.email}> ${c.company_name ?? ""} — ${c.integrations} intégration(s), ${c.products} produit(s), ${c.orders} commande(s) Système D${protectedContacts.includes(c) ? "  ⚠ PROTÉGÉE (porte le catalogue) : jamais supprimée" : "  → candidate"}`);

  const users = await rows(
    `SELECT id, email, first_name, last_name FROM users
      WHERE lower(email) = ANY($1) OR concat_ws(' ', first_name, last_name) ILIKE ANY($2)`,
    [emails, namePatterns],
  );
  show("Comptes de connexion (users) — affichés pour information, jamais supprimés", users, (u) =>
    `${u.id} ${u.first_name ?? ""} ${u.last_name ?? ""} <${u.email}>`);

  const reps = await rows(
    `SELECT id, shopify_customer_gid, email, first_name, last_name, status, current_balance
       FROM mapi_reps
      WHERE shopify_customer_gid = ANY($1) OR lower(email) = ANY($2) OR concat_ws(' ', first_name, last_name) ILIKE ANY($3)`,
    [customerGids, emails, namePatterns],
  );
  const repIds = reps.map((r) => r.id);
  const repGids = [...new Set([...customerGids, ...reps.map((r) => r.shopify_customer_gid)])];
  show("Reps Mapei (mapi_reps)", reps, (r) =>
    `${r.id} ${r.first_name ?? ""} ${r.last_name ?? ""} <${r.email}> ${r.shopify_customer_gid} — ${r.status}, solde ${r.current_balance ?? "—"}`);

  const creditLog = await rows(
    `SELECT id, rep_id, action, amount, reason, created_at FROM mapi_rep_credit_log
      WHERE rep_id = ANY($1::uuid[]) OR shopify_customer_gid = ANY($2) ORDER BY created_at`,
    [repIds, repGids],
  );
  show("Journal de crédit des reps (mapi_rep_credit_log)", creditLog, (l) =>
    `${l.id} ${day(l.created_at)} ${l.action} ${l.amount} $ — ${l.reason ?? ""}`);

  const shopifyOrders = await rows(
    `SELECT id, shopify_order_id, name, email, customer_first_name, customer_last_name, total_price, shopify_created_at,
            zoho_books_sales_order_id, zoho_books_sales_order_number, zoho_crm_deal_id, zoho_project_id
       FROM shopify_orders
      WHERE shopify_order_id = ANY($1) OR lower(email) = ANY($2)
         OR concat_ws(' ', customer_first_name, customer_last_name) ILIKE ANY($3)
      ORDER BY shopify_created_at`,
    [orderIds, emails, namePatterns],
  );
  show("Commandes Shopify en cache (shopify_orders)", shopifyOrders, (o) =>
    `#${o.id} ${o.name} (${o.shopify_order_id}) ${day(o.shopify_created_at)} ${o.customer_first_name ?? ""} ${o.customer_last_name ?? ""} ${o.total_price} $ — Books ${o.zoho_books_sales_order_number ?? o.zoho_books_sales_order_id ?? "—"}, CRM ${o.zoho_crm_deal_id ?? "—"}, projet ${o.zoho_project_id ?? "—"}`);

  const systemdOrders = await rows(
    `SELECT id, contact_id, payment_method, status, amount, shopify_order_name, shopify_order_id, shopify_customer_gid, created_at,
            zoho_books_sales_order_id, zoho_books_sales_order_number, zoho_crm_deal_id, zoho_project_id, line_items
       FROM systemd_orders
      WHERE shopify_customer_gid = ANY($1) OR shopify_order_id = ANY($2) OR contact_id = ANY($3::int[])
      ORDER BY id`,
    [repGids, orderIds, testContactIds],
  );
  show("Commandes Système D (systemd_orders)", systemdOrders, (o) =>
    `#${o.id} ${day(o.created_at)} contact ${o.contact_id} ${o.payment_method} ${o.status} ${money(o.amount)} Shopify ${o.shopify_order_name ?? "—"} — Books ${o.zoho_books_sales_order_number ?? o.zoho_books_sales_order_id ?? "—"}, CRM ${o.zoho_crm_deal_id ?? "—"}, projet ${o.zoho_project_id ?? "—"} — ${(o.line_items ?? []).map((l: any) => `${l.quantity}× ${l.sku ?? l.name}`).join(", ")}`);
  const systemdIds = systemdOrders.map((o) => String(o.id));

  const notifications = await rows(
    `SELECT id, contact_id, type, title, created_at FROM notifications
      WHERE contact_id = ANY($1::int[])
         OR metadata->>'systemdOrderId' = ANY($2)
         OR metadata->>'shopifyOrderId' = ANY($3)
      ORDER BY id`,
    [testContactIds, systemdIds, orderIds],
  );
  show("Notifications", notifications, (n) => `#${n.id} ${day(n.created_at)} contact ${n.contact_id} ${n.type} — ${n.title}`);

  const restock = await rows(
    `SELECT id, contact_id, product_id, requested_quantity, status, created_at FROM restock_requests
      WHERE contact_id = ANY($1::int[]) ORDER BY id`,
    [testContactIds],
  );
  show("Demandes de réapprovisionnement", restock, (r) => `#${r.id} ${day(r.created_at)} contact ${r.contact_id} produit ${r.product_id} × ${r.requested_quantity} ${r.status}`);

  const forms = await rows(
    `SELECT id, form_number, form_type, contact_id, submitted_by_name, status, zoho_sales_order_number, zoho_project_id, created_at
       FROM form_submissions
      WHERE contact_id = ANY($1::int[]) OR submitted_by_name ILIKE ANY($2) ORDER BY id`,
    [testContactIds, namePatterns],
  );
  const formIds = forms.map((f) => f.id);
  show("Formulaires (form_submissions)", forms, (f) =>
    `#${f.id} ${f.form_number} ${f.form_type} ${day(f.created_at)} contact ${f.contact_id} par ${f.submitted_by_name ?? "—"} ${f.status} — Zoho ${f.zoho_sales_order_number ?? "—"}, projet ${f.zoho_project_id ?? "—"}`);
  const uploads = await rows(`SELECT id, form_submission_id, file_name FROM form_uploads WHERE form_submission_id = ANY($1::int[])`, [formIds]);
  show("Pièces jointes des formulaires", uploads, (u) => `#${u.id} formulaire ${u.form_submission_id} ${u.file_name}`);

  const crmInventory = await rows(
    `SELECT crm_so_id, crm_so_number, label, inventory_so_number, picklist_number, stage, buyer_name, buyer_email
       FROM crm_inventory_orders
      WHERE lower(buyer_email) = ANY($1) OR buyer_name ILIKE ANY($2)`,
    [emails, namePatterns],
  );
  show("Commandes CRM → Inventory (crm_inventory_orders)", crmInventory, (c) =>
    `CRM ${c.crm_so_number ?? c.crm_so_id} « ${c.label ?? ""} » → Inventory ${c.inventory_so_number ?? "—"}, prélèvement ${c.picklist_number ?? "—"}, ${c.stage}, ${c.buyer_name ?? ""}`);

  // Objets externes liés (pour Shopify et Zoho, traités à part).
  const books = new Set<string>();
  const crmDeals = new Set<string>();
  const projects = new Set<string>();
  for (const o of [...shopifyOrders, ...systemdOrders]) {
    if (o.zoho_books_sales_order_number || o.zoho_books_sales_order_id) books.add(o.zoho_books_sales_order_number ?? o.zoho_books_sales_order_id);
    if (o.zoho_crm_deal_id) crmDeals.add(o.zoho_crm_deal_id);
    if (o.zoho_project_id) projects.add(o.zoho_project_id);
  }
  for (const f of forms) {
    if (f.zoho_sales_order_number) books.add(f.zoho_sales_order_number);
    if (f.zoho_project_id) projects.add(f.zoho_project_id);
  }
  console.log("\nObjets Zoho liés (à traiter dans Zoho, pas par ce script) :");
  console.log(`  Bons de commande Books : ${[...books].join(", ") || "aucun"}`);
  console.log(`  Affaires CRM           : ${[...crmDeals].join(", ") || "aucune"}`);
  console.log(`  Projets                : ${[...projects].join(", ") || "aucun"}`);
  console.log(`  CRM → Inventory        : ${crmInventory.map((c) => `${c.crm_so_number ?? c.crm_so_id} / ${c.inventory_so_number ?? "—"}`).join(", ") || "aucune"}`);

  if (out) {
    const plan = {
      generatedAt: new Date().toISOString(),
      database: new URL(process.env.DATABASE_URL!).hostname,
      protectedContactIds: protectedContacts.map((c) => c.id),
      delete: {
        contacts: testContacts.map((c) => c.id),
        mapi_reps: repIds,
        mapi_rep_credit_log: creditLog.map((l) => l.id),
        shopify_orders: shopifyOrders.map((o) => o.id),
        systemd_orders: systemdOrders.map((o) => o.id),
        notifications: notifications.map((n) => n.id),
        restock_requests: restock.map((r) => r.id),
        form_submissions: formIds,
        form_uploads: uploads.map((u) => u.id),
        crm_inventory_orders: crmInventory.map((c) => c.crm_so_id),
      },
      zoho: { booksSalesOrders: [...books], crmDeals: [...crmDeals], projects: [...projects], crmInventory: crmInventory.map((c) => ({ crm: c.crm_so_number ?? c.crm_so_id, inventory: c.inventory_so_number })) },
    };
    writeFileSync(out, JSON.stringify(plan, null, 2));
    console.log(`\nCandidats écrits dans ${out} (rien n'est supprimé).`);
  }
}

main()
  .then(async () => { await pool.end(); process.exit(0); })
  .catch(async (error) => {
    console.error("Erreur :", error?.message ?? error);
    await pool.end().catch(() => {});
    process.exit(1);
  });
