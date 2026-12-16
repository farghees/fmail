import { getEnv } from "@/lib/cloudflare";
import { handleRelayInbound } from "@/lib/email/relay-intake";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
	return handleRelayInbound(getEnv(), request);
}
