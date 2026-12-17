import { ChevronLeft } from "lucide-react";
import { useParams } from "react-router-dom";
import { Heading } from "../catalyst/heading";
import { Link } from "../catalyst/link";
import { DimList } from "../components/dim-list";
import { useProject } from "../components/layout";
import { TracesTable } from "../components/traces-table";
import { RangePicker, useRange } from "../components/time-range";

export function SessionsPage() {
  const { projectId } = useProject();
  const range = useRange("7d");
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-4">
        <Heading>Sessions</Heading>
        <div className="min-w-0 max-w-full">
          <RangePicker range={range} />
        </div>
      </div>
      <DimList
        projectId={projectId}
        dim="session"
        from={range.from}
        to={range.to}
        title="Sessions"
        hrefFor={(v) => `/project/${projectId}/sessions/${encodeURIComponent(v)}`}
        emptyHint="Sessions come from the session.id / langfuse.session.id attribute on your spans."
      />
    </>
  );
}

export function SessionDetailPage() {
  const { projectId } = useProject();
  const { sessionId = "" } = useParams();
  return (
    <>
      <Link href={`/project/${projectId}/sessions`} className="inline-flex items-center gap-1 text-label text-muted-foreground transition-colors hover:text-foreground">
        <ChevronLeft className="size-4 text-muted-icon" />
        Sessions
      </Link>
      <Heading className="mt-4 break-all">Session {sessionId}</Heading>
      <TracesTable filter={{ projectId, sessionId }} />
    </>
  );
}
