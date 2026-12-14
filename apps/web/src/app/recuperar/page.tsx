import Logo from "@/components/Brand/Logo";
import RecoverForm from "./RecoverForm";
import styles from "../login/login.module.css";

export default function RecoverPage() {
  return (
    <main className={styles.wrap}>
      <div className={styles.glowSpot} aria-hidden />
      <div className={styles.card}>
        <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 14 }}>
          <Logo size={34} />
          <span style={{ fontWeight: 800, fontSize: 18, letterSpacing: "-0.02em" }}>Eneryeter</span>
        </div>
        <span className={styles.eyebrow}>Recuperar acceso</span>
        <h1 className={styles.title}>
          ¿Olvidaste tu <span className="serif">contraseña</span>?
        </h1>
        <p className={styles.sub}>Te enviamos un enlace para elegir una nueva.</p>
        <RecoverForm />
      </div>
    </main>
  );
}
