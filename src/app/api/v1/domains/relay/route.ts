import { NextResponse } from "next/server";
import { getEnv } from "@/lib/cloudflare";
import { authenticateAdminApiKey } from "@/lib/api/admin-auth";
import { RelayError, registerRelayDomain } from "@/lib/domains/relay";

export const dynamic = "force-dynamic";

/**
 * Registers a domain whose zone is in the customer's own Cloudflare account (receives through their relay Worker).
 * For a provisioning system holding a `domain-relay` key. Idempotent; a retry replaces the relay secret.
 */
export async function POST(request: Request) {
	const env = getEnv();
	if (!(await authenticateAdminApiKey(env, request, "domain-relay"))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const body = (await request.json().catch(() => null)) as { hostname?: unknown; userId?: unknown; secret?: unknown } | null;
	if (typeof body?.hostname !== "string" || typeof body.userId !== "string" || typeof body.secret !== "string") {
		return NextResponse.json({ error: "hostname, userId and secret are required" }, { status: 400 });
	}
	try {
		const result = await registerRelayDomain(env, { hostname: body.hostname, userId: body.userId, secret: body.secret });
		return NextResponse.json(result, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		if (error instanceof RelayError) return NextResponse.json({ error: error.message }, { status: error.status });
		console.error("Relay domain registration failed", error);
		return NextResponse.json({ error: "Registration failed" }, { status: 500 });
	}
}
