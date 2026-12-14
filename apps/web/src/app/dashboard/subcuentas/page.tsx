import { redirect } from "next/navigation";
import { getActiveRole } from "@/lib/role";
import Subaccounts from "./Subaccounts";
import styles from "../admin/admin.module.css";

export default async function SubaccountsPage() {
  const { isAdmin } = await getActiveRole();
  if (!isAdmin) redirect("/dashboard");
  return (
    <div>
      <span className={styles.eyebrow}>Agencia</span>
      <h1 className={styles.title}>
        Mis <span className="serif">subcuentas</span>
      </h1>
      <p className={styles.lead}>
        Una cuenta por cliente, con su agente, sus canales y sus créditos. Al crearla, su administrador recibe un
        correo con el acceso. Cada subcuenta paga su propio plan y tú cobras la comisión de afiliado por cada mes que
        pague. Con «Entrar» la gestionas como si fueras su administrador.
      </p>
      <Subaccounts />
    </div>
  );
}
