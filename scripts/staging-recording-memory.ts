import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { z } from "zod";

// Persistence evidence only. The staging project, actor and workspace are fixed.
// No memory content, source quotes or credentials are returned to the caller.
export function persistedSourceMemories(
  session: { workspace: { id: string }; user: { id: string } },
  noteId: string,
  summaryId: string,
  sourceIds: string[],
) {
  assert.equal(session.workspace.id, "094563d2-f5ad-4a0f-ad8e-c9a9a5d4f533");
  assert.equal(session.user.id, "3763da7d-2751-4a87-a854-90711bc73a84");
  const literal = (value: string) => `'${z.uuid().parse(value)}'`;
  const ids = [...new Set([noteId, summaryId, ...sourceIds])].map(literal);
  const workspace = literal(session.workspace.id);
  const actor = literal(session.user.id);
  const sql = `
    with runs as (
      select id from research_runs
      where workspace_id = ${workspace} and actor_id = ${actor}
        and (note_id = ${literal(noteId)} or payload #>> '{summaryOrigin,summaryId}' = ${literal(summaryId)})
    ), findings as (
      select f.* from research_run_findings f join runs r on r.id = f.run_id
      where f.workspace_id = ${workspace}
    ), ids as (
      select unnest(array[${ids.join(",")}]) as id
      union select id::text from runs
      union select id::text from findings
    )
    select distinct m.id, m.subject_id,
      case when s->>'kind' = 'research-finding'
          and s->>'researchRunId' = f.run_id::text
          and s->>'researchReportVersion' = 'research-report-v1'
          and s->>'researchReportDigest' ~ '^[a-f0-9]{64}$'
          and s->>'researchFindingDigest' ~ '^[a-f0-9]{64}$'
          and f.outcome = 'supported' and f.classification = 'direct-evidence'
          and m.content = f.statement and m.kind = 'claim'
          and m.provenance = 'source-supported' and m.status = 'active'
          and (m.expires_at is null or m.expires_at > now())
        then f.id end as supported_finding_id
    from assistant_memories m cross join lateral jsonb_array_elements(m.sources) as s
    left join findings f on f.id::text = s->>'id'
    where m.workspace_id = ${workspace} and m.actor_id = ${actor}
      and exists (select 1 from jsonb_each_text(s) field join ids on ids.id = field.value)
  `;
  const output = execFileSync(
    "bun",
    [
      "x",
      "--no-install",
      "supabase",
      "db",
      "query",
      "--remote=csmrsgywdosnrcfmnmuj",
      "--read-only",
      "--output",
      "json",
      sql,
    ],
    { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "pipe"] },
  );
  return z
    .object({
      rows: z.array(
        z.object({
          id: z.uuid(),
          subject_id: z.uuid().nullable(),
          supported_finding_id: z.uuid().nullable(),
        }),
      ),
    })
    .parse(JSON.parse(output)).rows;
}
