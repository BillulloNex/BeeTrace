import { ChevronLeftIcon } from "@heroicons/react/16/solid";
import { useQuery } from "@tanstack/react-query";
import { useParams } from "react-router-dom";
import { api } from "../api";
import { Heading, Subheading } from "../catalyst/heading";
import { Link } from "../catalyst/link";
import { DimList } from "../components/dim-list";
import { useProject } from "../components/layout";
import { TracesTable } from "../components/traces-table";
import { Stat } from "../components/ui";
import { RangePicker, useRange } from "../components/time-range";
import { fmtNum, fmtUsd } from "../format";

export function UsersPage() {
  const { projectId } = useProject();
  const range = useRange("30d");
  return (
    <>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <Heading>Users</Heading>
        <div className="min-w-0 max-w-full">
          <RangePicker range={range} />
        </div>
      </div>
      <DimList
        projectId={projectId}
        dim="user"
        from={range.from}
        to={range.to}
        title="Users"
        hrefFor={(v) => `/project/${projectId}/users/${encodeURIComponent(v)}`}
        emptyHint="Users come from the user.id / langfuse.user.id attribute on your spans."
      />
    </>
  );
}

export function UserDetailPage() {
  const { projectId } = useProject();
  const { userId = "" } = useParams();
  const range = useRange("30d");
  const stats = useQuery({
    queryKey: ["top", projectId, "user", range.from, range.to, 500],
    queryFn: () => api.top({ projectId, dim: "user", from: range.from, to: range.to, limit: 500 }),
  });
  const me = stats.data?.data.find((u) => u.value === userId);
  return (
    <>
      <Link href={`/project/${projectId}/users`} className="inline-flex items-center gap-2 text-sm/6 text-zinc-500 dark:text-zinc-400">
        <ChevronLeftIcon className="size-4 fill-zinc-400 dark:fill-zinc-500" />
        Users
      </Link>
      <div className="mt-4 flex flex-wrap items-end justify-between gap-4">
        <Heading className="break-all">{userId}</Heading>
        <div className="min-w-0 max-w-full">
          <RangePicker range={range} />
        </div>
      </div>
      <div className="mt-8 grid gap-8 sm:grid-cols-2 xl:grid-cols-4">
        <Stat title="Cost" value={stats.isLoading ? "…" : fmtUsd(me?.cost)} />
        <Stat title="Tokens" value={stats.isLoading ? "…" : fmtNum(me?.total_tokens)} />
        <Stat title="LLM calls" value={stats.isLoading ? "…" : fmtNum(me?.generations)} />
        <Stat title="Errors" value={stats.isLoading ? "…" : fmtNum(me?.errors)} />
      </div>
      <Subheading className="mt-14">Traces</Subheading>
      <TracesTable filter={{ projectId, userId, from: range.from, to: range.to }} />
    </>
  );
}
