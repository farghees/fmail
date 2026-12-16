import { NextResponse } from "next/server";
import { removeRow } from "@/lib/pindah/service";
import { pindahErrorResponse, requirePindahAdmin } from "../../../utils";

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string; rowId: string }> }) {
	const access = await requirePindahAdmin(request);
	if (access.error) return access.error;
	try {
		const { id, rowId } = await params;
		await removeRow(access.env, access.user.id, id, rowId);
		return NextResponse.json({ ok: true });
	} catch (error) {
		return pindahErrorResponse(error);
	}
}
