import { getEnv } from "@/lib/cloudflare";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getAgentEnabled } from "@/lib/agent/provider";

export async function GET(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return Response.json({ error: "Unauthorized" }, { status: 401 });
	return Response.json({ enabled: user.aiEnabled && await getAgentEnabled(env) }, { headers: { "Cache-Control": "no-store" } });
}
