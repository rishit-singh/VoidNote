CREATE TABLE "summary_research_targets" (
	"workspace_id" uuid NOT NULL,
	"summary_id" uuid NOT NULL,
	"key" text NOT NULL,
	"kind" text NOT NULL,
	"status" text NOT NULL,
	"target_keys" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"person_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"command_id" uuid,
	"run_id" uuid,
	"payload" jsonb,
	"policy" jsonb,
	"reason" text,
	"created_at" timestamp (3) with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "summary_research_targets_workspace_id_summary_id_key_pk" PRIMARY KEY("workspace_id","summary_id","key"),
	CONSTRAINT "summary_research_target_kind" CHECK ("summary_research_targets"."kind" in ('person','claim','assignment','coverage')),
	CONSTRAINT "summary_research_target_status" CHECK ("summary_research_targets"."status" in ('pending','admitted','unresolved','no-checkable-claims','blocked','obsolete','incomplete','complete','historical')),
	CONSTRAINT "summary_research_target_payload_bound" CHECK ("summary_research_targets"."payload" is null or octet_length("summary_research_targets"."payload"::text) <= 50000)
);
--> statement-breakpoint
ALTER TABLE "summary_research_targets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "note_summaries" ADD COLUMN "research_targets" jsonb;--> statement-breakpoint
ALTER TABLE "summary_research_targets" ADD CONSTRAINT "summary_research_targets_workspace_id_summary_id_note_summaries_workspace_id_id_fk" FOREIGN KEY ("workspace_id","summary_id") REFERENCES "public"."note_summaries"("workspace_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "summary_research_targets" ADD CONSTRAINT "summary_research_targets_workspace_id_run_id_research_runs_workspace_id_id_fk" FOREIGN KEY ("workspace_id","run_id") REFERENCES "public"."research_runs"("workspace_id","id") ON DELETE no action ON UPDATE no action;