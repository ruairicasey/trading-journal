/**
 * Passkey sign-in (WebAuthn: Touch ID, Face ID). Owner-only:
 *  - a passkey can only be added from a signed-in session (the routes sit behind the middleware's session check);
 *  - signing in with one needs a registered, not removed passkey for this site, user verification (Face ID, Touch ID or
 *    the device PIN) and a one-time challenge that expires in five minutes;
 *  - only the public key is stored; failures are rate-limited like the password.
 * The relying party is the site's own host, so a passkey made on one address doesn't work on another; the password
 * still does.
 */
import { createHash } from "node:crypto";
import { and, count, eq, isNull, lt } from "drizzle-orm";
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from "@simplewebauthn/server";
import { z } from "zod";
import type { DB } from "../db/client";
import * as s from "../db/schema";

export const CHALLENGE_TTL_MS = 5 * 60_000;
/** Only guards storage (rows are ~100 bytes); the per-IP limit on the options route does the throttling. */
const MAX_OPEN_CHALLENGES = 5000;
const RP_NAME = "Trading Journal";
/** one owner: a fixed user handle, so every device's passkey is for the same "user" */
const USER_ID = new TextEncoder().encode("trading-journal-owner");

export class PasskeyError extends Error {}

const sha = (v: string) => createHash("sha256").update(v).digest("base64url");

/** This request's site: the host (WebAuthn's RP ID) and the exact origin the browser must report. */
export function siteOf(req: Request) {
  const u = new URL(req.url);
  return { rpID: u.hostname, origin: u.origin };
}

async function newChallenge(db: DB, purpose: "register" | "login", challenge: string, now: number) {
  await db.delete(s.webauthnChallenges).where(lt(s.webauthnChallenges.expiresAt, now));
  const [{ n }] = await db.select({ n: count() }).from(s.webauthnChallenges).where(eq(s.webauthnChallenges.purpose, purpose));
  if (n >= MAX_OPEN_CHALLENGES) throw new PasskeyError("Too many attempts. Try again in a few minutes.");
  await db.insert(s.webauthnChallenges).values({ hash: sha(challenge), purpose, expiresAt: now + CHALLENGE_TTL_MS });
}

/** Use a challenge up exactly once: true only for the first use of a live challenge for this purpose. */
async function spendChallenge(db: DB, purpose: "register" | "login", challenge: string, now: number) {
  const gone = await db
    .delete(s.webauthnChallenges)
    .where(and(eq(s.webauthnChallenges.hash, sha(challenge)), eq(s.webauthnChallenges.purpose, purpose)))
    .returning();
  return gone.length === 1 && gone[0].expiresAt >= now;
}

const live = (rpID: string) => and(eq(s.passkeys.rpId, rpID), isNull(s.passkeys.removedAt));

/** How many passkeys can sign in (any site). */
export async function passkeyCount(db: DB) {
  const [{ n }] = await db.select({ n: count() }).from(s.passkeys).where(isNull(s.passkeys.removedAt));
  return n;
}

export async function listPasskeys(db: DB) {
  return db
    .select({
      id: s.passkeys.id,
      name: s.passkeys.name,
      rpId: s.passkeys.rpId,
      createdAt: s.passkeys.createdAt,
      lastUsedAt: s.passkeys.lastUsedAt,
      backedUp: s.passkeys.backedUp,
    })
    .from(s.passkeys)
    .where(isNull(s.passkeys.removedAt))
    .orderBy(s.passkeys.createdAt);
}

// ─── adding a passkey (signed in) ───────────────────────────────────────────────────

export async function registrationOptions(db: DB, req: Request, now = Date.now()) {
  const { rpID } = siteOf(req);
  const existing = await db.select({ id: s.passkeys.id, transports: s.passkeys.transports }).from(s.passkeys).where(live(rpID));
  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID,
    userName: "Journal owner",
    userID: USER_ID,
    attestationType: "none",
    excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  await newChallenge(db, "register", options.challenge, now);
  return options;
}

export const NameSchema = z.string().trim().min(1).max(60);

export async function verifyRegistration(db: DB, req: Request, raw: unknown, rawName: unknown, now = Date.now()) {
  const name = NameSchema.safeParse(rawName);
  if (!name.success) throw new PasskeyError("Give this passkey a name, like MacBook or iPhone");
  const { rpID, origin } = siteOf(req);
  let spent = false;
  let v;
  try {
    v = await verifyRegistrationResponse({
      response: raw as RegistrationResponseJSON,
      expectedChallenge: async (c) => (spent = await spendChallenge(db, "register", c, now)),
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    });
  } catch {
    throw new PasskeyError(spent ? "That passkey couldn't be verified" : "That request expired. Try again.");
  }
  if (!v.verified) throw new PasskeyError("That passkey couldn't be verified");
  const c = v.registrationInfo.credential;
  const added = await db
    .insert(s.passkeys)
    .values({
      id: c.id,
      publicKey: Buffer.from(c.publicKey).toString("base64url"),
      counter: c.counter,
      transports: c.transports ?? [],
      name: name.data,
      rpId: rpID,
      deviceType: v.registrationInfo.credentialDeviceType,
      backedUp: v.registrationInfo.credentialBackedUp,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: s.passkeys.id });
  if (!added.length) throw new PasskeyError("That passkey was registered before. Remove it from your device and try again.");
  return { id: c.id, name: name.data };
}

// ─── signing in ─────────────────────────────────────────────────────────────────────

export async function authenticationOptions(db: DB, req: Request, now = Date.now()) {
  const { rpID } = siteOf(req);
  // no list of passkeys: the device offers the ones it holds for this site (and nothing is revealed about them)
  const options = await generateAuthenticationOptions({ rpID, userVerification: "required" });
  await newChallenge(db, "login", options.challenge, now);
  return options;
}

/** True when the response proves a registered passkey of this site; the caller then starts the session. */
export async function verifyAuthentication(db: DB, req: Request, raw: unknown, now = Date.now()): Promise<boolean> {
  const { rpID, origin } = siteOf(req);
  const response = raw as AuthenticationResponseJSON;
  if (!response || typeof response.id !== "string" || response.id.length > 1024) return false;
  const row = await db.query.passkeys.findFirst({ where: and(eq(s.passkeys.id, response.id), live(rpID)) });
  if (!row) return false;
  try {
    const v = await verifyAuthenticationResponse({
      response,
      expectedChallenge: (c) => spendChallenge(db, "login", c, now),
      expectedOrigin: origin,
      expectedRPID: rpID,
      credential: {
        id: row.id,
        publicKey: new Uint8Array(Buffer.from(row.publicKey, "base64url")),
        counter: row.counter,
        transports: row.transports,
      },
      requireUserVerification: true,
    });
    if (!v.verified) return false;
    await db
      .update(s.passkeys)
      .set({ counter: v.authenticationInfo.newCounter, lastUsedAt: now, backedUp: v.authenticationInfo.credentialBackedUp })
      .where(eq(s.passkeys.id, row.id));
    return true;
  } catch {
    return false;
  }
}

// ─── managing ───────────────────────────────────────────────────────────────────────

export async function renamePasskey(db: DB, id: string, rawName: unknown) {
  const name = NameSchema.safeParse(rawName);
  if (!name.success) throw new PasskeyError("Give this passkey a name");
  await db.update(s.passkeys).set({ name: name.data }).where(and(eq(s.passkeys.id, id), isNull(s.passkeys.removedAt)));
}

/** Remove a passkey: it stops working at once; the row stays as a record. */
export async function removePasskey(db: DB, id: string, now = Date.now()) {
  await db.update(s.passkeys).set({ removedAt: now }).where(and(eq(s.passkeys.id, id), isNull(s.passkeys.removedAt)));
}
