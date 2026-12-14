import { headers } from "next/headers";
import { SignInSettings } from "@/components/settings/sign-in-settings";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db/client";
import { getSetting } from "@/server/db/queries/settings";
import { listPasskeys } from "@/server/auth/passkeys";
import { SESSION_TTL_SECONDS } from "@/server/auth/session";

export const dynamic = "force-dynamic";

/** Settings → Sign-in: passkeys on this site (add, rename, remove) and how long a session lasts. */
export default async function SignInSettingsPage() {
  const h = await headers();
  const host = (h.get("x-forwarded-host") ?? h.get("host") ?? "").split(":")[0];
  const [passkeys, tz] = await Promise.all([listPasskeys(getDb()), getSetting("timezone", getConfig().timezone)]);
  return (
    <SignInSettings
      tz={tz}
      sessionDays={Math.round(SESSION_TTL_SECONDS / 86_400)}
      passkeys={passkeys.map((p) => ({ ...p, otherSite: !!host && p.rpId !== host }))}
    />
  );
}
