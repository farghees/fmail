import { authFetch } from "@/lib/auth/client";
import type { PindahJobListItem, PindahJobView } from "@/lib/pindah/types";

export const PRESETS = {
	google: { host: "imap.gmail.com", port: 993, secure: true },
	microsoft: { host: "outlook.office365.com", port: 993, secure: true },
	other: { host: "", port: 993, secure: true },
} as const;
export type PresetKey = keyof typeof PRESETS;

export type NewRow = { oldAddress: string; host: string; port: number; secure: boolean; username?: string; password: string; target: string };
export type RowResult = { oldAddress: string; ok: boolean; error?: string; target?: string; createdPassword?: string };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
	const response = await authFetch(path, init);
	const data = (await response.json().catch(() => ({}))) as T & { error?: string };
	if (!response.ok) throw new Error(data.error ?? `HTTP ${response.status}`);
	return data;
}

const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

export const fetchJobs = () => request<{ jobs: PindahJobListItem[]; domains: { id: string; hostname: string }[] }>("/api/pindah");
export const createJob = (body: { name: string; domainId: string }) => request<{ id: string }>("/api/pindah", json(body));
export const fetchJob = (id: string) => request<{ job: PindahJobView; mailboxes: string[] }>(`/api/pindah/${id}`);
export const deleteJob = (id: string) => request<{ ok: true }>(`/api/pindah/${id}`, { method: "DELETE" });
export const addRows = (id: string, rows: NewRow[]) => request<{ results: RowResult[] }>(`/api/pindah/${id}/rows`, json({ rows }));
export const removeRow = (id: string, rowId: string) => request<{ ok: true }>(`/api/pindah/${id}/rows/${rowId}`, { method: "DELETE" });
export const runAction = (id: string, body: { action: string; rowId?: string; password?: string }) => request<{ ok?: true; token?: string }>(`/api/pindah/${id}/action`, json(body));

/** `old_email,app_password,target_local_part` per line; the app password may not contain a comma. */
export function parseCsv(text: string): { oldAddress: string; password: string; target: string }[] {
	return text
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter((line) => line && !/^old_email\s*,/i.test(line))
		.map((line) => {
			const [oldAddress = "", password = "", target = ""] = line.split(",").map((part) => part.trim());
			return { oldAddress, password, target: target || oldAddress.split("@")[0] };
		});
}

export const reportUrl = (token: string) => `${window.location.origin}/pindah-report/${token}`;
