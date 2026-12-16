import { getDb } from "@/db";
import { getEmailAddress } from "@/lib/email/address";
import { inboundAttachmentLimitReasonFromRaw } from "@/lib/email/inbound-attachments";
import { intakeIncomingMail } from "@/lib/email/intake";
import { verifyInboundSignatureV2 } from "@/lib/email/intake-signature";
import { resolveInboundAddress } from "@/lib/email/routing";
import { getRelaySecret } from "@/lib/domains/relay";

export const RELAY_MAX_BYTES = 25 * 1024 * 1024;
const json = (body: unknown, status = 200) => Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

/**
 * Mail from a customer's relay Worker (customer-owned Cloudflare zone). Same request shape as /api/inbound, but the
 * HMAC key is the per-domain secret named by X-Relay-Domain, a timestamp is mandatory (5 minute window, replays
 * refused) and the recipient must belong to that same domain. Then it is the native pipeline: routing rules,
 * attachment policy, R2 + queue, where spam filtering, quotas and delivery run. Answers 4xx for permanent refusals
 * (the relay bounces) and 401/5xx for everything the sender should retry.
 */
export async function handleRelayInbound(env: CloudflareEnv, request: Request): Promise<Response> {
	const domain = (request.headers.get("x-relay-domain") ?? "").trim().toLowerCase();
	const secret = domain ? await getRelaySecret(env, domain).catch((error) => { console.error("Relay secret unreadable", domain, error); return null; }) : null;
	// Unknown domain and bad signature look the same, so domains cannot be probed.
	if (!secret) return json({ error: "Invalid signature" }, 401);

	const declared = Number(request.headers.get("content-length") ?? 0);
	if (declared > RELAY_MAX_BYTES) return json({ error: "Message exceeds the 25 MiB receiving limit" }, 413);
	const raw = await request.arrayBuffer();
	if (raw.byteLength > RELAY_MAX_BYTES) return json({ error: "Message exceeds the 25 MiB receiving limit" }, 413);

	const from = request.headers.get("x-mailflare-from") ?? "";
	const to = request.headers.get("x-mailflare-to") ?? "";
	const headerMap = request.headers.get("x-mailflare-headers") ?? "{}";
	const timestamp = request.headers.get("x-mailflare-timestamp") ?? "";
	const signature = request.headers.get("x-mailflare-signature") ?? "";
	if (!from || !to || !timestamp || !signature || !(await verifyInboundSignatureV2(secret, signature, raw, from, to, headerMap, timestamp))) {
		return json({ error: "Invalid signature" }, 401);
	}
	if (getEmailAddress(to).split("@").pop()?.toLowerCase() !== domain) return json({ error: "Recipient is not on the authenticated domain" }, 403);

	// A captured request cannot be replayed inside the 5 minute window.
	const seenKey = `relay-seen/${signature}`;
	if (await env.BUCKET.head(seenKey)) return json({ error: "Replayed request" }, 409);
	await env.BUCKET.put(seenKey, new Uint8Array(0));

	const attachmentLimitReason = await inboundAttachmentLimitReasonFromRaw(raw);
	if (attachmentLimitReason) return json({ action: "reject", reason: attachmentLimitReason });
	// Unlike Email Routing's own catch-all, say no at the door instead of accepting mail nobody will ever read.
	if (!(await resolveInboundAddress(getDb(env), to, from))) return json({ action: "reject", reason: "Mailbox does not exist" }, 422);

	let headers: Record<string, string> = {};
	try {
		headers = JSON.parse(headerMap) as Record<string, string>;
	} catch {
		// The header map is advisory; the raw message is authoritative.
	}
	// The relay cannot forward to addresses verified in OUR account, so a forward is reported as not done: the message is stored.
	const result = await intakeIncomingMail(env, { from, to, raw, headers }, { forward: async () => false });
	return json(result);
}
