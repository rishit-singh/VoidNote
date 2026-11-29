CREATE TABLE "inference_usage" (
  "workspace_id" uuid NOT NULL CONSTRAINT "inference_usage_workspace_id_workspaces_id_fk" REFERENCES "workspaces"("id"),
  "request_id" uuid NOT NULL,
  "model" text NOT NULL,
  "input_token_bound" integer NOT NULL,
  "max_output_tokens" integer NOT NULL,
  "input_tokens" integer,
  "output_tokens" integer,
  "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  "settled_at" timestamp(3) with time zone,
  CONSTRAINT "inference_usage_workspace_id_request_id_pk" PRIMARY KEY ("workspace_id", "request_id"),
  CONSTRAINT "inference_usage_model" CHECK (length("model") BETWEEN 1 AND 256),
  CONSTRAINT "inference_usage_bounds" CHECK ("input_token_bound" >= 0 AND "max_output_tokens" >= 0),
  CONSTRAINT "inference_usage_settlement" CHECK (
    ("settled_at" IS NULL AND "input_tokens" IS NULL AND "output_tokens" IS NULL)
    OR ("settled_at" IS NOT NULL AND "input_tokens" IS NOT NULL AND "output_tokens" IS NOT NULL
      AND "input_tokens" >= 0 AND "output_tokens" >= 0)
  )
);
--> statement-breakpoint
CREATE TABLE "service_usage" (
  "workspace_id" uuid NOT NULL CONSTRAINT "service_usage_workspace_id_workspaces_id_fk" REFERENCES "workspaces"("id"),
  "provider" text NOT NULL,
  "operation_id" uuid NOT NULL,
  "maximum_units" bigint,
  "actual_units" bigint,
  "created_at" timestamp(3) with time zone DEFAULT now() NOT NULL,
  "settled_at" timestamp(3) with time zone,
  CONSTRAINT "service_usage_workspace_id_provider_operation_id_pk" PRIMARY KEY ("workspace_id", "provider", "operation_id"),
  CONSTRAINT "service_usage_provider" CHECK ("provider" IN ('firecrawl', 'composio')),
  CONSTRAINT "service_usage_estimate" CHECK ("maximum_units" IS NULL OR "maximum_units" BETWEEN 0 AND 9007199254740991),
  CONSTRAINT "service_usage_settlement" CHECK (
    ("actual_units" IS NULL AND "settled_at" IS NULL)
    OR ("actual_units" IS NOT NULL AND "actual_units" BETWEEN 0 AND 9007199254740991 AND "settled_at" IS NOT NULL)
  )
);
--> statement-breakpoint
ALTER TABLE "inference_usage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "service_usage" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Execution identity and complete provider receipts are permanent evidence.
CREATE OR REPLACE FUNCTION protect_usage_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'usage receipts cannot be deleted or truncated' USING ERRCODE = '23514';
  END IF;
  IF OLD.settled_at IS NOT NULL OR NEW.settled_at IS NULL THEN
    RAISE EXCEPTION 'usage receipts allow only complete settlement' USING ERRCODE = '23514';
  END IF;
  IF TG_TABLE_NAME = 'inference_usage' THEN
    IF (to_jsonb(NEW) - ARRAY['input_tokens','output_tokens','settled_at'])
      IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['input_tokens','output_tokens','settled_at']) THEN
      RAISE EXCEPTION 'inference usage identity is immutable' USING ERRCODE = '23514';
    END IF;
  ELSE
    IF (to_jsonb(NEW) - ARRAY['actual_units','settled_at'])
      IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['actual_units','settled_at']) THEN
      RAISE EXCEPTION 'service usage identity is immutable' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER inference_usage_immutable BEFORE UPDATE OR DELETE ON "inference_usage"
  FOR EACH ROW EXECUTE FUNCTION protect_usage_receipt();
CREATE TRIGGER inference_usage_no_truncate BEFORE TRUNCATE ON "inference_usage"
  FOR EACH STATEMENT EXECUTE FUNCTION protect_usage_receipt();
CREATE TRIGGER service_usage_immutable BEFORE UPDATE OR DELETE ON "service_usage"
  FOR EACH ROW EXECUTE FUNCTION protect_usage_receipt();
CREATE TRIGGER service_usage_no_truncate BEFORE TRUNCATE ON "service_usage"
  FOR EACH STATEMENT EXECUTE FUNCTION protect_usage_receipt();
