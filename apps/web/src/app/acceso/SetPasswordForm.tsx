"use client";

import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { type FormEvent, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import styles from "../login/login.module.css";

type Phase = "verifying" | "ready" | "invalid" | "saving" | "done";

export default function SetPasswordForm() {
  const router = useRouter();
  const params = useSearchParams();
  const tokenHash = params.get("token_hash");
  const [phase, setPhase] = useState<Phase>(tokenHash ? "verifying" : "invalid");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Canjea el token de un solo uso por una sesión; después el usuario fija su contraseña.
  useEffect(() => {
    if (!tokenHash) return;
    let cancelled = false;
    const supabase = createClient();
    void supabase.auth
      .verifyOtp({ token_hash: tokenHash, type: "recovery" })
      .then(({ error: err }) => {
        if (cancelled) return;
        setTimeout(() => setPhase(err ? "invalid" : "ready"), 0);
      });
    return () => {
      cancelled = true;
    };
  }, [tokenHash]);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 8) {
      setError("La contraseña debe tener al menos 8 caracteres.");
      return;
    }
    if (password !== confirm) {
      setError("Las contraseñas no coinciden.");
      return;
    }
    setPhase("saving");
    const supabase = createClient();
    const { error: err } = await supabase.auth.updateUser({ password });
    if (err) {
      setError(err.message);
      setPhase("ready");
      return;
    }
    setPhase("done");
    document.cookie = "org_id=; path=/; max-age=0";
    setTimeout(() => {
      router.push("/dashboard");
      router.refresh();
    }, 800);
  }

  if (phase === "verifying") {
    return <p className={styles.sub}>Comprobando el enlace…</p>;
  }
  if (phase === "invalid") {
    return (
      <div className={styles.form}>
        <p className={styles.error}>
          Este enlace no es válido o ha caducado. Pide uno nuevo desde “¿Olvidaste tu contraseña?”.
        </p>
        <p className={styles.foot}>
          <Link href="/recuperar" className={styles.link}>
            Pedir un enlace nuevo
          </Link>
        </p>
      </div>
    );
  }
  if (phase === "done") {
    return <p className={styles.ok}>Contraseña guardada. Entrando…</p>;
  }

  return (
    <form className={styles.form} onSubmit={onSubmit}>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="password">
          Nueva contraseña
        </label>
        <input
          id="password"
          className={styles.input}
          type="password"
          autoComplete="new-password"
          placeholder="Mínimo 8 caracteres"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          required
          minLength={8}
        />
      </div>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="confirm">
          Repite la contraseña
        </label>
        <input
          id="confirm"
          className={styles.input}
          type="password"
          autoComplete="new-password"
          placeholder="••••••••"
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
          required
          minLength={8}
        />
      </div>
      {error && <p className={styles.error}>{error}</p>}
      <button className={styles.submit} type="submit" disabled={phase === "saving"}>
        {phase === "saving" ? "Guardando…" : "Guardar y entrar"}
      </button>
    </form>
  );
}
