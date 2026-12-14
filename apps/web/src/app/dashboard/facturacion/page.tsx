import { Suspense } from "react";
import { redirect } from "next/navigation";
import { getActiveRole } from "@/lib/role";
import Billing from "./Billing";
import styles from "../admin/admin.module.css";

export default async function BillingPage() {
  const { isAdmin } = await getActiveRole();
  if (!isAdmin) redirect("/dashboard");
  return (
    <div>
      <span className={styles.eyebrow}>Facturación</span>
      <h1 className={styles.title}>
        Plan, pagos y <span className="serif">créditos</span>
      </h1>
      <p className={styles.lead}>
        Tu suscripción, los créditos de IA que te quedan este mes y el historial de pagos.
      </p>
      <Suspense fallback={null}>
        <Billing />
      </Suspense>
    </div>
  );
}
