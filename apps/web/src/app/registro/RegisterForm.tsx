"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import styles from "../login/login.module.css";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

type Peek = {
  kind: "client" | "agency";
  email: string | null;
  organization_name: string | null;
  trial_days: number;
  plan_price_eur: number;
  /** Alta por enlace de afiliado. */
  affiliate_name?: string;
  trial_credits?: number;
};

export default function RegisterForm() {
  const router = useRouter();
  const params = useSearchParams();
  const token = params.get("token") ?? "";
  const ref = params.get("ref") ?? "";
  const [peek, setPeek] = useState<Peek | null>(null);
  const [invalid, setInvalid] = useState<string | null>(token || ref ? null : "Falta el enlace de invitación.");
  const [email, setEmail] = useState("");
  const [fullName, setFullName] = useState("");
  const [orgName, setOrgName] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!token && !ref) return;
    let cancelled = false;
    const url = token
      ? `${API_URL}/api/public/invitations/${encodeURIComponent(token)}`
      : `${API_URL}/api/public/affiliates/${encodeURIComponent(ref)}`;
    fetch(url)
      .then(async (res) => {
        const body = (await res.json().catch(() => null)) as (Partial<Peek> & { message?: string }) | null;
        if (cancelled) return;
        if (!res.ok || !body) {
          setTimeout(() => setInvalid(body?.message ?? "Este enlace no es válido o ha caducado."), 0);
          return;
        }
        setTimeout(() => {
          setPeek({
            kind: body.kind ?? "client",
            email: body.email ?? null,
            organization_name: body.organization_name ?? null,
            trial_days: body.trial_days ?? 14,
            plan_price_eur: body.plan_price_eur ?? 450,
            affiliate_name: body.affiliate_name,
            trial_credits: body.trial_credits,
          });
          if (body.email) setEmail(body.email);
          if (body.organization_name) setOrgName(body.organization_name);
        }, 0);
      })
      .catch(() => {
        if (!cancelled) setTimeout(() => setInvalid("No se pudo comprobar el enlace."), 0);
      });
    return () => {
      cancelled = true;
    };
  }, [token, ref]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError("La contraseña debe tener al menos 8 caracteres.");
      return;
    }
    setLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/public/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          token: token || undefined,
          ref: ref || undefined,
          email,
          password,
          full_name: fullName || undefined,
          organization_name: orgName,
        }),
      });
      const body = (await res.json().catch(() => null)) as { organization_id?: string; message?: string } | null;
      if (!res.ok) throw new Error(body?.message ?? "No se pudo crear la cuenta");

      const supabase = createClient();
      const { error: signInError } = await supabase.auth.signInWithPassword({ email, password });
      if (signInError) throw new Error("Cuenta creada, pero no se pudo iniciar sesión. Entra desde la página de acceso.");
      if (body?.organization_id) {
        document.cookie = `org_id=${encodeURIComponent(body.organization_id)}; path=/; max-age=31536000`;
      }
      router.push(ref ? "/dashboard" : "/dashboard/facturacion");
      router.refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Error");
      setLoading(false);
    }
  }

  if (invalid) {
    return (
      <div className={styles.form}>
        <p className={styles.error}>{invalid}</p>
        <p className={styles.foot}>
          <Link href="/login" className={styles.link}>
            Ir al acceso
          </Link>
        </p>
      </div>
    );
  }
  if (!peek) return <p className={styles.sub}>Comprobando el enlace…</p>;

  return (
    <form className={styles.form} onSubmit={onSubmit}>
      {peek.affiliate_name ? (
        <p className={styles.sub}>
          Invitación de <strong>{peek.affiliate_name}</strong>. Empiezas con {peek.trial_days} días de prueba sin tarjeta
          {peek.trial_credits ? ` y ${peek.trial_credits.toLocaleString("es-ES")} créditos de IA` : ""}. Después, {peek.plan_price_eur} €/mes.
        </p>
      ) : (
        <p className={styles.sub}>
          {peek.kind === "agency" ? "Cuenta de agencia" : "Cuenta"} con {peek.trial_days} días de prueba. Después,{" "}
          {peek.plan_price_eur} €/mes. Se pide tarjeta, pero no se cobra nada hasta terminar la prueba.
        </p>
      )}
      <div className={styles.field}>
        <label className={styles.label} htmlFor="org">
          {peek.kind === "agency" ? "Nombre de la agencia" : "Nombre de tu empresa"}
        </label>
        <input id="org" className={styles.input} value={orgName} onChange={(e) => setOrgName(e.target.value)} required minLength={2} />
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="name">
          Tu nombre
        </label>
        <input id="name" className={styles.input} value={fullName} onChange={(e) => setFullName(e.target.value)} autoComplete="name" />
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="email">
          Email
        </label>
        <input
          id="email"
          className={styles.input}
          type="email"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
          readOnly={Boolean(peek.email)}
          autoComplete="email"
        />
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="password">
          Contraseña
        </label>
        <input
          id="password"
          className={styles.input}
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          minLength={8}
          autoComplete="new-password"
          placeholder="Mínimo 8 caracteres"
        />
      </div>
      {error && <p className={styles.error}>{error}</p>}
      <button className={styles.submit} type="submit" disabled={loading}>
        {loading ? "Creando la cuenta…" : "Crear cuenta y continuar"}
      </button>
      <p className={styles.foot}>
        ¿Ya tienes cuenta?{" "}
        <Link href="/login" className={styles.link}>
          Entra aquí
        </Link>
      </p>
    </form>
  );
}
