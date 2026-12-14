import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { createClient } from "@/lib/supabase/server";
import Dashboard from "./Dashboard";

export default async function DashboardHome() {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) redirect("/login");

  const { data: profile } = await supabase
    .from("profiles")
    .select("full_name, is_platform_admin")
    .eq("id", user.id)
    .maybeSingle();

  if (profile?.is_platform_admin) redirect("/dashboard/admin");

  // Organización activa (misma lógica que el layout).
  const { data: memRows } = await supabase
    .from("memberships")
    .select("organization_id")
    .eq("user_id", user.id);
  const cookieOrg = (await cookies()).get("org_id")?.value ?? null;
  // La cookie puede apuntar a una subcuenta de agencia (sin membresía propia):
  // RLS ya limita la consulta a las organizaciones a las que el usuario accede.
  const candidates = [cookieOrg, memRows?.[0]?.organization_id ?? null].filter((v): v is string => Boolean(v));

  // Agencias: su panel es "Mis subcuentas". Primera vez en una organización
  // nueva (cliente) → tour de onboarding.
  for (const orgId of candidates) {
    const { data: org } = await supabase
      .from("organizations")
      .select("onboarding_completed_at, kind")
      .eq("id", orgId)
      .maybeSingle();
    if (!org) continue;
    if (org.kind === "agency") redirect("/dashboard/subcuentas");
    if (!org.onboarding_completed_at) redirect("/dashboard/onboarding");
    break;
  }

  const firstName = (profile?.full_name ?? "").trim().split(/\s+/)[0] || null;

  return <Dashboard firstName={firstName} />;
}
