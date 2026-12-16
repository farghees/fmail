import { eq } from "drizzle-orm";
import { getDb } from "@/db";
import { domainRelays, domains, users } from "@/db/schema";
import { newId } from "@/lib/ids";
import { decryptSecret, encryptSecret } from "@/lib/pindah/crypto";
import { MANUAL_ZONE_ID } from "@/lib/domains/provision";

/**
 * Relay domains: the customer's zone is in their own Cloudflare account, so mail arrives through a relay Worker
 * they run and signs each request with a per-domain secret (src/lib/email/relay-intake.ts). The secret is stored
 * sealed (AES-GCM, MIGRATION_KEY, domain id as AAD) in `domain_relays`; a row there marks the domain external.
 */
export class RelayError extends Error {
	constructor(message: string, readonly status: number) {
		super(message);
	}
}

const HOSTNAME = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
export const RELAY_SECRET = /^[a-f0-9]{64}$/;

/** Plaintext secret of an active relay domain, or null when the domain is not a relay domain. */
export async function getRelaySecret(env: CloudflareEnv, hostname: string): Promise<string | null> {
	const [row] = await getDb(env)
		.select({ id: domains.id, enc: domainRelays.secretEnc })
		.from(domains)
		.innerJoin(domainRelays, eq(domainRelays.domainId, domains.id))
		.where(eq(domains.hostname, hostname))
		.limit(1);
	if (!row) return null;
	return decryptSecret(env.MIGRATION_KEY, row.enc, `relay:${row.id}`);
}

/**
 * Creates (or, on a retry, updates) the relay domain for `userId`. Idempotent: the same hostname for the same user
 * only replaces the secret. A domain that exists any other way (a native zone, another owner) is never touched.
 */
export async function registerRelayDomain(env: CloudflareEnv, input: { hostname: string; userId: string; secret: string }): Promise<{ id: string; created: boolean }> {
	const hostname = input.hostname.trim().toLowerCase();
	if (!HOSTNAME.test(hostname)) throw new RelayError("Invalid hostname", 400);
	if (!RELAY_SECRET.test(input.secret)) throw new RelayError("Secret must be 64 hex characters", 400);
	const db = getDb(env);
	const [user] = await db.select({ id: users.id, disabled: users.disabled }).from(users).where(eq(users.id, input.userId)).limit(1);
	if (!user || user.disabled) throw new RelayError("User not found", 404);

	const [existing] = await db.select().from(domains).where(eq(domains.hostname, hostname)).limit(1);
	if (existing && (existing.userId !== input.userId || existing.zoneId !== MANUAL_ZONE_ID)) throw new RelayError("Domain already exists", 409);

	const id = existing?.id ?? newId("dom");
	if (!existing) {
		await db.insert(domains).values({
			id,
			userId: input.userId,
			hostname,
			zoneId: MANUAL_ZONE_ID,
			status: "active",
			routingStatus: "relay",
			sendingProvider: "resend",
			receivingProvider: "cloudflare",
			routingEnabled: true,
		});
	}
	const secretEnc = await encryptSecret(env.MIGRATION_KEY, input.secret, `relay:${id}`);
	const [relay] = await db.select({ domainId: domainRelays.domainId }).from(domainRelays).where(eq(domainRelays.domainId, id)).limit(1);
	if (relay) await db.update(domainRelays).set({ secretEnc }).where(eq(domainRelays.domainId, id));
	else await db.insert(domainRelays).values({ domainId: id, secretEnc });
	return { id, created: !existing };
}
