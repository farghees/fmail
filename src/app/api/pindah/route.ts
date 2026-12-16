import { inArray } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db";
import { domains } from "@/db/schema";
import { domainOwnerIdsForAdmin, getDomainForAdmin } from "@/app/api/accounts/utils";
import { createJob, listJobs, PindahError } from "@/lib/pindah/service";
import { pindahErrorResponse, requirePindahAdmin } from "./utils";

const createSchema = z.object({ name: z.string().trim().min(1).max(120), domainId: z.string().min(1) });

export async function GET(request: Request) {
	const access = await requirePindahAdmin(request);
	if (access.error) return access.error;
	try {
		const visible = await getDb(access.env)
			.select({ id: domains.id, hostname: domains.hostname })
			.from(domains)
			.where(inArray(domains.userId, domainOwnerIdsForAdmin(access.user)));
		return NextResponse.json({ jobs: await listJobs(access.env), domains: visible });
	} catch (error) {
		return pindahErrorResponse(error);
	}
}

export async function POST(request: Request) {
	const access = await requirePindahAdmin(request);
	if (access.error) return access.error;
	const parsed = createSchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: "Nama pelanggan dan domain diperlukan" }, { status: 400 });
	try {
		if (!(await getDomainForAdmin(getDb(access.env), access.user, parsed.data.domainId))) throw new PindahError("Domain tidak ditemui", 404);
		return NextResponse.json({ id: await createJob(access.env, access.user.id, parsed.data) }, { status: 201 });
	} catch (error) {
		return pindahErrorResponse(error);
	}
}
