/**
 * Supprime de la base de l'app les données de test listées par
 * scripts/inventory-test-data.ts (fichier --plan, relu et validé avant).
 *
 * Par défaut : SIMULATION. Compte ce qui serait supprimé, sans rien écrire.
 *
 *   npx tsx scripts/delete-test-data.ts --plan=nettoyage.json
 *
 * Suppression (une transaction ; tout ou rien) :
 *
 *   npx tsx scripts/delete-test-data.ts --plan=nettoyage.json --apply --confirm-host=<hôte affiché>
 *
 * Garde-fous :
 *  - le plan doit avoir été produit sur la même base ;
 *  - une fiche contact qui porte une intégration ou des produits n'est jamais
 *    supprimée (revérifié en direct) ;
 *  - seuls les identifiants du plan sont visés ; jamais de suppression par fiche.
 * Ne touche ni Shopify ni Zoho. Faire d'abord une branche de sauvegarde Neon.
 */
import { readFileSync } from "node:fs";
import { pool } from "../server/db";

type Plan = {
  database: string;
  delete: {
    contacts: number[];
    mapi_reps: string[];
    mapi_rep_credit_log: string[];
    shopify_orders: number[];
    systemd_orders: number[];
    notifications: number[];
    restock_requests: number[];
    form_submissions: number[];
    form_uploads: number[];
    crm_inventory_orders: string[];
  };
};

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);
}

// Ordre : enfants avant parents (mapi_rep_credit_log référence mapi_reps).
const STEPS: Array<{ table: keyof Plan["delete"]; key: string; cast: string }> = [
  { table: "form_uploads", key: "id", cast: "int[]" },
  { table: "form_submissions", key: "id", cast: "int[]" },
  { table: "notifications", key: "id", cast: "int[]" },
  { table: "restock_requests", key: "id", cast: "int[]" },
  { table: "mapi_rep_credit_log", key: "id", cast: "uuid[]" },
  { table: "mapi_reps", key: "id", cast: "uuid[]" },
  { table: "systemd_orders", key: "id", cast: "int[]" },
  { table: "shopify_orders", key: "id", cast: "int[]" },
  { table: "crm_inventory_orders", key: "crm_so_id", cast: "text[]" },
  { table: "contacts", key: "id", cast: "int[]" },
];

async function main() {
  const planPath = arg("plan");
  if (!planPath) throw new Error("Préciser --plan=nettoyage.json");
  const plan = JSON.parse(readFileSync(planPath, "utf8")) as Plan;
  const apply = process.argv.includes("--apply");
  const host = new URL(process.env.DATABASE_URL!).hostname;
  console.log(`Base de données : ${host}`);
  console.log(`Mode            : ${apply ? "SUPPRESSION" : "simulation (aucune écriture)"}`);
  if (plan.database !== host) throw new Error(`Le plan a été produit sur ${plan.database}, pas sur ${host}.`);
  if (apply && arg("confirm-host") !== host) throw new Error(`--apply exige --confirm-host=${host}.`);

  const contactIds = plan.delete.contacts ?? [];
  if (contactIds.length > 0) {
    const { rows } = await pool.query(
      `SELECT c.id FROM contacts c
        WHERE c.id = ANY($1::int[])
          AND (EXISTS (SELECT 1 FROM shopify_integrations i WHERE i.contact_id = c.id)
               OR EXISTS (SELECT 1 FROM products p WHERE p.contact_id = c.id))`,
      [contactIds],
    );
    if (rows.length > 0) throw new Error(`Fiches protégées dans le plan (catalogue ou intégration) : ${rows.map((r) => r.id).join(", ")}. Rien n'a été supprimé.`);
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    let total = 0;
    for (const step of STEPS) {
      const ids = (plan.delete[step.table] ?? []) as unknown[];
      if (ids.length === 0) {
        console.log(`  ${step.table.padEnd(22)} : 0`);
        continue;
      }
      const sql = apply
        ? `DELETE FROM ${step.table} WHERE ${step.key} = ANY($1::${step.cast})`
        : `SELECT count(*)::int AS n FROM ${step.table} WHERE ${step.key} = ANY($1::${step.cast})`;
      const result = await client.query(sql, [ids]);
      const affected = apply ? result.rowCount ?? 0 : result.rows[0].n;
      total += affected;
      const note = affected === ids.length ? "" : `  (${ids.length} dans le plan, ${ids.length - affected} déjà absentes)`;
      console.log(`  ${step.table.padEnd(22)} : ${affected}${note}`);
    }
    if (apply) {
      await client.query("COMMIT");
      console.log(`\nSupprimé : ${total} ligne(s).`);
    } else {
      await client.query("ROLLBACK");
      console.log(`\nSimulation : ${total} ligne(s) seraient supprimées.`);
      console.log(`Pour supprimer : npx tsx scripts/delete-test-data.ts --plan=${planPath} --apply --confirm-host=${host}`);
    }
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

main()
  .then(async () => { await pool.end(); process.exit(0); })
  .catch(async (error) => {
    console.error("Erreur :", error?.message ?? error);
    await pool.end().catch(() => {});
    process.exit(1);
  });
