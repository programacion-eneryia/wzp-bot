import { Suspense } from "react";
import Logo from "@/components/Brand/Logo";
import SetPasswordForm from "./SetPasswordForm";
import styles from "../login/login.module.css";

/**
 * Página a la que llevan los enlaces de los correos de acceso y de
 * "olvidé mi contraseña": canjea el token y deja al usuario elegir contraseña.
 */
export default function AccesoPage() {
  return (
    <main className={styles.wrap}>
      <div className={styles.glowSpot} aria-hidden />
      <div className={styles.card}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
          <Logo size={34} />
          <span style={{ fontWeight: 800, fontSize: 18, letterSpacing: "-0.02em" }}>Eneryeter</span>
        </div>
        <span className={styles.eyebrow}>Tu acceso</span>
        <h1 className={styles.title}>
          Elige tu <span className="serif">contraseña</span>
        </h1>
        <p className={styles.sub}>Con ella entrarás al panel a partir de ahora.</p>
        <Suspense fallback={null}>
          <SetPasswordForm />
        </Suspense>
      </div>
    </main>
  );
}
