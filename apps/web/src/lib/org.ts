/**
 * Cambia la organización activa (cookie `org_id`) y recarga la app en la ruta
 * indicada. Misma cookie que usa el selector de organización del layout.
 */
export function switchOrganization(orgId: string, href = "/dashboard"): void {
  // SameSite=None: también debe guardarse con la app embebida en GHL (iframe).
  const crossSite = location.protocol === "https:" ? "; samesite=none; secure" : "";
  document.cookie = `org_id=${encodeURIComponent(orgId)}; path=/; max-age=31536000${crossSite}`;
  window.location.href = href;
}
