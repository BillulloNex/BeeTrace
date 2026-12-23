import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { api } from "../api";
import { Button } from "../catalyst/button";

/** Shown on every page while some upload could not be stored. */
export function LostUploads() {
  const client = useQueryClient();
  const lost = useQuery({ queryKey: ["dead-letters"], queryFn: api.deadLetters, staleTime: 60_000, refetchInterval: 60_000 });
  const replay = useMutation({
    mutationFn: api.replayDeadLetters,
    onSettled: () => client.invalidateQueries({ queryKey: ["dead-letters"] }),
  });
  const rows = lost.data?.data ?? [];
  if (rows.length === 0) return null;
  const open = rows.filter((r) => r.status === "open");
  return (
    <div role="alert" className="mb-4 flex flex-wrap items-center gap-3 rounded-lg border border-border p-3 text-label">
      <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-red-500" />
      <p className="min-w-0 flex-1 text-foreground">
        {open.length > 0
          ? `${open.length} upload${open.length === 1 ? "" : "s"} could not be stored, so some traces are missing or incomplete. Replaying works for 30 days after the upload.`
          : `Replaying ${rows.length} upload${rows.length === 1 ? "" : "s"}…`}
        {replay.error ? ` Replay failed: ${replay.error.message}` : null}
      </p>
      {open.length > 0 ? (
        <Button outline disabled={replay.isPending} onClick={() => replay.mutate()}>
          Replay
        </Button>
      ) : null}
    </div>
  );
}
