import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import Sidebar from "@/components/Sidebar/Sidebar";
import OrgSwitcher from "@/components/OrgSwitcher/OrgSwitcher";
import ImpersonationBanner from "@/components/ImpersonationBanner/ImpersonationBanner";
import MobileGate from "@/components/MobileGate/MobileGate";
import ChannelAlerts, { type ChannelAlert } from "@/components/ChannelAlerts/ChannelAlerts";
import SuspendedGate from "@/components/SuspendedGate/SuspendedGate";
import { createClient } from "@/lib/supabase/server";
import styles from "./dashboard.module.css";

type OrgInfo = { name: string; slug: string; plan: string } | null;

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const supabase = await createClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    redirect("/login");
  }

  const { data: profile } = await supabase
    .from("profiles")
    .select("is_platform_admin")
    .eq("id", user.id)
    .maybeSingle();
  const isPlatformAdmin = Boolean(profile?.is_platform_admin);

  // Todas las organizaciones del usuario (multi-org).
  const { data: memRows } = await supabase
    .from("memberships")
    .select("organization_id, role, organizations(name, slug, plan)")
    .eq("user_id", user.id);

  const memberships = (memRows ?? []).map((m) => {
    const o = m.organizations as unknown as OrgInfo;
    return {
      organization_id: m.organization_id as string,
      role: m.role as string,
      name: o?.name ?? "Org",
      plan: o?.plan ?? "free",
      slug: o?.slug ?? "",
    };
  });

  // Modo agencia: los admins de una agencia también entran en sus subcuentas.
  const agencyIds = memberships.filter((m) => m.role === "admin").map((m) => m.organization_id);
  if (agencyIds.length > 0) {
    const { data: children } = await supabase
      .from("organizations")
      .select("id, name, slug, plan")
      .in("parent_organization_id", agencyIds);
    for (const c of children ?? []) {
      if (memberships.some((m) => m.organization_id === c.id)) continue;
      memberships.push({
        organization_id: c.id as string,
        role: "admin",
        name: (c.name as string) ?? "Subcuenta",
        plan: (c.plan as string) ?? "setter",
        slug: (c.slug as string) ?? "",
      });
    }
  }

  const cookieOrg = (await cookies()).get("org_id")?.value ?? null;
  const active =
    memberships.find((m) => m.organization_id === cookieOrg) ?? memberships[0] ?? null;
  const role = active?.role ?? (isPlatformAdmin ? "platform" : "—");
  const org: OrgInfo = active ? { name: active.name, slug: active.slug, plan: active.plan } : null;

  // Onboarding: solo para organizaciones nuevas (las existentes ya lo tienen
  // marcado como completado en la migración 0025). Aprovechamos la consulta
  // para saber el tipo (agencia) y el modo de cobro de la organización activa.
  let onboardingDone = true;
  let isAgency = false;
  let billingMode = "legacy";
  let suspended = false;
  let neverSubscribed = false;
  let showAffiliates = false;
  if (active) {
    const { data: orgRow } = await supabase
      .from("organizations")
      .select("onboarding_completed_at, kind, billing_mode, status, stripe_subscription_id, affiliate_code")
      .eq("id", active.organization_id)
      .maybeSingle();
    if (!isPlatformAdmin) onboardingDone = Boolean(orgRow?.onboarding_completed_at);
    isAgency = orgRow?.kind === "agency";
    billingMode = (orgRow?.billing_mode as string | null) ?? "legacy";
    suspended = !isPlatformAdmin && orgRow?.status === "suspended";
    neverSubscribed = !orgRow?.stripe_subscription_id;
    showAffiliates = isAgency || Boolean(orgRow?.affiliate_code);
  }

  const homeHref = isPlatformAdmin ? "/dashboard/admin" : isAgency ? "/dashboard/subcuentas" : "/dashboard";

  // Canales que estuvieron conectados y se han caído: alerta global + punto
  // rojo en la barra lateral. Solo de la organización activa.
  let channelAlerts: ChannelAlert[] = [];
  if (active) {
    const { data: down } = await supabase
      .from("channels")
      .select(
        "id, provider, status, display_name, last_error, status_changed_at, unipile_account_id, transport, metadata",
      )
      .eq("organization_id", active.organization_id)
      .in("status", ["error", "disconnected"])
      .not("connected_at", "is", null)
      .order("status_changed_at", { ascending: false });
    channelAlerts = (down ?? [])
      .filter((c) => {
        const meta = (c.metadata ?? {}) as { disconnected_by_user?: boolean };
        return !(c.status === "disconnected" && meta.disconnected_by_user);
      })
      .map((c) => ({
        id: c.id as string,
        provider: c.provider as ChannelAlert["provider"],
        status: c.status as ChannelAlert["status"],
        display_name: (c.display_name as string | null) ?? null,
        last_error: (c.last_error as string | null) ?? null,
        since: c.status_changed_at as string,
        can_reconnect: Boolean(c.unipile_account_id) && c.transport === "unipile",
      }));
  }

  return (
    <div className={styles.shell} data-app-shell>
      <Sidebar
        email={user.email ?? ""}
        role={role}
        isPlatformAdmin={isPlatformAdmin}
        isAdmin={role === "admin"}
        onboardingDone={onboardingDone}
        homeHref={homeHref}
        channelAlerts={channelAlerts.length}
        isAgency={isAgency}
        showBilling={billingMode !== "legacy"}
        showAffiliates={showAffiliates}
      />

      <div className={styles.main}>
        <header className={styles.topbar}>
          <div>
            <span className={styles.orgName}>{org?.name ?? "Sin organización"}</span>
            {org && <span className={styles.orgPlan}>{org.plan}</span>}
          </div>
          <OrgSwitcher
            memberships={memberships.map((m) => ({
              organization_id: m.organization_id,
              name: m.name,
              role: m.role,
            }))}
            activeId={active?.organization_id ?? null}
          />
        </header>
        <div className={styles.content}>
          <ImpersonationBanner />
          <ChannelAlerts initial={channelAlerts} isAdmin={role === "admin"} />
          <SuspendedGate
            suspended={suspended}
            neverSubscribed={neverSubscribed}
            billingMode={billingMode}
            isAdmin={role === "admin"}
            orgName={org?.name ?? "tu cuenta"}
          >
            <MobileGate enabled={!isPlatformAdmin && !isAgency}>{children}</MobileGate>
          </SuspendedGate>
        </div>
      </div>
    </div>
  );
}
