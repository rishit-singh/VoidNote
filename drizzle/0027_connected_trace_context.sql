ALTER TABLE "analysis_jobs" ADD COLUMN "trace_context" jsonb;--> statement-breakpoint
ALTER TABLE "application_events" ADD COLUMN "trace_context" jsonb;--> statement-breakpoint
ALTER TABLE "assistant_turns" ADD COLUMN "trace_context" jsonb;--> statement-breakpoint
ALTER TABLE "conversation_summary_jobs" ADD COLUMN "trace_context" jsonb;--> statement-breakpoint
ALTER TABLE "research_runs" ADD COLUMN "trace_context" jsonb;