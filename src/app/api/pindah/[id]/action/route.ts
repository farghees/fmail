import { NextResponse } from "next/server";
import { z } from "zod";
import { completeJob, retryRow, revokeReport, shareReport, startCopy1, startCopy2, startVerify } from "@/lib/pindah/service";
import { pindahErrorResponse, requirePindahAdmin } from "../../utils";

const schema = z.object({
	action: z.enum(["copy1", "copy2", "verify", "complete", "share", "revoke", "retry"]),
	rowId: z.string().optional(),
	password: z.string().min(1).max(256).optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
	const access = await requirePindahAdmin(request);
	if (access.error) return access.error;
	const parsed = schema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "Tindakan tidak sah" }, { status: 400 });
	const { action, rowId, password } = parsed.data;
	const { env, user } = access;
	try {
		const id = (await params).id;
		if (action === "copy1") await startCopy1(env, user.id, id);
		else if (action === "copy2") await startCopy2(env, user.id, id);
		else if (action === "verify") await startVerify(env, user.id, id);
		else if (action === "complete") await completeJob(env, user.id, id);
		else if (action === "revoke") await revokeReport(env, user.id, id);
		else if (action === "retry") {
			if (!rowId) return NextResponse.json({ error: "rowId diperlukan" }, { status: 400 });
			await retryRow(env, user.id, id, rowId, password);
		} else return NextResponse.json({ token: await shareReport(env, user.id, id) });
		return NextResponse.json({ ok: true });
	} catch (error) {
		return pindahErrorResponse(error);
	}
}
