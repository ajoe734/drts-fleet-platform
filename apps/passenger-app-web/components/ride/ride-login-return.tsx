"use client";

import { useRouter } from "next/navigation";
import { loginPath, type AuthReturnTarget } from "../../lib/auth/return-path";
import { usePassengerAuth } from "../../lib/i18n";
import { P5Btn } from "../p5-ui";

export function RideLoginReturn({ target }: { target: AuthReturnTarget }) {
  const router = useRouter();
  const { t } = usePassengerAuth();
  return (
    <P5Btn kind="primary" onClick={() => router.push(loginPath(target))}>
      {t("accountDeletionGoLogin")}
    </P5Btn>
  );
}
