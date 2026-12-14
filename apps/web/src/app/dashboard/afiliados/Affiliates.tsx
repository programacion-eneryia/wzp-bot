"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import styles from "../admin/admin.module.css";
import local from "../facturacion/billing.module.css";

type Summary = {
  code: string;
  url: string;
  commission_eur: number;
  plan_price_eur: number;
  referrals: Array<{
    id: string;
    name: string;
    status: string;
    subscription_status: string | null;
    trial_ends_at: string | null;
    created_at: string;
    is_subaccount: boolean;
    paid_months: number;
  }>;
  commissions: Array<{
    id: string;
    referred_name: string;
    amount: number;
    currency: string;
    status: string;
    period_start: string | null;
    period_end: string | null;
    created_at: string;
    paid_at: string | null;
  }>;
  totals: { pending: number; paid: number; referrals: number; paying: number };
};

const fmtMoney = (n: number, cur = "EUR") => n.toLocaleString("es-ES", { style: "currency", currency: cur });
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("es-ES") : "—");

function referralState(r: Summary["referrals"][number]) {
  if (r.status === "suspended") return r.subscription_status ? "suspendida (impago)" : "pendiente de activar";
  if (r.subscription_status === "active" || r.subscription_status === "trialing") return "pagando";
  if (r.trial_ends_at && new Date(r.trial_ends_at).getTime() > Date.now()) return `en prueba hasta ${fmtDate(r.trial_ends_at)}`;
  return "activa";
}

const COMMISSION_LABEL: Record<string, string> = { pending: "pendiente", paid: "pagada", canceled: "anulada" };

export default function Affiliates() {
  const [data, setData] = useState<Summary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    const t = setTimeout(() => {
      void apiFetch<Summary>("/api/billing/affiliate")
        .then(setData)
        .catch((e: Error) => setError(e.message));
    }, 0);
    return () => clearTimeout(t);
  }, []);

  async function copy() {
    if (!data) return;
    try {
      await navigator.clipboard.writeText(data.url);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* el usuario puede copiarlo a mano */
    }
  }

  if (error && !data) return <p className={styles.error}>{error}</p>;
  if (!data) return <p className={styles.hint}>Cargando…</p>;

  return (
    <div className={styles.wrap}>
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Tu enlace de afiliado</h2>
        <div className={styles.formRow}>
          <input className={styles.input} readOnly value={data.url} onFocus={(e) => e.currentTarget.select()} style={{ flex: 1, minWidth: 320 }} />
          <button className={styles.saveBtn} onClick={() => void copy()}>
            {copied ? "Copiado" : "Copiar enlace"}
          </button>
        </div>
        <span className={styles.hint}>
          Código <strong>{data.code}</strong>. Quien se registre con tu enlace empieza con un periodo de prueba sin tarjeta y, cuando
          pague su plan de {fmtMoney(data.plan_price_eur)}/mes, recibes {fmtMoney(data.commission_eur)} por cada mes pagado. Las subcuentas que
          creas desde «Subcuentas» cuentan igual.
        </span>
      </section>

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Resumen</h2>
        <div className={local.kpis}>
          <div className={local.kpi}>
            <span className={local.kpiLabel}>Referidos</span>
            <span className={local.kpiValue}>{data.totals.referrals}</span>
            <span className={styles.hint}>{data.totals.paying} pagando</span>
          </div>
          <div className={local.kpi}>
            <span className={local.kpiLabel}>Comisión pendiente</span>
            <span className={local.kpiValue}>{fmtMoney(data.totals.pending)}</span>
            <span className={styles.hint}>se liquida desde Eneryeter</span>
          </div>
          <div className={local.kpi}>
            <span className={local.kpiLabel}>Comisión cobrada</span>
            <span className={local.kpiValue}>{fmtMoney(data.totals.paid)}</span>
          </div>
        </div>
      </section>

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Cuentas referidas</h2>
        {data.referrals.length === 0 && <p className={styles.hint}>Todavía nadie se ha registrado con tu enlace.</p>}
        {data.referrals.length > 0 && (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Cuenta</th>
                  <th>Origen</th>
                  <th>Alta</th>
                  <th>Estado</th>
                  <th>Meses pagados</th>
                </tr>
              </thead>
              <tbody>
                {data.referrals.map((r) => (
                  <tr key={r.id}>
                    <td className={styles.itemName}>{r.name}</td>
                    <td>{r.is_subaccount ? "subcuenta" : "enlace"}</td>
                    <td>{fmtDate(r.created_at)}</td>
                    <td>{referralState(r)}</td>
                    <td>{r.paid_months}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Comisiones</h2>
        {data.commissions.length === 0 && <p className={styles.hint}>Aún no hay comisiones: se generan con cada mes pagado por un referido.</p>}
        {data.commissions.length > 0 && (
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Cuenta</th>
                  <th>Periodo</th>
                  <th>Importe</th>
                  <th>Estado</th>
                </tr>
              </thead>
              <tbody>
                {data.commissions.map((c) => (
                  <tr key={c.id}>
                    <td>{fmtDate(c.created_at)}</td>
                    <td className={styles.itemName}>{c.referred_name}</td>
                    <td>
                      {fmtDate(c.period_start)} – {fmtDate(c.period_end)}
                    </td>
                    <td>{fmtMoney(c.amount, c.currency)}</td>
                    <td>
                      <span className={c.status === "paid" ? styles.badge : styles.badgeWarn}>
                        {COMMISSION_LABEL[c.status] ?? c.status}
                        {c.paid_at ? ` · ${fmtDate(c.paid_at)}` : ""}
                      </span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </div>
  );
}
