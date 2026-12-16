import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { getDb } from "@/db";
import { mailboxes } from "@/db/schema";
import { advanceJob, deleteJob, getJob, getJobView } from "@/lib/pindah/service";
import { pindahErrorResponse, requirePindahAdmin } from "../utils";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
	const access = await requirePindahAdmin(request);
	if (access.error) return access.error;
	try {
		const id = (await params).id;
		// Polling doubles as a nudge: rows waiting on the per-host limit start without waiting for the 5-minute cron.
		const { phase } = await getJob(access.env, id);
		if (phase !== "draft" && phase !== "completed") await advanceJob(access.env, id).catch((error) => console.error("Pindah advance failed", error));
		const job = await getJobView(access.env, id);
		// Existing mailboxes on the job's domain, offered as targets so a customer's mailbox is not created twice.
		const existing = job.domainId ? await getDb(access.env).select({ localPart: mailboxes.localPart }).from(mailboxes).where(eq(mailboxes.domainId, job.domainId)) : [];
		return NextResponse.json({ job, mailboxes: existing.map((row) => row.localPart).sort() });
	} catch (error) {
		return pindahErrorResponse(error);
	}
}

export async function DELETE(request: Request, { params }: Params) {
	const access = await requirePindahAdmin(request);
	if (access.error) return access.error;
	try {
		await deleteJob(access.env, access.user.id, (await params).id);
		return NextResponse.json({ ok: true });
	} catch (error) {
		return pindahErrorResponse(error);
	}
}
