"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { Fingerprint, Lock } from "lucide-react";
import { browserSupportsWebAuthn, startAuthentication } from "@simplewebauthn/browser";
import { Logo } from "@/components/shell/logo";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export function LoginForm({ next }: { next?: string }) {
  const router = useRouter();
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  // passkey first where the browser has them; the password stays one tap away
  const [canPasskey, setCanPasskey] = useState(false);
  const [usePassword, setUsePassword] = useState(false);
  useEffect(() => setCanPasskey(browserSupportsWebAuthn()), []);
  const showPassword = usePassword || !canPasskey;

  const signInWithPasskey = async () => {
    setPending(true);
    setError(null);
    try {
      const opts = await fetch("/api/auth/passkey/options", { method: "POST" });
      const optionsJSON = await opts.json().catch(() => ({}));
      if (!opts.ok) return setError(optionsJSON.error ?? "Couldn't start passkey sign-in");
      let response;
      try {
        response = await startAuthentication({ optionsJSON });
      } catch {
        return setError("Passkey sign-in was cancelled or isn't set up on this device");
      }
      const res = await fetch("/api/auth/passkey/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ response, next }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok) return setError(json.error ?? "Sign-in failed");
      router.replace(json.next ?? "/dashboard");
      router.refresh();
    } finally {
      setPending(false);
    }
  };

  return (
    <Card className="w-full max-w-sm rounded-2xl py-7 [--card-spacing:--spacing(7)]">
      <CardHeader className="items-center text-center">
        <div className="mb-2 flex items-center justify-center gap-2.5">
          <Logo />
          <CardTitle className="text-ink text-17 font-semibold tracking-[-0.01em]">Journal</CardTitle>
        </div>
        <p className="text-muted-foreground text-13">Private instance. Sign in to continue.</p>
      </CardHeader>
      <CardContent className="space-y-4">
        {canPasskey && (
          <Button
            type="button"
            onClick={signInWithPasskey}
            className="bg-ink hover:bg-ink/90 h-11 w-full rounded-[9px] text-white"
            disabled={pending}
            data-testid="passkey-sign-in"
          >
            <Fingerprint className="size-4" />{" "}
            {pending && !showPassword ? "Waiting for your passkey…" : "Sign in with a passkey"}
          </Button>
        )}
        {canPasskey && !usePassword && (
          <button
            type="button"
            className="text-muted-foreground hover:text-foreground text-13 w-full text-center"
            onClick={() => {
              setError(null);
              setUsePassword(true);
            }}
          >
            Use password instead
          </button>
        )}
        {!showPassword && error && (
          <p className="text-destructive text-13" role="alert">
            {error}
          </p>
        )}
        {showPassword && (
          <form
            className="space-y-3"
            onSubmit={async (e) => {
              e.preventDefault();
              setPending(true);
              setError(null);
              try {
                const res = await fetch("/api/auth/login", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({ password, next }),
                });
                const json = await res.json().catch(() => ({}));
                if (!res.ok) {
                  setError(json.error ?? "Sign-in failed");
                  setPassword("");
                  return;
                }
                router.replace(json.next ?? "/dashboard");
                router.refresh();
              } finally {
                setPending(false);
              }
            }}
          >
            <div className="grid gap-1.5">
              <Label htmlFor="password" className="text-muted-foreground text-13 font-normal">
                Password
              </Label>
              <Input
                id="password"
                type="password"
                autoComplete="current-password"
                autoFocus={usePassword || !canPasskey}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </div>
            {error && (
              <p className="text-destructive text-13" role="alert">
                {error}
              </p>
            )}
            <Button
              type="submit"
              variant={canPasskey ? "outline" : "default"}
              className={
                canPasskey
                  ? "h-10 w-full rounded-[9px]"
                  : "bg-ink hover:bg-ink/90 h-10 w-full rounded-[9px] text-white"
              }
              disabled={pending || !password}
            >
              <Lock className="size-4" /> {pending ? "Signing in…" : "Sign in"}
            </Button>
          </form>
        )}
      </CardContent>
    </Card>
  );
}
