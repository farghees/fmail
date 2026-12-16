import { NextResponse } from "next/server";
import { canManageUsers } from "@/lib/auth/admin";
import { getCurrentUser } from "@/lib/auth/cookies";
import { getEnv } from "@/lib/cloudflare";
import { PindahError } from "@/lib/pindah/service";

/** Pindah handles other people's mail credentials: only the primary admin, or an admin allowed to manage users. */
export async function requirePindahAdmin(request: Request) {
	const env = getEnv();
	const user = await getCurrentUser(env, request);
	if (!user) return { env, user: null, error: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) } as const;
	if (!canManageUsers(user)) return { env, user: null, error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) } as const;
	return { env, user, error: null } as const;
}

export function pindahErrorResponse(error: unknown): NextResponse {
	if (error instanceof PindahError) return NextResponse.json({ error: error.message }, { status: error.status });
	console.error("Pindah request failed", error);
	return NextResponse.json({ error: "Permintaan gagal. Cuba lagi." }, { status: 500 });
}
