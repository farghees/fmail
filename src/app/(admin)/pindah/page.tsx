"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useLanguage } from "@/components/language-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SkeletonRows } from "@/components/ui/skeleton";
import { PindahJobDetail } from "./job-detail";
import { createJob, fetchJobs } from "./utils";

export default function PindahPage() {
	const { t } = useLanguage();
	const queryClient = useQueryClient();
	const [selected, setSelected] = useState<string | null>(null);
	const [name, setName] = useState("");
	const [domainId, setDomainId] = useState("");
	const jobs = useQuery({ queryKey: ["pindah"], queryFn: fetchJobs });
	const create = useMutation({
		mutationFn: createJob,
		onSuccess: (data) => {
			setName("");
			void queryClient.invalidateQueries({ queryKey: ["pindah"] });
			setSelected(data.id);
		},
	});

	if (selected) return <PindahJobDetail id={selected} onBack={() => { setSelected(null); void queryClient.invalidateQueries({ queryKey: ["pindah"] }); }} />;
	const domains = jobs.data?.domains ?? [];
	const chosenDomain = domainId || domains[0]?.id || "";

	return (
		<div className="space-y-6">
			<div>
				<h1 className="text-2xl font-medium text-neutral-900 md:text-3xl">{t("pindah.title")}</h1>
				<p className="mt-1 text-sm text-neutral-500">{t("pindah.description")}</p>
			</div>
			<Card className="rounded-3xl border-0 bg-white p-6">
				<CardHeader className="py-0"><CardTitle>{t("pindah.newJob")}</CardTitle></CardHeader>
				<CardContent className="pt-4">
					<form className="grid gap-3 sm:grid-cols-[1fr_auto_auto] sm:items-end" onSubmit={(event) => { event.preventDefault(); create.mutate({ name, domainId: chosenDomain }); }}>
						<div className="space-y-1.5"><Label htmlFor="pindah-name">{t("pindah.customer")}</Label><Input id="pindah-name" value={name} onChange={(event) => setName(event.target.value)} required maxLength={120} /></div>
						<div className="space-y-1.5">
							<Label htmlFor="pindah-domain">{t("pindah.domain")}</Label>
							<select id="pindah-domain" className="h-10 w-full rounded-md border border-neutral-200 bg-white px-3 text-sm" value={chosenDomain} onChange={(event) => setDomainId(event.target.value)}>
								{domains.map((domain) => <option key={domain.id} value={domain.id}>{domain.hostname}</option>)}
							</select>
						</div>
						<Button type="submit" disabled={create.isPending || !name.trim() || !chosenDomain}>{t("pindah.create")}</Button>
					</form>
					{create.error && <p role="alert" className="mt-3 text-sm text-red-700">{create.error.message}</p>}
				</CardContent>
			</Card>
			{jobs.isLoading ? <SkeletonRows /> : jobs.error ? <p role="alert" className="text-sm text-red-700">{jobs.error.message}</p> : jobs.data?.jobs.length === 0 ? <p className="text-sm text-neutral-500">{t("pindah.none")}</p> : (
				<div className="space-y-2">
					{jobs.data?.jobs.map((job) => (
						<button key={job.id} type="button" onClick={() => setSelected(job.id)} className="flex w-full items-center justify-between gap-3 rounded-2xl bg-white px-5 py-4 text-left hover:bg-neutral-50">
							<span className="min-w-0"><span className="block truncate font-medium text-neutral-900">{job.name}</span><span className="block truncate text-xs text-neutral-500">{job.domainHostname} · {t("pindah.mailboxes", { count: job.rowCount })}</span></span>
							<Badge variant={job.phase === "completed" ? "success" : "secondary"}>{t(`pindah.phase.${job.phase}`)}</Badge>
						</button>
					))}
				</div>
			)}
		</div>
	);
}
