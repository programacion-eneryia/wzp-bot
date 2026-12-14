"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import Logo from "@/components/Brand/Logo";
import { createClient } from "@/lib/supabase/client";
import { getTheme, toggleTheme, type Theme } from "@/lib/theme";
import styles from "./sidebar.module.css";

export type NavItem = {
  label: string;
  href: string;
  icon?: string;
  badge?: string;
  /** Visible también en móvil (en móvil solo se usan Chats y CRM). */
  mobile?: boolean;
  /** Punto rojo de alerta (p. ej. un canal desconectado). */
  alert?: boolean;
};
export type NavGroup = { label?: string; items: NavItem[] };

type Props = {
  email: string;
  role: string;
  isPlatformAdmin: boolean;
  isAdmin: boolean;
  onboardingDone: boolean;
  homeHref: string;
  /** Nº de canales desconectados: marca Configuración / Canales con un punto rojo. */
  channelAlerts?: number;
  /** La organización activa es una agencia (muestra "Subcuentas"). */
  isAgency?: boolean;
  /** La organización usa el cobro automático / créditos (muestra "Facturación"). */
  showBilling?: boolean;
  /** La organización tiene programa de afiliados (código) o es agencia: muestra "Afiliados". */
  showAffiliates?: boolean;
};

/** Rutas que viven dentro de "Configuración" (barra lateral propia). */
const SETTINGS_PREFIXES = [
  "/dashboard/channels",
  "/dashboard/integrations",
  "/dashboard/setter",
  "/dashboard/playground",
  "/dashboard/calendar",
];

const SETTINGS_NAV: NavGroup[] = [
  {
    items: [
      { label: "Canales", href: "/dashboard/channels", icon: "◎" },
      { label: "Integraciones", href: "/dashboard/integrations", icon: "⇄" },
      { label: "Base de Conocimiento", href: "/dashboard/setter", icon: "▤" },
      { label: "Probar IA", href: "/dashboard/playground", icon: "▷" },
      { label: "Calendarios", href: "/dashboard/calendar", icon: "▦" },
    ],
  },
];

const ADMIN_NAV: NavGroup[] = [
  {
    label: "Plataforma",
    items: [
      { label: "Subcuentas", href: "/dashboard/admin" },
      { label: "Usuarios", href: "/dashboard/admin?tab=users" },
      { label: "Pagos", href: "/dashboard/admin?tab=billing" },
      { label: "Costes", href: "/dashboard/admin?tab=costs" },
      { label: "Entrenamiento", href: "/dashboard/admin?tab=training" },
      { label: "Logs de errores", href: "/dashboard/admin?tab=errors" },
      { label: "Auditoría", href: "/dashboard/admin?tab=audit" },
    ],
  },
];

function bottomNav(isAdmin: boolean, isAgency: boolean, showBilling: boolean, showAffiliates: boolean): NavItem[] {
  const items: NavItem[] = [];
  // Las agencias tienen su propio menú principal (ver AGENCY_NAV).
  if (isAdmin && !isAgency && showAffiliates) items.push({ label: "Afiliados", href: "/dashboard/afiliados", icon: "⟡" });
  if (isAdmin && !isAgency && showBilling) items.push({ label: "Facturación", href: "/dashboard/facturacion", icon: "◇" });
  if (isAdmin) items.push({ label: "Equipo", href: "/dashboard/team", icon: "☺" });
  if (!isAgency) items.push({ label: "Configuración", href: "/dashboard/channels", icon: "⚙" });
  return items;
}

/**
 * Panel de agencia (acordado 14-dic): sencillo, estilo "panel de administración".
 * La agencia crea y gestiona sus subcuentas y entra en ellas; el CRM, los chats
 * y la configuración del agente viven dentro de cada subcuenta.
 */
const AGENCY_NAV: NavGroup[] = [
  {
    label: "Agencia",
    items: [
      { label: "Subcuentas", href: "/dashboard/subcuentas", icon: "▦" },
      { label: "Afiliados", href: "/dashboard/afiliados", icon: "⟡" },
      { label: "Facturación", href: "/dashboard/facturacion", icon: "◇" },
    ],
  },
];

function mainNav(onboardingDone: boolean): NavGroup[] {
  const top: NavItem[] = [];
  if (!onboardingDone) {
    top.push({ label: "Onboarding", href: "/dashboard/onboarding", icon: "✦", badge: "nuevo" });
  }
  top.push({ label: "Dashboard", href: "/dashboard", icon: "▣" });
  const groups: NavGroup[] = [
    { items: top },
    {
      label: "Zona de trabajo",
      items: [
        { label: "CRM", href: "/dashboard/crm", icon: "▤", mobile: true },
        { label: "Chats", href: "/dashboard/inbox", icon: "◌", mobile: true },
      ],
    },
    {
      label: "Gestión de los agentes",
      items: [
        { label: "Agentes", href: "/dashboard/agents", icon: "◍" },
        { label: "Workflows", href: "/dashboard/workflows", icon: "⤳" },
        { label: "Pipelines y Stages", href: "/dashboard/stages", icon: "⋯" },
        { label: "Etiquetas", href: "/dashboard/tags", icon: "◈" },
        { label: "Archivos", href: "/dashboard/media", icon: "▣" },
      ],
    },
    {
      label: "Análisis",
      items: [{ label: "Estadísticas", href: "/dashboard/stats", icon: "▥" }],
    },
  ];
  return groups;
}

export default function Sidebar({
  email,
  role,
  isPlatformAdmin,
  isAdmin,
  onboardingDone,
  homeHref,
  channelAlerts = 0,
  isAgency = false,
  showBilling = false,
  showAffiliates = false,
}: Props) {
  const pathname = usePathname() ?? "";
  const router = useRouter();
  const inSettings = !isPlatformAdmin && !isAgency && SETTINGS_PREFIXES.some((p) => pathname.startsWith(p));
  const [menuOpen, setMenuOpen] = useState(false);
  const [theme, setTheme] = useState<Theme>("dark");
  const [loggingOut, setLoggingOut] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setTheme(getTheme());
  }, []);

  useEffect(() => {
    if (!menuOpen) return;
    function onDoc(e: MouseEvent) {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    }
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [menuOpen]);

  async function logout() {
    setLoggingOut(true);
    const supabase = createClient();
    await supabase.auth.signOut();
    router.push("/login");
    router.refresh();
  }

  const withAlert = (gs: NavGroup[]): NavGroup[] =>
    channelAlerts > 0
      ? gs.map((g) => ({
          ...g,
          items: g.items.map((it) =>
            it.href === "/dashboard/channels" ? { ...it, alert: true } : it,
          ),
        }))
      : gs;
  const groups = withAlert(
    isPlatformAdmin ? ADMIN_NAV : isAgency ? AGENCY_NAV : inSettings ? SETTINGS_NAV : mainNav(onboardingDone),
  );
  const bottom = (isPlatformAdmin || inSettings ? [] : bottomNav(isAdmin, isAgency, showBilling, showAffiliates)).map((it) =>
    it.href === "/dashboard/channels" && channelAlerts > 0 ? { ...it, alert: true } : it,
  );

  const isActive = (href: string) => {
    const [path, query] = href.split("?");
    if (path === "/dashboard") return pathname === "/dashboard";
    if (!pathname.startsWith(path)) return false;
    if (query && typeof window !== "undefined") {
      return window.location.search.includes(query);
    }
    return true;
  };

  const renderItem = (item: NavItem) => (
    <Link
      key={item.href + item.label}
      href={item.href}
      className={`${styles.item} ${isActive(item.href) ? styles.itemActive : ""} ${
        item.mobile || isPlatformAdmin ? "" : styles.desktopOnly
      }`}
    >
      {item.icon && <span className={styles.icon}>{item.icon}</span>}
      <span className={styles.itemLabel}>{item.label}</span>
      {item.badge && <span className={styles.badge}>{item.badge}</span>}
      {item.alert && (
        <span
          className={styles.alertDot}
          title={channelAlerts === 1 ? "Un canal desconectado" : `${channelAlerts} canales desconectados`}
          aria-label="Canal desconectado"
        />
      )}
    </Link>
  );

  return (
    <aside className={styles.sidebar}>
      <Link href={homeHref} className={styles.brand}>
        <Logo size={30} />
        <span className={styles.brandText}>
          <span className={styles.brandName}>Eneryeter</span>
          <span className={styles.brandSub}>Setter con IA</span>
        </span>
      </Link>

      <nav className={styles.nav}>
        {inSettings && (
          <>
            <Link href="/dashboard/inbox" className={`${styles.backLink} ${styles.mobileOnly}`}>
              ← Volver a Chats
            </Link>
            <Link href="/dashboard" className={`${styles.backLink} ${styles.desktopOnly}`}>
              ← Volver al panel
            </Link>
            <span className={`${styles.sectionTitle} ${styles.desktopOnly}`}>Configuración</span>
          </>
        )}
        {groups.map((group, gi) => (
          <div key={group.label ?? gi} className={styles.group}>
            {group.label && <span className={styles.groupLabel}>{group.label}</span>}
            {group.items.map(renderItem)}
            {!isPlatformAdmin && !isAgency && !inSettings && gi === 0 && <hr className={styles.divider} />}
          </div>
        ))}
      </nav>

      {bottom.length > 0 && <div className={styles.bottomNav}>{bottom.map(renderItem)}</div>}

      <div className={styles.userBox} ref={menuRef}>
        {menuOpen && (
          <div className={styles.menu} role="menu">
            <div className={styles.menuHead}>
              <span className={styles.menuEmail}>{email}</span>
              <span className={styles.menuRole}>{role}</span>
            </div>
            {!isPlatformAdmin && !isAgency && (
              <Link
                href="/dashboard/channels"
                className={`${styles.menuItem} ${styles.desktopOnly}`}
                onClick={() => setMenuOpen(false)}
              >
                <span className={styles.icon}>⚙</span> Configuración
              </Link>
            )}
            <Link
              href="/dashboard/profile"
              className={styles.menuItem}
              onClick={() => setMenuOpen(false)}
            >
              <span className={styles.icon}>☺</span> Mi perfil
            </Link>
            <button
              className={styles.menuItem}
              onClick={() => setTheme(toggleTheme())}
              type="button"
            >
              <span className={styles.icon}>{theme === "light" ? "☾" : "☼"}</span>
              {theme === "light" ? "Modo noche" : "Modo día"}
            </button>
            <button
              className={`${styles.menuItem} ${styles.menuDanger}`}
              onClick={logout}
              disabled={loggingOut}
              type="button"
            >
              <span className={styles.icon}>⎋</span> {loggingOut ? "Saliendo…" : "Cerrar sesión"}
            </button>
          </div>
        )}
        <button
          className={`${styles.userBtn} ${menuOpen ? styles.userBtnOpen : ""}`}
          onClick={() => setMenuOpen((v) => !v)}
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
        >
          <span className={styles.avatar}>{email.slice(0, 1).toUpperCase()}</span>
          <span className={styles.userInfo}>
            <span className={styles.userEmail}>{email}</span>
            <span className={styles.userRole}>{role}</span>
          </span>
          <span className={styles.gear} aria-hidden="true">
            ⚙
          </span>
        </button>
      </div>
    </aside>
  );
}
