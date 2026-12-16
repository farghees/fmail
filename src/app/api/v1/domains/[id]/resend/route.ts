import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getEnv } from "@/lib/cloudflare";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { authenticateAdminApiKey } from "@/lib/api/admin-auth";
import { setupResendDomain, verifyResendDomainView } from "@/lib/domains/resend-domain";

type Params = { params: Promise<{ id: string }> };

/**
 * Resend sending setup for a domain owned by any user, for a provisioning system holding a
 * `domain-sending` key (no other v1 route accepts that scope). Same two actions as the
 * session route /api/domains/[id]/resend, which only reaches the caller's own domains.
 */
export async function POST(request: Request, { params }: Params) {
	const env = getEnv();
	if (!(await authenticateAdminApiKey(env, request, "domain-sending"))) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
	const { id } = await params;
	const [domain] = await getDb(env).select().from(domains).where(eq(domains.id, id)).limit(1);
	if (!domain) return NextResponse.json({ error: "Not found" }, { status: 404 });
	if (domain.sendingProvider !== "resend") return NextResponse.json({ error: "Resend is not selected for this domain" }, { status: 400 });
	const body = (await request.json().catch(() => ({}))) as { action?: string };
	if (body.action !== "setup" && body.action !== "verify") return NextResponse.json({ error: "Unknown action" }, { status: 400 });
	try {
		const resend = body.action === "setup" ? await setupResendDomain(env, domain) : await verifyResendDomainView(env, domain);
		return NextResponse.json({ resend }, { headers: { "Cache-Control": "no-store" } });
	} catch (error) {
		return NextResponse.json({ error: error instanceof Error ? error.message : "Resend request failed" }, { status: 502 });
	}
}
