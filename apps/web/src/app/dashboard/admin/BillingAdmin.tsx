"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import styles from "./admin.module.css";

type OrgLite = {
  id: string;
  name: string;
  status: string;
  kind?: "client" | "agency";
  billing_mode?: "legacy" | "stripe" | "agency_child";
  parent_organization_id?: string | null;
  trial_ends_at?: string | null;
  credit_balance?: number;
  affiliate_code?: string | null;
};

type Settings = {
  plan_price_eur: number;
  affiliate_commission_eur: number;
  credit_markup: number;
  monthly_credit_usd: number;
  trial_credit_usd: number;
  low_credit_threshold_pct: number;
  trial_days: number;
  past_due_grace_days: number;
};

type Invitation = {
  id: string;
  email: string | null;
  kind: "client" | "agency";
  organization_name: string | null;
  affiliate_code: string | null;
  expires_at: string;
  used_at: string | null;
  created_at: string;
  url: string;
};

type Commission = {
  id: string;
  affiliate_organization_id: string;
  referred_organization_id: string;
  affiliate_name: string;
  referred_name: string;
  amount: number;
  currency: string;
  status: string;
  period_start: string | null;
  period_end: string | null;
  created_at: string;
  paid_at: string | null;
};

type OrgBilling = {
  mode: "live" | "mock";
  billing_mode: string;
  subscription_status: string | null;
  has_subscription: boolean;
};

const SETTING_LABEL: Record<keyof Settings, string> = {
  plan_price_eur: "Precio del plan (€/mes por cuenta)",
  affiliate_commission_eur: "Comisión afiliado (€ por mes pagado de un referido)",
  credit_markup: "Margen sobre coste IA (×)",
  monthly_credit_usd: "Créditos incluidos al mes ($ facturables)",
  trial_credit_usd: "Créditos de la prueba ($ facturables)",
  low_credit_threshold_pct: "Aviso de créditos bajos (% restante)",
  trial_days: "Días de prueba",
  past_due_grace_days: "Días de gracia tras impago",
};

const MODE_LABEL = { legacy: "Manual (legacy)", stripe: "Automático (Stripe)", agency_child: "Subcuenta de agencia" };
const credits = (n: number) => Math.round(n * 100).toLocaleString("es-ES");

/**
 * Bloque del panel de plataforma para el cobro automático: parámetros,
 * modo de cobro de cada organización, créditos e invitaciones de registro.
 */
export default function BillingAdmin({ orgs, reloadOrgs }: { orgs: OrgLite[]; reloadOrgs: () => Promise<void> }) {
  const [settings, setSettings] = useState<Settings | null>(null);
  const [draft, setDraft] = useState<Partial<Settings>>({});
  const [invites, setInvites] = useState<Invitation[]>([]);
  const [commissions, setCommissions] = useState<Commission[]>([]);
  const [mode, setMode] = useState<"live" | "mock" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [invEmail, setInvEmail] = useState("");
  const [invKind, setInvKind] = useState<"client" | "agency">("client");
  const [invOrg, setInvOrg] = useState("");
  const [invCode, setInvCode] = useState("");
  const [invSend, setInvSend] = useState(true);
  const [lastUrl, setLastUrl] = useState<string | null>(null);

  const load = useCallback(async () => {
    const [s, i, c] = await Promise.all([
      apiFetch<Settings>("/api/admin/billing/settings"),
      apiFetch<Invitation[]>("/api/admin/invitations"),
      apiFetch<Commission[]>("/api/admin/affiliate-commissions"),
    ]);
    setSettings(s);
    setInvites(i);
    setCommissions(c);
    if (orgs[0]) {
      apiFetch<OrgBilling>(`/api/admin/organizations/${orgs[0].id}/billing`)
        .then((b) => setMode(b.mode))
        .catch(() => undefined);
    }
  }, [orgs]);

  useEffect(() => {
    const t = setTimeout(() => void load().catch((e: Error) => setError(e.message)), 0);
    return () => clearTimeout(t);
  }, [load]);

  async function run(fn: () => Promise<unknown>, after?: () => Promise<void>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await (after ? after() : load());
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
    }
  }

  function saveSettings() {
    void run(() => apiFetch("/api/admin/billing/settings", { method: "PATCH", body: JSON.stringify(draft) }), async () => {
      setDraft({});
      await load();
    });
  }

  function setMode_(o: OrgLite, billing_mode: string) {
    const warn =
      billing_mode !== "legacy" && o.billing_mode === "legacy"
        ? `Pasar "${o.name}" a cobro automático: a partir de ahora se le descontará el consumo de IA y con saldo 0 el agente se pausa. ¿Continuar?`
        : null;
    if (warn && !confirm(warn)) return;
    void run(
      () => apiFetch(`/api/admin/organizations/${o.id}/billing-mode`, { method: "PATCH", body: JSON.stringify({ billing_mode }) }),
      reloadOrgs,
    );
  }

  function setKind(o: OrgLite, kind: string) {
    void run(
      () => apiFetch(`/api/admin/organizations/${o.id}/billing-mode`, { method: "PATCH", body: JSON.stringify({ kind }) }),
      reloadOrgs,
    );
  }

  function setParent(o: OrgLite, parent: string) {
    void run(
      () =>
        apiFetch(`/api/admin/organizations/${o.id}/billing-mode`, {
          method: "PATCH",
          body: JSON.stringify({ parent_organization_id: parent || null, ...(parent ? { billing_mode: "agency_child" } : {}) }),
        }),
      reloadOrgs,
    );
  }

  function setAffiliate(o: OrgLite) {
    const code = prompt(`Código de afiliado para ${o.name} (vacío = quitar):`, o.affiliate_code ?? "");
    if (code == null) return;
    void run(
      () =>
        apiFetch(`/api/admin/organizations/${o.id}/billing-mode`, {
          method: "PATCH",
          body: JSON.stringify({ affiliate_code: code.trim() || null }),
        }),
      reloadOrgs,
    );
  }

  function adjustCredits(o: OrgLite) {
    const v = prompt(`Créditos a añadir a ${o.name} (negativo para quitar). 100 créditos = 1 $ facturable:`, "1000");
    if (!v) return;
    const delta = Number(v) / 100;
    if (!Number.isFinite(delta) || delta === 0) return;
    const note = prompt("Motivo (queda en el historial):", "Ajuste manual") ?? "Ajuste manual";
    void run(
      () => apiFetch(`/api/admin/organizations/${o.id}/credits`, { method: "POST", body: JSON.stringify({ delta, note }) }),
      reloadOrgs,
    );
  }

  function simulate(o: OrgLite, event: "renewal" | "payment_failed") {
    void run(
      () => apiFetch("/api/admin/billing/simulate", { method: "POST", body: JSON.stringify({ organization_id: o.id, event }) }),
      reloadOrgs,
    );
  }

  function createInvite() {
    void run(
      async () => {
        const inv = await apiFetch<Invitation>("/api/admin/invitations", {
          method: "POST",
          body: JSON.stringify({
            email: invEmail || undefined,
            kind: invKind,
            organization_name: invOrg || undefined,
            affiliate_code: invCode || undefined,
            send_email: invSend && Boolean(invEmail),
          }),
        });
        setLastUrl(inv.url);
        setInvEmail("");
        setInvOrg("");
        setInvCode("");
      },
    );
  }

  function revoke(i: Invitation) {
    if (!confirm("¿Anular esta invitación?")) return;
    void run(() => apiFetch(`/api/admin/invitations/${i.id}`, { method: "DELETE" }));
  }

  const agencies = orgs.filter((o) => o.kind === "agency");
  const byId = new Map(orgs.map((o) => [o.id, o]));

  return (
    <>
      {error && <p className={styles.error}>{error}</p>}

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>
          Cobro automático{" "}
          {mode && (
            <span className={mode === "mock" ? styles.badgeWarn : styles.badge}>
              {mode === "mock" ? "Stripe simulado" : "Stripe real"}
            </span>
          )}
        </h2>
        <span className={styles.hint}>
          Las cuentas en modo <strong>manual (legacy)</strong> no entran en el cobro automático ni en los créditos: son
          las que ya existían. Solo las cuentas nuevas (por invitación o subcuentas de agencia) usan Stripe. Cambiar una
          cuenta de modo es una acción explícita desde aquí.
        </span>
        {settings && (
          <div className={styles.formRow} style={{ marginTop: 12 }}>
            {(Object.keys(SETTING_LABEL) as (keyof Settings)[]).map((k) => (
              <label key={k} className={styles.hint} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {SETTING_LABEL[k]}
                <input
                  className={styles.input}
                  type="number"
                  step="any"
                  value={draft[k] ?? settings[k]}
                  onChange={(e) => setDraft({ ...draft, [k]: Number(e.target.value) })}
                  style={{ width: 150 }}
                />
              </label>
            ))}
            <button className={styles.saveBtn} disabled={busy || Object.keys(draft).length === 0} onClick={saveSettings}>
              Guardar parámetros
            </button>
          </div>
        )}
      </section>

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Modo de cobro por organización</h2>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Organización</th>
                <th>Tipo</th>
                <th>Cobro</th>
                <th>Agencia</th>
                <th>Créditos</th>
                <th>Prueba hasta</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {orgs.map((o) => (
                <tr key={o.id}>
                  <td className={styles.itemName}>
                    {o.name}
                    {o.affiliate_code && <span className={styles.hint}> · afiliado {o.affiliate_code}</span>}
                  </td>
                  <td>
                    <select className={styles.input} value={o.kind ?? "client"} disabled={busy} onChange={(e) => setKind(o, e.target.value)}>
                      <option value="client">Cliente</option>
                      <option value="agency">Agencia</option>
                    </select>
                  </td>
                  <td>
                    <select
                      className={styles.input}
                      value={o.billing_mode ?? "legacy"}
                      disabled={busy}
                      onChange={(e) => setMode_(o, e.target.value)}
                    >
                      {Object.entries(MODE_LABEL).map(([v, l]) => (
                        <option key={v} value={v}>
                          {l}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>
                    <select
                      className={styles.input}
                      value={o.parent_organization_id ?? ""}
                      disabled={busy || o.kind === "agency"}
                      onChange={(e) => setParent(o, e.target.value)}
                    >
                      <option value="">—</option>
                      {agencies
                        .filter((a) => a.id !== o.id)
                        .map((a) => (
                          <option key={a.id} value={a.id}>
                            {a.name}
                          </option>
                        ))}
                    </select>
                  </td>
                  <td>{o.billing_mode && o.billing_mode !== "legacy" ? credits(o.credit_balance ?? 0) : "—"}</td>
                  <td>{o.trial_ends_at ? new Date(o.trial_ends_at).toLocaleDateString("es-ES") : "—"}</td>
                  <td>
                    <div className={styles.subRow}>
                      <button className={styles.linkBtn} disabled={busy} onClick={() => adjustCredits(o)}>
                        Créditos
                      </button>
                      <button className={styles.linkBtn} disabled={busy} onClick={() => setAffiliate(o)}>
                        Afiliado
                      </button>
                      {mode === "mock" && o.billing_mode === "stripe" && (
                        <>
                          <button className={styles.linkBtn} disabled={busy} onClick={() => simulate(o, "renewal")}>
                            Simular cobro
                          </button>
                          <button className={styles.linkBtn} disabled={busy} onClick={() => simulate(o, "payment_failed")}>
                            Simular impago
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Invitaciones de registro</h2>
        <span className={styles.hint}>
          Nadie puede registrarse sin invitación. Genera un enlace (y envíalo por correo si indicas el email). Al
          registrarse, la cuenta nace en cobro automático con prueba y tarjeta obligatoria.
        </span>
        <div className={styles.formRow} style={{ marginTop: 10 }}>
          <input className={styles.input} placeholder="email (opcional)" value={invEmail} onChange={(e) => setInvEmail(e.target.value)} />
          <select className={styles.input} value={invKind} onChange={(e) => setInvKind(e.target.value as "client" | "agency")}>
            <option value="client">Cliente</option>
            <option value="agency">Agencia</option>
          </select>
          <input className={styles.input} placeholder="nombre de la empresa (opcional)" value={invOrg} onChange={(e) => setInvOrg(e.target.value)} />
          <input className={styles.input} placeholder="código afiliado (opcional)" value={invCode} onChange={(e) => setInvCode(e.target.value)} />
          <label className={styles.hint} style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input type="checkbox" checked={invSend} onChange={(e) => setInvSend(e.target.checked)} /> enviar por correo
          </label>
          <button className={styles.saveBtn} disabled={busy} onClick={createInvite}>
            Crear invitación
          </button>
        </div>
        {lastUrl && (
          <p className={styles.hint} style={{ wordBreak: "break-all" }}>
            Enlace: <code>{lastUrl}</code>{" "}
            <button className={styles.linkBtn} onClick={() => void navigator.clipboard.writeText(lastUrl)}>
              copiar
            </button>
          </p>
        )}
        {invites.length > 0 && (
          <ul className={styles.list} style={{ marginTop: 10 }}>
            {invites.map((i) => (
              <li key={i.id} className={styles.item}>
                <div className={styles.itemInfo}>
                  <span className={styles.itemName}>
                    {i.email ?? "(cualquier correo)"} · {i.kind === "agency" ? "agencia" : "cliente"}
                    {i.organization_name ? ` · ${i.organization_name}` : ""}
                  </span>
                  <span className={styles.hint}>
                    {i.used_at
                      ? `Usada el ${new Date(i.used_at).toLocaleDateString("es-ES")}`
                      : `Caduca el ${new Date(i.expires_at).toLocaleDateString("es-ES")}`}
                    {i.affiliate_code ? ` · afiliado ${i.affiliate_code}` : ""}
                  </span>
                </div>
                <div className={styles.actions}>
                  {!i.used_at && (
                    <>
                      <button className={styles.ghostBtn} onClick={() => void navigator.clipboard.writeText(i.url)}>
                        Copiar enlace
                      </button>
                      <button className={styles.dangerBtn} disabled={busy} onClick={() => revoke(i)}>
                        Anular
                      </button>
                    </>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Comisiones de afiliados</h2>
        <span className={styles.hint}>
          Se genera una comisión por cada mes pagado de una cuenta referida (por enlace o subcuenta de agencia). Aquí se
          marcan como pagadas cuando se liquidan.
        </span>
        {commissions.length === 0 && <p className={styles.hint}>Todavía no hay comisiones.</p>}
        {commissions.length > 0 && (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Afiliado</th>
                  <th>Cuenta que paga</th>
                  <th>Periodo</th>
                  <th>Importe</th>
                  <th>Estado</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {commissions.map((c) => (
                  <tr key={c.id}>
                    <td>{new Date(c.created_at).toLocaleDateString("es-ES")}</td>
                    <td className={styles.itemName}>{c.affiliate_name}</td>
                    <td>{c.referred_name}</td>
                    <td>
                      {c.period_start ? new Date(c.period_start).toLocaleDateString("es-ES") : "—"} –{" "}
                      {c.period_end ? new Date(c.period_end).toLocaleDateString("es-ES") : "—"}
                    </td>
                    <td>{c.amount.toLocaleString("es-ES", { style: "currency", currency: c.currency })}</td>
                    <td>
                      <span className={c.status === "paid" ? styles.badge : styles.badgeWarn}>
                        {c.status === "paid" ? "pagada" : c.status === "canceled" ? "anulada" : "pendiente"}
                      </span>
                    </td>
                    <td>
                      {c.status === "pending" && (
                        <button
                          className={styles.linkBtn}
                          disabled={busy}
                          onClick={() =>
                            void run(() =>
                              apiFetch(`/api/admin/affiliate-commissions/${c.id}`, {
                                method: "PATCH",
                                body: JSON.stringify({ status: "paid" }),
                              }),
                            )
                          }
                        >
                          Marcar pagada
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {agencies.length > 0 && (
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>Agencias y subcuentas</h2>
          <ul className={styles.list}>
            {agencies.map((a) => {
              const kids = orgs.filter((o) => o.parent_organization_id === a.id);
              return (
                <li key={a.id} className={styles.item}>
                  <div className={styles.itemInfo}>
                    <span className={styles.itemName}>{a.name}</span>
                    <span className={styles.hint}>
                      {kids.length} subcuenta{kids.length === 1 ? "" : "s"}
                      {kids.length > 0 && `: ${kids.map((k) => byId.get(k.id)?.name ?? k.name).join(", ")}`}
                    </span>
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );
}
