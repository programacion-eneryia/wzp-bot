"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { switchOrganization } from "@/lib/org";
import styles from "../admin/admin.module.css";

type Subaccount = {
  id: string;
  name: string;
  slug: string;
  status: string;
  billing_mode: string;
  subscription_status: string | null;
  trial_ends_at: string | null;
  created_at: string;
  credit_balance: number;
  monthly_credit_grant: number;
  members: number;
  channels: number;
  conversations_30d: number;
  ai_cost_month_usd: number;
  admin_email: string | null;
};

const credits = (n: number) => Math.round(n * 100).toLocaleString("es-ES");
const fmtDate = (iso: string) => new Date(iso).toLocaleDateString("es-ES");

type Plan = "trial" | "paid";

function statusBadge(s: Subaccount) {
  if (s.status === "suspended") {
    return s.subscription_status
      ? { cls: "badgeWarn", label: "suspendida (impago)" }
      : { cls: "badgeWarn", label: "pendiente de activar" };
  }
  if (s.billing_mode === "legacy") return { cls: "badge", label: "activa" };
  if (s.subscription_status === "active" || s.subscription_status === "trialing") return { cls: "badge", label: "activa · pagando" };
  if (s.trial_ends_at && new Date(s.trial_ends_at).getTime() > Date.now()) {
    return { cls: "badge", label: `en prueba hasta ${fmtDate(s.trial_ends_at)}` };
  }
  return { cls: "badge", label: "activa" };
}

export default function Subaccounts() {
  const [rows, setRows] = useState<Subaccount[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [adminName, setAdminName] = useState("");
  const [plan, setPlan] = useState<Plan>("trial");
  const [created, setCreated] = useState<string | null>(null);

  const load = useCallback(async () => {
    setRows(await apiFetch<Subaccount[]>("/api/agency/subaccounts"));
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void load().catch((e: Error) => setError(e.message)), 0);
    return () => clearTimeout(t);
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
    } finally {
      setBusy(false);
    }
  }

  function create() {
    if (!name.trim() || !email.trim()) {
      setError("Nombre de la subcuenta y correo del administrador son obligatorios");
      return;
    }
    void run(async () => {
      await apiFetch("/api/agency/subaccounts", {
        method: "POST",
        body: JSON.stringify({ name, admin_email: email, admin_name: adminName || undefined, plan }),
      });
      setCreated(
        plan === "trial"
          ? `Subcuenta "${name}" creada en modo prueba. ${email} recibirá un correo para crear su contraseña y entrar.`
          : `Subcuenta "${name}" creada. ${email} recibirá un correo para crear su contraseña; podrá usarla en cuanto active su suscripción.`,
      );
      setName("");
      setEmail("");
      setAdminName("");
    });
  }

  function enter(id: string) {
    switchOrganization(id, "/dashboard");
  }

  function remove(s: Subaccount) {
    if (
      !confirm(
        `¿Dar de baja "${s.name}"?\n\nLa cuenta quedará suspendida (el agente deja de responder) y dejará de aparecer en tus subcuentas. No se borran sus datos y dejarás de cobrar comisión por ella.\n\nEsta acción no se puede deshacer desde aquí.`,
      )
    )
      return;
    void run(() => apiFetch(`/api/agency/subaccounts/${s.id}`, { method: "DELETE" }));
  }

  return (
    <div className={styles.wrap}>
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Nueva subcuenta</h2>
        <div className={styles.formRow}>
          <input
            className={styles.input}
            placeholder="Nombre del cliente / negocio"
            value={name}
            onChange={(e) => setName(e.target.value)}
          />
          <input
            className={styles.input}
            type="email"
            placeholder="Correo del administrador"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
          />
          <input
            className={styles.input}
            placeholder="Nombre de la persona (opcional)"
            value={adminName}
            onChange={(e) => setAdminName(e.target.value)}
          />
          <select className={styles.input} value={plan} onChange={(e) => setPlan(e.target.value as Plan)}>
            <option value="trial">Periodo de prueba (sin tarjeta)</option>
            <option value="paid">De pago (activa al pagar)</option>
          </select>
          <button className={styles.saveBtn} disabled={busy} onClick={create}>
            Crear y enviar acceso
          </button>
        </div>
        <span className={styles.hint}>
          Cada subcuenta paga su propio plan y tú recibes la comisión de afiliado por cada mes que pague (ver Afiliados).
          En modo prueba entra sin tarjeta durante unos días con créditos limitados; después debe activar su suscripción.
          Si el correo ya tiene usuario en la plataforma, se le da acceso como administrador de la nueva subcuenta.
        </span>
        {created && <p className={styles.hint} style={{ color: "#34d399" }}>{created}</p>}
        {error && <p className={styles.error}>{error}</p>}
      </section>

      {rows && rows.length === 0 && <p className={styles.hint}>Todavía no tienes subcuentas.</p>}
      {rows && rows.length > 0 && (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th>Subcuenta</th>
                <th>Administrador</th>
                <th>Canales</th>
                <th>Chats (30 d)</th>
                <th>Créditos</th>
                <th>Estado</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {rows.map((s) => (
                <tr key={s.id}>
                  <td className={styles.itemName}>{s.name}</td>
                  <td>{s.admin_email ?? "—"}</td>
                  <td>{s.channels}</td>
                  <td>{s.conversations_30d}</td>
                  <td>
                    {credits(s.credit_balance)}
                    {s.monthly_credit_grant > 0 && (
                      <span className={styles.hint}> / {credits(s.monthly_credit_grant)}</span>
                    )}
                  </td>
                  <td>
                    {(() => {
                      const b = statusBadge(s);
                      return <span className={b.cls === "badgeWarn" ? styles.badgeWarn : styles.badge}>{b.label}</span>;
                    })()}
                  </td>
                  <td>
                    <div className={styles.subRow}>
                      <button className={styles.linkBtn} onClick={() => enter(s.id)}>
                        Entrar
                      </button>
                      <button className={styles.linkBtn} disabled={busy} onClick={() => remove(s)}>
                        Dar de baja
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
