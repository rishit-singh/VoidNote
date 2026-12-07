import { Badge } from "@/components/ui/badge";
import type { ResearchFinding } from "@/contracts/research";

const labels: Record<ResearchFinding["status"], string> = {
  supported: "Supported",
  "not-found": "Not found",
  ambiguous: "Ambiguous",
  conflicting: "Conflicting",
};

function safeSourceUrl(value: string) {
  try {
    const url = new URL(value);
    return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : null;
  } catch {
    return null;
  }
}

export function ResearchFindings({ findings }: { findings: ResearchFinding[] }) {
  return (
    <div className="flex flex-col gap-[22px]">
      {findings.map((finding) => (
        <article key={finding.key} className="flex min-w-0 flex-col gap-2">
          <h3 className="text-[12px] font-medium leading-[19px] text-vn-muted">
            {finding.question}
          </h3>
          {finding.answer && (
            <p className="whitespace-pre-wrap break-words text-[21px] font-medium leading-[30px] tracking-[-0.02em] [@media(max-width:760px)]:text-[17px] [@media(max-width:760px)]:leading-[26px]">
              {finding.answer}
            </p>
          )}
          <div className="flex items-start gap-3">
            <Badge variant="secondary" className="mt-1 shrink-0">
              {labels[finding.status]}
            </Badge>
            <p className="whitespace-pre-wrap break-words text-sm leading-[22px] text-muted-foreground">
              {finding.explanation}
            </p>
          </div>
          {finding.citations.length > 0 && (
            <details className="text-sm">
              <summary className="cursor-pointer text-[12px] leading-4 text-muted-foreground">
                Sources ({finding.citations.length})
              </summary>
              <ol className="mt-2 flex list-decimal flex-col gap-2 pl-4">
                {finding.citations.map((citation, index) => {
                  const href = safeSourceUrl(citation.url);
                  return (
                    <li key={`${citation.sourceId}:${index}`} className="min-w-0">
                      {href ? (
                        <a
                          href={href}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="break-all text-[12px] leading-4 underline underline-offset-4"
                        >
                          {citation.url}
                        </a>
                      ) : (
                        <span className="break-all text-[12px] leading-4">{citation.url}</span>
                      )}
                      <blockquote className="my-2 whitespace-pre-wrap break-words border-l-2 border-vn-stroke-strong pl-4">
                        {citation.excerpt}
                      </blockquote>
                      <p className="text-xs text-muted-foreground">
                        Retrieved{" "}
                        <time dateTime={citation.retrievedAt}>
                          {new Date(citation.retrievedAt).toLocaleDateString()}
                        </time>
                        {citation.asOf && (
                          <>
                            {" "}
                            · As of{" "}
                            <time dateTime={citation.asOf}>
                              {new Date(citation.asOf).toLocaleDateString()}
                            </time>
                          </>
                        )}
                      </p>
                    </li>
                  );
                })}
              </ol>
            </details>
          )}
        </article>
      ))}
    </div>
  );
}
