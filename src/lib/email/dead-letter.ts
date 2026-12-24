import type { InboundQueueMessage } from "@/lib/email/inbound";

/** Raw mail that exhausted its queue retries is copied here; the orphan sweeper only walks `inbound/`, so it is kept. */
export const DEAD_INBOUND_PREFIX = "dead/";

const header = (value: string, max: number) => value.replace(/[^\x20-\x7e]+/g, " ").slice(0, max);

/**
 * Copies the raw MIME of an inbound message that can no longer be retried to `dead/`, so the daily sweep of
 * `inbound/` cannot delete the last copy. The envelope and the last error go in the object's custom metadata
 * (R2 allows 2 KB in total), enough to re-inject it by hand. Returns the new key, or null when the raw object
 * is already gone.
 */
export async function deadLetterInboundMail(env: Pick<CloudflareEnv, "BUCKET">, payload: InboundQueueMessage, error: unknown): Promise<string | null> {
	const raw = await env.BUCKET.get(payload.rawR2Key);
	if (!raw) return null;
	const key = `${DEAD_INBOUND_PREFIX}${payload.rawR2Key.replace(/^inbound\//, "")}`;
	const reason = error instanceof Error ? error.message : String(error);
	await env.BUCKET.put(key, await raw.arrayBuffer(), {
		httpMetadata: { contentType: "message/rfc822" },
		// Printable ASCII only (a newline or control byte breaks the B2/S3 metadata headers), about 0.9 KB in total.
		customMetadata: {
			from: header(payload.from, 254),
			to: header(payload.to, 254),
			failedAt: new Date().toISOString(),
			error: header(reason, 300),
		},
	});
	// The original stays in inbound/: a stored message may already reference it. The sweep removes it later if nothing does.
	return key;
}
