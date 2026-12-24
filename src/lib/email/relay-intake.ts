import { eq, lt } from "drizzle-orm";
import { getDb } from "@/db";
import { relaySeen } from "@/db/schema";
import { getClientIp } from "@/lib/auth/client-ip";
import { getEmailAddress } from "@/lib/email/address";
import { inboundAttachmentLimitReasonFromRaw } from "@/lib/email/inbound-attachments";
import { intakeIncomingMail } from "@/lib/email/intake";
import { INBOUND_SIGNATURE_MAX_AGE_SECONDS, verifyInboundRelay } from "@/lib/email/intake-signature";
import { resolveInboundAddress } from "@/lib/email/routing";
import { getRelaySecret } from "@/lib/domains/relay";
import { matchReportAddress } from "@/lib/deliverability/report-address";
import { readHeaderMap } from "@/lib/email/provider-trace";

export const RELAY_MAX_BYTES = 25 * 1024 * 1024;
const HEADER_MAP_MAX = 64 * 1024;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/** Reads the body but stops at `max` bytes, so a chunked upload with no Content-Length cannot fill memory. Null means over the cap. */
async function readCapped(request: Request, max: number): Promise<ArrayBuffer | null> {
	if (Number(request.headers.get("content-length") ?? 0) > max) return null;
	if (!request.body) return new ArrayBuffer(0);
	const reader = request.body.getReader();
	let buffer = new Uint8Array(Math.min(max, 1024 * 1024));
	let size = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		if (size + value.byteLength > max) {
			await reader.cancel().catch(() => undefined);
			return null;
		}
		if (size + value.byteLength > buffer.byteLength) {
			const grown = new Uint8Array(Math.min(max, Math.max(buffer.byteLength * 2, size + value.byteLength)));
			grown.set(buffer.subarray(0, size));
			buffer = grown;
		}
		buffer.set(value, size);
		size += value.byteLength;
	}
	return buffer.slice(0, size).buffer;
}

/** The relay sends the header map as base64 of UTF-8 JSON (plain header values can exceed edge limits or hold non-ASCII). */
function decodeHeaderMap(encoded: string): Record<string, string> {
	try {
		if (encoded.length > HEADER_MAP_MAX) return {};
		const bytes = Uint8Array.from(atob(encoded), (char) => char.charCodeAt(0));
		const parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
		return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
	} catch {
		return {}; // advisory: the raw message is authoritative
	}
}

async function allowed(limiter: RateLimit | undefined, key: string): Promise<boolean> {
	if (!limiter) return true;
	try {
		return (await limiter.limit({ key })).success;
	} catch (error) {
		console.warn("Relay rate limiter unavailable", error);
		return true;
	}
}

/**
 * Mail from a customer's relay Worker (customer-owned Cloudflare zone). Same request shape as /api/inbound, but the
 * HMAC key is the per-domain secret named by X-Relay-Domain and the domain is part of what is signed, a timestamp is
 * mandatory (5 minute window), each signature is accepted once (D1 primary key), and the recipient must belong to that
 * same domain. Then it is the native pipeline: routing rules, attachment policy, R2 + queue, where spam filtering,
 * quotas and delivery run. 401 is "do not trust this request" (also for unknown domains and oversize bodies, so
 * domains cannot be probed); 4xx other than 429 are permanent refusals the relay bounces; anything else is retried.
 */
export async function handleRelayInbound(env: CloudflareEnv, request: Request): Promise<Response> {
	if (!(await allowed(env.RELAY_IP_RATE_LIMIT, `relay-ip:${getClientIp(request) ?? "unknown"}`))) return json({ error: "Too many requests" }, 429);

	const domain = (request.headers.get("x-relay-domain") ?? "").trim().toLowerCase();
	const secret = domain ? await getRelaySecret(env, domain).catch((error) => { console.error("Relay secret unreadable", domain, error); return null; }) : null;
	if (!secret) return json({ error: "Invalid signature" }, 401);

	const raw = await readCapped(request, RELAY_MAX_BYTES);
	if (!raw) return json({ error: "Invalid signature" }, 401);

	const from = request.headers.get("x-mailflare-from") ?? "";
	const to = request.headers.get("x-mailflare-to") ?? "";
	const headerMap = request.headers.get("x-mailflare-headers") ?? "";
	const timestamp = request.headers.get("x-mailflare-timestamp") ?? "";
	const signature = request.headers.get("x-mailflare-signature") ?? "";
	if (!from || !to || !timestamp || !signature || !(await verifyInboundRelay(secret, signature, raw, domain, from, to, headerMap, timestamp))) {
		return json({ error: "Invalid signature" }, 401);
	}
	if (getEmailAddress(to).split("@").pop()?.toLowerCase() !== domain) return json({ error: "Recipient is not on the authenticated domain" }, 403);
	if (!(await allowed(env.RELAY_DOMAIN_RATE_LIMIT, `relay-domain:${domain}`))) return json({ error: "Too many requests" }, 429);

	// Replay guard: the primary key makes "first one wins" atomic. Old rows are swept on the way.
	const db = getDb(env);
	const inserted = await db.insert(relaySeen).values({ signature }).onConflictDoNothing().returning({ signature: relaySeen.signature });
	if (inserted.length === 0) return json({ error: "Replayed request" }, 409);
	await db.delete(relaySeen).where(lt(relaySeen.seenAt, new Date(Date.now() - 2 * INBOUND_SIGNATURE_MAX_AGE_SECONDS * 1000))).catch((error) => console.warn("Relay replay sweep failed", error));

	// Past the replay guard, a throw is a transient fault (parser memory, D1, R2, queue), or a failed forward with no
	// mailbox to keep the message. Answer 503 so the relay retries. Also release the guard row, so that if the relay
	// re-sends the same signed request it does not meet a 409 (a permanent refusal in this contract); an SMTP-level
	// retry arrives with a new timestamp and signature anyway. queue.send is the last step of the intake, so a throw
	// means nothing was queued and freeing the signature cannot cause a duplicate.
	try {
		const attachmentLimitReason = await inboundAttachmentLimitReasonFromRaw(raw);
		if (attachmentLimitReason) return json({ action: "reject", reason: attachmentLimitReason });
		// Unlike Email Routing's own catch-all, say no at the door instead of accepting mail nobody will ever read.
		// A DMARC report address has no mailbox on purpose; the report consumer takes it.
		if (!(await matchReportAddress(env, to)) && !(await resolveInboundAddress(db, to, from))) return json({ action: "reject", reason: "Mailbox does not exist" }, 422);

		// The relay cannot forward to addresses verified in OUR account, so a forward is reported as not done: the message is stored.
		const headers = decodeHeaderMap(headerMap);
		const result = await intakeIncomingMail(env, { from, to, raw, headers: Object.keys(headers).length ? headers : readHeaderMap(raw) }, { forward: async () => false });
		return json(result);
	} catch (error) {
		console.error("Relay inbound failed, asking the relay to retry", domain, error);
		await db.delete(relaySeen).where(eq(relaySeen.signature, signature)).catch((cleanupError) => console.warn("Relay replay guard release failed", cleanupError));
		return json({ error: "Temporary failure, retry" }, 503);
	}
}
