import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Badge } from "../catalyst/badge";
import { Button } from "../catalyst/button";
import { Text } from "../catalyst/text";

/** Mastra's KpiCard: a raised card with a muted label over the figure. */
export function Stat({ title, value, detail }: { title: string; value: string; detail?: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-1 rounded-xl bg-card px-4 py-3 shadow-raised">
      <div className="truncate text-subheading text-muted-foreground">{title}</div>
      <div className="text-stat text-foreground">{value}</div>
      {detail ? <div className="truncate text-body-sm text-muted-foreground">{detail}</div> : null}
    </div>
  );
}

export function LoadingState({ label = "Loading…" }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-body-sm text-muted-foreground" role="status">
      <span className="size-3.5 animate-spin rounded-full border-[1.5px] border-border-strong border-t-foreground" aria-hidden="true" />
      {label}
    </div>
  );
}

export function ErrorState({ error }: { error: unknown }) {
  const message = error instanceof Error ? error.message : String(error);
  return (
    <div className="my-6 flex items-start gap-2.5 rounded-xl border border-destructive-edge bg-destructive-subtle px-4 py-3 text-body-sm text-foreground">
      <span className="mt-1.5 size-2 shrink-0 rounded-full bg-destructive-indicator" aria-hidden="true" />
      <span className="min-w-0 break-words">{message}</span>
    </div>
  );
}

export function EmptyState({ title, children }: { title: string; children?: React.ReactNode }) {
  return (
    <div className="my-6 flex flex-col items-center rounded-xl border border-dashed border-border-strong px-6 py-12 text-center">
      <div className="text-subheading text-foreground">{title}</div>
      {children ? <div className="mt-1 max-w-md text-body-sm text-muted-foreground">{children}</div> : null}
    </div>
  );
}

export function CopyButton({ value, label = "Copy" }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      plain
      onClick={async () => {
        await navigator.clipboard.writeText(value);
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      }}
    >
      {copied ? <Check /> : <Copy />}
      {copied ? "Copied" : label}
    </Button>
  );
}

export function CodeBlock({ code }: { code: string }) {
  return (
    <div className="relative rounded-lg bg-nested shadow-inset">
      <div className="absolute top-1 right-1">
        <CopyButton value={code} />
      </div>
      <pre className="overflow-x-auto p-4 pr-24 font-mono text-xs/5 text-foreground">{code}</pre>
    </div>
  );
}

const TYPE_COLORS: Record<string, React.ComponentProps<typeof Badge>["color"]> = {
  GENERATION: "fuchsia",
  AGENT: "blue",
  TOOL: "lime",
  SPAN: "zinc",
  EVENT: "zinc",
  CHAIN: "cyan",
  RETRIEVER: "emerald",
  EMBEDDING: "amber",
  EVALUATOR: "pink",
  GUARDRAIL: "orange",
};

export function TypeBadge({ type }: { type: string }) {
  return <Badge color={TYPE_COLORS[type] ?? "zinc"}>{type.charAt(0) + type.slice(1).toLowerCase()}</Badge>;
}

export function LevelBadge({ level }: { level: string }) {
  if (level === "ERROR") return <Badge color="red">Error</Badge>;
  if (level === "WARNING") return <Badge color="amber">Warning</Badge>;
  return null;
}
