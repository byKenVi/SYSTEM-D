/**
 * Un produit dont la variante Shopify est archivée n'est plus vendu : il reste
 * en base (commandes et demandes de réapprovisionnement y font référence) mais
 * le portail ne le propose plus.
 */
export function isArchivedCatalogProduct(product: { shopifyStatus?: string | null }): boolean {
  return (product.shopifyStatus ?? "").trim().toLowerCase() === "archived";
}

export function isPortalVisibleProduct(product: { shopifyStatus?: string | null }): boolean {
  return !isArchivedCatalogProduct(product);
}
