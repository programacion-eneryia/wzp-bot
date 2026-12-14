import { redirect } from "next/navigation";
import { getActiveRole } from "@/lib/role";
import Affiliates from "./Affiliates";
import styles from "../admin/admin.module.css";

export default async function AffiliatesPage() {
  const { isAdmin } = await getActiveRole();
  if (!isAdmin) redirect("/dashboard");
  return (
    <div>
      <span className={styles.eyebrow}>Programa de afiliados</span>
      <h1 className={styles.title}>
        Tus <span className="serif">referidos</span>
      </h1>
      <p className={styles.lead}>
        Comparte tu enlace o crea subcuentas: por cada mes que pague una cuenta que hayas traído, recibes tu comisión.
      </p>
      <Affiliates />
    </div>
  );
}
