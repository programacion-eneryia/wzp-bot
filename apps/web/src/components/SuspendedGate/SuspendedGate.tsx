"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import styles from "./SuspendedGate.module.css";

type Props = {
  /** Estado de la organización activa. */
  suspended: boolean;
  /** Nunca ha activado la suscripción (alta nueva) vs. impago/suspensión. */
  neverSubscribed: boolean;
  billingMode: string;
  isAdmin: boolean;
  orgName: string;
  children: React.ReactNode;
};

/**
 * Si la organización está suspendida, bloquea todo el panel salvo Facturación
 * (donde el admin puede activar la suscripción o regularizar el pago).
 */
export default function SuspendedGate({ suspended, neverSubscribed, billingMode, isAdmin, orgName, children }: Props) {
  const pathname = usePathname() ?? "";
  if (!suspended || pathname.startsWith("/dashboard/facturacion")) return <>{children}</>;

  const selfService = billingMode === "stripe" && isAdmin;
  return (
    <div className={styles.wrap}>
      <div className={styles.card}>
        <span className={styles.eyebrow}>{neverSubscribed ? "Un último paso" : "Cuenta pausada"}</span>
        <h1 className={styles.title}>
          {neverSubscribed ? (
            <>
              Activa <span className="serif">{orgName}</span>
            </>
          ) : (
            <>
              <span className="serif">{orgName}</span> está pausada
            </>
          )}
        </h1>
        <p className={styles.text}>
          {neverSubscribed
            ? "Para empezar necesitas activar la suscripción. Añades una tarjeta, no se cobra nada durante la prueba y puedes cancelar cuando quieras."
            : selfService
              ? "No hemos podido cobrar la suscripción o se ha cancelado. Regulariza el pago para volver a usar el panel y que el agente siga respondiendo."
              : billingMode === "agency_child"
                ? "La agencia que gestiona esta cuenta tiene el pago pendiente. Contacta con ella para reactivarla."
                : "Contacta con soporte para reactivar la cuenta."}
        </p>
        {selfService && (
          <Link href="/dashboard/facturacion" className={styles.btn}>
            {neverSubscribed ? "Activar suscripción" : "Ir a facturación"}
          </Link>
        )}
      </div>
    </div>
  );
}
