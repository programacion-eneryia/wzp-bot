"use client";

import Link from "next/link";
import { type FormEvent, useState } from "react";
import styles from "../login/login.module.css";

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3001";

export default function RecoverForm() {
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function onSubmit(e: FormEvent) {
    e.preventDefault();
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`${API_URL}/api/auth/forgot-password`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email }),
      });
      if (!res.ok) throw new Error(String(res.status));
      setSent(true);
    } catch {
      setError("No se pudo enviar el correo. Inténtalo de nuevo en un minuto.");
    } finally {
      setLoading(false);
    }
  }

  if (sent) {
    return (
      <div className={styles.form}>
        <p className={styles.ok}>
          Si existe una cuenta con <strong>{email}</strong>, en unos minutos recibirás un correo con el enlace.
          Revisa también la carpeta de spam.
        </p>
        <p className={styles.foot}>
          <Link href="/login" className={styles.link}>
            Volver al acceso
          </Link>
        </p>
      </div>
    );
  }

  return (
    <form className={styles.form} onSubmit={onSubmit}>
      <div className={styles.field}>
        <label className={styles.label} htmlFor="email">
          Email
        </label>
        <input
          id="email"
          className={styles.input}
          type="email"
          autoComplete="email"
          placeholder="tu@email.com"
          value={email}
          onChange={(e) => setEmail(e.target.value)}
          required
        />
      </div>
      {error && <p className={styles.error}>{error}</p>}
      <button className={styles.submit} type="submit" disabled={loading}>
        {loading ? "Enviando…" : "Enviarme el enlace"}
      </button>
      <p className={styles.foot} style={{ marginTop: 14 }}>
        <Link href="/login" className={styles.link}>
          Volver al acceso
        </Link>
      </p>
    </form>
  );
}
