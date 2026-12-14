"use client";

import { useEffect, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Fingerprint, Plus } from "lucide-react";
import { browserSupportsWebAuthn, startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { fmtDateTime } from "@/lib/format";
import { removePasskeyAction, renamePasskeyAction } from "@/app/(app)/settings/sign-in/actions";

type Passkey = { id: string; name: string; createdAt: number; lastUsedAt: number | null; otherSite: boolean };

/** A sensible default name for the device you're adding from. */
function deviceName() {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android phone";
  if (/Macintosh/.test(ua)) return "Mac";
  if (/Windows/.test(ua)) return "Windows PC";
  return "This device";
}

export function SignInSettings({
  passkeys,
  tz,
  sessionDays,
}: {
  passkeys: Passkey[];
  tz: string;
  sessionDays: number;
}) {
  const router = useRouter();
  const [supported, setSupported] = useState(true);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ id: string; name: string } | null>(null);
  useEffect(() => {
    setSupported(browserSupportsWebAuthn());
    setName(deviceName());
  }, []);

  /** A fresh sign-in with a passkey you already have (adding another needs one). */
  const confirmItsYou = async () => {
    const o = await fetch("/api/auth/passkey/options", { method: "POST" });
    const optionsJSON = await o.json().catch(() => ({}));
    if (!o.ok) throw new Error(optionsJSON.error ?? "Couldn't confirm");
    const response = await startAuthentication({ optionsJSON });
    const v = await fetch("/api/auth/passkey/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ response }),
    });
    if (!v.ok) throw new Error((await v.json().catch(() => ({}))).error ?? "Couldn't confirm");
  };

  const add = async () => {
    setBusy(true);
    try {
      let opts = await fetch("/api/passkeys/register/options", { method: "POST" });
      let optionsJSON = await opts.json().catch(() => ({}));
      if (opts.status === 403 && optionsJSON.confirm) {
        toast.message("First confirm it's you with a passkey you already have");
        try {
          await confirmItsYou();
        } catch (e) {
          return toast.error(
            e instanceof Error && e.name !== "NotAllowedError"
              ? e.message
              : "Not confirmed. On a device without a passkey, sign in with the password first.",
          );
        }
        opts = await fetch("/api/passkeys/register/options", { method: "POST" });
        optionsJSON = await opts.json().catch(() => ({}));
      }
      if (!opts.ok) return toast.error(optionsJSON.error ?? "Couldn't start");
      let response;
      try {
        response = await startRegistration({ optionsJSON });
      } catch (e) {
        const already = e instanceof Error && e.name === "InvalidStateError";
        return toast.error(
          already
            ? "This device already has a passkey here"
            : "Cancelled, or this device can't make a passkey",
        );
      }
      const res = await fetch("/api/passkeys/register/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response, name }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) return toast.error(json.error ?? "Couldn't save the passkey");
      toast.success(`Passkey added: ${json.name}`);
      router.refresh();
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex max-w-2xl flex-col gap-8">
      <section className="flex flex-col gap-3">
        <h2 className="text-17 font-semibold">Passkeys</h2>
        <p className="text-ink-2 text-sm">
          Sign in with Touch ID, Face ID or your device&apos;s PIN instead of the password. Add one on each
          device you use; the password keeps working as a fallback.
        </p>
        {passkeys.length === 0 ? (
          <p className="text-muted-foreground text-sm">No passkeys yet.</p>
        ) : (
          <ul className="divide-rule divide-y" data-testid="passkeys">
            {passkeys.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                <span className="flex min-w-0 flex-col">
                  {editing?.id === p.id ? (
                    <form
                      className="flex gap-2"
                      onSubmit={(e) => {
                        e.preventDefault();
                        start(async () => {
                          const r = await renamePasskeyAction(p.id, editing.name);
                          if (!r.ok) toast.error(r.error);
                          setEditing(null);
                        });
                      }}
                    >
                      <Input
                        aria-label="Passkey name"
                        value={editing.name}
                        maxLength={60}
                        autoFocus
                        onChange={(e) => setEditing({ id: p.id, name: e.target.value })}
                        className="h-8 text-base sm:text-sm"
                      />
                      <Button size="sm" type="submit" disabled={pending}>
                        Save
                      </Button>
                    </form>
                  ) : (
                    <button
                      type="button"
                      className="text-left font-medium hover:underline"
                      onClick={() => setEditing({ id: p.id, name: p.name })}
                    >
                      {p.name}
                    </button>
                  )}
                  <span className="text-muted-foreground text-xs">
                    Added {fmtDateTime(p.createdAt, tz)}
                    {p.lastUsedAt ? `, last used ${fmtDateTime(p.lastUsedAt, tz)}` : ", not used yet"}
                    {p.otherSite ? ". Made on another address: it only works there" : ""}
                  </span>
                </span>
                {confirm === p.id ? (
                  <span className="flex gap-2">
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={pending}
                      onClick={() =>
                        start(async () => {
                          await removePasskeyAction(p.id);
                          setConfirm(null);
                          toast.success("Passkey removed");
                        })
                      }
                    >
                      Remove
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
                      Cancel
                    </Button>
                  </span>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setConfirm(p.id)}
                    aria-label={`Remove ${p.name}`}
                  >
                    Remove
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
        {supported ? (
          <form
            className="flex flex-wrap items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void add();
            }}
          >
            <label className="grid gap-1.5 text-sm">
              <span className="text-muted-foreground text-13">Name for this device</span>
              <Input
                aria-label="Name for this device"
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                className="h-10 w-56 text-base sm:text-sm"
              />
            </label>
            <Button type="submit" className="h-10" disabled={busy || !name.trim()} data-testid="passkey-add">
              {busy ? <Fingerprint className="size-4" /> : <Plus className="size-4" />}
              {busy ? "Follow your device's prompt…" : "Add a passkey on this device"}
            </Button>
          </form>
        ) : (
          <p className="text-muted-foreground text-sm">This browser can&apos;t make passkeys.</p>
        )}
      </section>

      <section className="flex flex-col gap-2">
        <h2 className="text-17 font-semibold">Staying signed in</h2>
        <p className="text-ink-2 text-sm">
          A sign-in lasts {sessionDays} days from your last visit on that device: each visit renews it.
          Signing out ends it on that device.
        </p>
      </section>
    </div>
  );
}
