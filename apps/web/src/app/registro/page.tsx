import { Suspense } from "react";
import Logo from "@/components/Brand/Logo";
import RegisterForm from "./RegisterForm";
import styles from "../login/login.module.css";

/** Alta por invitación (/registro?token=…) o por enlace de afiliado (/registro?ref=CODIGO). */
export default function RegisterPage() {
  return (
    <main className={styles.wrap}>
      <div className={styles.glowSpot} aria-hidden />
      <div className={styles.card}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
          <Logo size={34} />
          <span style={{ fontWeight: 800, fontSize: 18, letterSpacing: "-0.02em" }}>Eneryeter</span>
        </div>
        <span className={styles.eyebrow}>Crear cuenta</span>
        <h1 className={styles.title}>
          Empieza tu <span className="serif">prueba</span>
        </h1>
        <Suspense fallback={null}>
          <RegisterForm />
        </Suspense>
      </div>
    </main>
  );
}
