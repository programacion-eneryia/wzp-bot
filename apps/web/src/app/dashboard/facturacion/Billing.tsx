"use client";

import { useCallback, useEffect, useState } from "react";
import { useSearchParams } from "next/navigation";
import { apiFetch } from "@/lib/api";
import styles from "../admin/admin.module.css";
import local from "./billing.module.css";

export type BillingStatus = {
  mode: "live" | "mock";
  billing_mode: "legacy" | "stripe" | "agency_child";
  kind: "client" | "agency";
  status: string;
  subscription_status: string | null;
  trial_ends_at: string | null;
  next_charge_at: string | null;
  has_subscription: boolean;
  quantity: number;
  subaccounts: number;
  trial_active: boolean;
  plan_price_eur: number;
  paid_by: { id: string; name: string } | null;
  credits: {
    metered: boolean;
    balance: number;
    monthlyGrant: number;
    remainingPct: number | null;
    usedThisMonthUsd: number;
    usedThisMonthBillable: number;
    markup: number;
  };
  payments: Array<{
    id: string;
    amount: number;
    currency: string;
    kind: string;
    status: string;
    period_start: string | null;
    period_end: string | null;
    invoice_url: string | null;
    created_at: string;
  }>;
};

type LedgerRow = {
  id: string;
  delta: number;
  balance_after: number;
  reason: string;
  ref_type: string | null;
  note: string | null;
  created_at: string;
};

/** 1 crédito = 0,01 unidades de saldo. */
export const toCredits = (balance: number) => Math.round(balance * 100);
const fmtCredits = (balance: number) => toCredits(balance).toLocaleString("es-ES");
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString("es-ES") : "—");
const fmtMoney = (n: number, cur = "EUR") =>
  n.toLocaleString("es-ES", { style: "currency", currency: cur, maximumFractionDigits: 2 });

const SUB_LABEL: Record<string, string> = {
  trialing: "En periodo de prueba",
  active: "Activa",
  past_due: "Pago pendiente",
  unpaid: "Impagada",
  canceled: "Cancelada",
  incomplete: "Pendiente de completar",
};
const REASON_LABEL: Record<string, string> = {
  grant: "Créditos del plan",
  trial: "Créditos de prueba",
  usage: "Consumo de IA",
  topup: "Recarga",
  adjustment: "Ajuste",
};
const TOPUP_OPTIONS = [25, 50, 100, 250];

export default function Billing() {
  const params = useSearchParams();
  const [data, setData] = useState<BillingStatus | null>(null);
  const [ledger, setLedger] = useState<LedgerRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [topup, setTopup] = useState(50);
  const [flash, setFlash] = useState<string | null>(null);
  const [now] = useState(() => Date.now());

  const load = useCallback(async () => {
    const [s, l] = await Promise.all([
      apiFetch<BillingStatus>("/api/billing/status"),
      apiFetch<LedgerRow[]>("/api/billing/ledger"),
    ]);
    setData(s);
    setLedger(l);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => void load().catch((e: Error) => setError(e.message)), 0);
    return () => clearTimeout(t);
  }, [load]);

  useEffect(() => {
    const c = params.get("checkout");
    const t = params.get("topup");
    const msg =
      c === "ok"
        ? "Suscripción activada. Puede tardar unos segundos en reflejarse."
        : t === "ok"
          ? "Recarga realizada. Los créditos aparecerán en unos segundos."
          : null;
    if (msg) {
      setTimeout(() => setFlash(msg), 0);
      // Refresca para recoger lo que haya dejado el webhook.
      const id = setTimeout(() => void load().catch(() => undefined), 3000);
      return () => clearTimeout(id);
    }
  }, [params, load]);

  async function go(path: string, body?: unknown) {
    setBusy(true);
    setError(null);
    try {
      const { url } = await apiFetch<{ url: string }>(path, {
        method: "POST",
        body: body ? JSON.stringify(body) : undefined,
      });
      window.location.href = url;
    } catch (e) {
      setError(e instanceof Error ? e.message : "Error");
      setBusy(false);
    }
  }

  if (error && !data) return <p className={styles.error}>{error}</p>;
  if (!data) return <p className={styles.hint}>Cargando…</p>;

  const c = data.credits;
  const paysItself = data.billing_mode === "stripe";
  const trialDaysLeft = data.trial_ends_at
    ? Math.max(0, Math.ceil((new Date(data.trial_ends_at).getTime() - now) / 86_400_000))
    : null;

  return (
    <div className={styles.wrap}>
      {flash && <p className={local.flash}>{flash}</p>}
      {error && <p className={styles.error}>{error}</p>}
      {data.mode === "mock" && (
        <p className={local.mock}>
          Pasarela de pago en modo de pruebas: no se realiza ningún cobro real.
        </p>
      )}

      {/* --- Suscripción --- */}
      <section className={styles.card}>
        <h2 className={styles.cardTitle}>Suscripción</h2>
        {data.billing_mode === "legacy" && (
          <p className={styles.hint}>
            La facturación de esta cuenta se gestiona directamente con el equipo de Eneryeter.
          </p>
        )}
        {data.billing_mode === "agency_child" && (
          <p className={styles.hint}>
            Esta cuenta forma parte de la agencia <strong>{data.paid_by?.name ?? "—"}</strong>, que gestiona la suscripción.
          </p>
        )}
        {paysItself && (
          <>
            <div className={local.kpis}>
              <div className={local.kpi}>
                <span className={local.kpiLabel}>Plan</span>
                <span className={local.kpiValue}>{fmtMoney(data.plan_price_eur)}/mes</span>
                {data.kind === "agency" && (
                  <span className={styles.hint}>
                    Tu cuenta de agencia. Cada una de tus {data.subaccounts} subcuenta{data.subaccounts === 1 ? "" : "s"} paga su propio plan y tú cobras comisión por ellas.
                  </span>
                )}
              </div>
              <div className={local.kpi}>
                <span className={local.kpiLabel}>Estado</span>
                <span className={local.kpiValue}>
                  {data.subscription_status
                    ? (SUB_LABEL[data.subscription_status] ?? data.subscription_status)
                    : data.trial_active
                      ? "En periodo de prueba"
                      : data.status === "suspended" && data.trial_ends_at
                        ? "Prueba finalizada"
                        : "Sin activar"}
                </span>
                {!data.subscription_status && data.trial_active && trialDaysLeft !== null && (
                  <span className={styles.hint}>
                    {trialDaysLeft} día{trialDaysLeft === 1 ? "" : "s"} de prueba restantes (sin tarjeta). Activa la suscripción
                    para seguir después del {fmtDate(data.trial_ends_at)}.
                  </span>
                )}
                {!data.subscription_status && !data.trial_active && data.status === "suspended" && data.trial_ends_at && (
                  <span className={styles.hint}>Activa la suscripción para volver a usar la cuenta.</span>
                )}
                {data.subscription_status === "trialing" && trialDaysLeft !== null && (
                  <span className={styles.hint}>
                    {trialDaysLeft} día{trialDaysLeft === 1 ? "" : "s"} de prueba restantes · primer cobro el {fmtDate(data.trial_ends_at)}
                  </span>
                )}
                {data.subscription_status === "active" && (
                  <span className={styles.hint}>Próximo cobro: {fmtDate(data.next_charge_at)}</span>
                )}
              </div>
            </div>
            <div className={styles.actions} style={{ marginTop: 12 }}>
              {!data.has_subscription || data.subscription_status === "canceled" ? (
                <button className={styles.saveBtn} disabled={busy} onClick={() => void go("/api/billing/checkout")}>
                  Activar suscripción
                </button>
              ) : (
                <button className={styles.ghostBtn} disabled={busy} onClick={() => void go("/api/billing/portal")}>
                  Gestionar pago y facturas
                </button>
              )}
            </div>
          </>
        )}
      </section>

      {/* --- Créditos --- */}
      {c.metered && (
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>Créditos de IA</h2>
          <div className={local.kpis}>
            <div className={local.kpi}>
              <span className={local.kpiLabel}>Saldo</span>
              <span className={local.kpiValue}>{fmtCredits(c.balance)} créditos</span>
              {c.monthlyGrant > 0 && (
                <span className={styles.hint}>de {fmtCredits(c.monthlyGrant)} incluidos este periodo</span>
              )}
            </div>
            <div className={local.kpi}>
              <span className={local.kpiLabel}>Consumido este mes</span>
              <span className={local.kpiValue}>{fmtCredits(c.usedThisMonthBillable)} créditos</span>
            </div>
          </div>
          {c.remainingPct !== null && (
            <div className={local.bar} aria-label={`${c.remainingPct}% restante`}>
              <div
                className={`${local.barFill} ${c.remainingPct <= 20 ? local.barLow : ""}`}
                style={{ width: `${c.remainingPct}%` }}
              />
            </div>
          )}
          {c.balance <= 0 && (
            <p className={styles.error}>
              Sin créditos: el agente ha dejado de responder. Recarga para que vuelva a contestar al instante.
            </p>
          )}
          <p className={styles.hint}>
            Cada respuesta del agente consume créditos según el coste real de la IA. Los créditos incluidos se
            renuevan con cada mensualidad; las recargas no caducan.
          </p>
          <div className={styles.formRow} style={{ marginTop: 10 }}>
            <select className={styles.input} value={topup} onChange={(e) => setTopup(Number(e.target.value))}>
              {TOPUP_OPTIONS.map((v) => (
                <option key={v} value={v}>
                  {fmtMoney(v)} → {toCredits(v).toLocaleString("es-ES")} créditos
                </option>
              ))}
            </select>
            <button
              className={styles.saveBtn}
              disabled={busy}
              onClick={() => void go("/api/billing/topup", { amount_eur: topup })}
            >
              Recargar créditos
            </button>
          </div>
        </section>
      )}

      {/* --- Pagos --- */}
      {data.payments.length > 0 && (
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>Pagos</h2>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Concepto</th>
                  <th>Periodo</th>
                  <th>Importe</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>
                {data.payments.map((p) => (
                  <tr key={p.id}>
                    <td>{fmtDate(p.created_at)}</td>
                    <td>{p.kind === "subscription" ? "Suscripción" : p.kind === "topup" ? "Recarga de créditos" : "Pago"}</td>
                    <td>{p.period_start ? `${fmtDate(p.period_start)} – ${fmtDate(p.period_end)}` : "—"}</td>
                    <td>{fmtMoney(p.amount, p.currency)}</td>
                    <td>
                      {p.invoice_url && (
                        <a href={p.invoice_url} target="_blank" rel="noreferrer" className={styles.linkBtn}>
                          Factura
                        </a>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* --- Movimientos de créditos --- */}
      {c.metered && ledger.length > 0 && (
        <section className={styles.card}>
          <h2 className={styles.cardTitle}>Movimientos de créditos</h2>
          <div className={styles.tableWrap}>
            <table className={styles.table}>
              <thead>
                <tr>
                  <th>Fecha</th>
                  <th>Concepto</th>
                  <th>Créditos</th>
                  <th>Saldo</th>
                </tr>
              </thead>
              <tbody>
                {ledger.map((r) => (
                  <tr key={r.id}>
                    <td>{new Date(r.created_at).toLocaleString("es-ES")}</td>
                    <td>{REASON_LABEL[r.reason] ?? r.reason}{r.note ? ` · ${r.note}` : ""}</td>
                    <td className={r.delta < 0 ? local.neg : local.pos}>
                      {r.delta > 0 ? "+" : ""}
                      {toCredits(r.delta).toLocaleString("es-ES")}
                    </td>
                    <td>{fmtCredits(r.balance_after)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
