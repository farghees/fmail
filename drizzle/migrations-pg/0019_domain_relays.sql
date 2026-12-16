CREATE TABLE "domain_relays" (
	"domain_id" text PRIMARY KEY NOT NULL,
	"secret_enc" text NOT NULL,
	"created_at" bigint NOT NULL,
	CONSTRAINT "domain_relays_domain_id_domains_id_fk" FOREIGN KEY ("domain_id") REFERENCES "domains"("id") ON DELETE cascade
);
