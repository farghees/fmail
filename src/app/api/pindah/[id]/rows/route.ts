import { NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db";
import { getDomainForAdmin, getExistingMailbox } from "@/app/api/accounts/utils";
import { createAccountResponse } from "@/app/api/accounts/create";
import { addRow, getJob, PindahError } from "@/lib/pindah/service";
import { pindahErrorResponse, requirePindahAdmin } from "../../utils";

type Params = { params: Promise<{ id: string }> };
type Actor = Parameters<typeof createAccountResponse>[1];

const MAX_ROWS = 100;
const rowSchema = z.object({
	oldAddress: z.string().trim().min(3).max(254),
	host: z.string().trim().min(1).max(253),
	port: z.number().int().min(1).max(65535).default(993),
	secure: z.boolean().default(true),
	username: z.string().trim().max(254).optional(),
	password: z.string().min(1).max(256),
	target: z.string().trim().toLowerCase().min(1).max(64).regex(/^[a-z0-9._%+-]+$/),
});
const bodySchema = z.object({ rows: z.array(rowSchema).min(1).max(MAX_ROWS) });

const generatePassword = () => btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18)))).replace(/[+/=]/g, "x");

/** The mailbox on the job's domain with this local part, created through the normal account path when it does not exist yet. */
async function resolveTarget(env: CloudflareEnv, actor: Actor, domainId: string, localPart: string) {
	const db = getDb(env);
	const domain = await getDomainForAdmin(db, actor, domainId);
	if (!domain) throw new PindahError("Domain tidak ditemui", 404);
	const address = `${localPart}@${domain.hostname}`;
	const existing = await getExistingMailbox(db, domain.id, localPart);
	if (existing) return { mailboxId: existing.id, address, createdPassword: null };
	const password = generatePassword();
	const response = await createAccountResponse(env, actor, { username: localPart, domainId: domain.id, password, role: "user", useAllDomains: false, aliases: [] });
	if (!response.ok) {
		const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
		throw new PindahError(typeof body?.error === "string" ? body.error : "Akaun sasaran gagal dicipta", 400);
	}
	const created = await getExistingMailbox(db, domain.id, localPart);
	if (!created) throw new PindahError("Peti mel sasaran tidak ditemui selepas dicipta", 500);
	return { mailboxId: created.id, address, createdPassword: password };
}

export async function POST(request: Request, { params }: Params) {
	const access = await requirePindahAdmin(request);
	if (access.error) return access.error;
	const parsed = bodySchema.safeParse(await request.json().catch(() => null));
	if (!parsed.success) return NextResponse.json({ error: `Baris tidak sah (1 hingga ${MAX_ROWS} baris)` }, { status: 400 });
	try {
		const job = await getJob(access.env, (await params).id);
		if (!job.domainId) throw new PindahError("Domain kerja ini telah dipadam", 409);
		const results: { oldAddress: string; ok: boolean; error?: string; target?: string; createdPassword?: string }[] = [];
		for (const row of parsed.data.rows) {
			try {
				const target = await resolveTarget(access.env, access.user, job.domainId, row.target);
				await addRow(access.env, access.user, job.id, { ...row, username: row.username || row.oldAddress }, target);
				results.push({ oldAddress: row.oldAddress, ok: true, target: target.address, ...(target.createdPassword ? { createdPassword: target.createdPassword } : {}) });
			} catch (error) {
				const message = error instanceof PindahError ? error.message : /UNIQUE|unique/.test(String(error)) ? "Alamat lama ini sudah ada dalam kerja ini" : "Baris gagal ditambah";
				results.push({ oldAddress: row.oldAddress, ok: false, error: message });
			}
		}
		return NextResponse.json({ results });
	} catch (error) {
		return pindahErrorResponse(error);
	}
}
