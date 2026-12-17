import { useState } from "react";
import { Badge } from "../catalyst/badge";
import { Button } from "../catalyst/button";

type Message = { role?: string; content?: unknown; [k: string]: unknown };

function parse(text: string | null): unknown {
  if (text === null) return null;
  const t = text.trim();
  if (t.startsWith("{") || t.startsWith("[") || t.startsWith('"')) {
    try {
      return JSON.parse(t);
    } catch {
      return text;
    }
  }
  return text;
}

function asMessages(v: unknown): Message[] | null {
  let list: unknown[] | null = null;
  if (Array.isArray(v)) list = v;
  else if (v && typeof v === "object" && Array.isArray((v as { messages?: unknown }).messages)) {
    list = (v as { messages: unknown[] }).messages;
  } else if (v && typeof v === "object" && "role" in (v as object)) list = [v]; // a single message
  if (!list || list.length === 0) return null;
  return list.every((m) => m && typeof m === "object" && "role" in (m as object)) ? (list as Message[]) : null;
}

const ROLE_COLOR: Record<string, React.ComponentProps<typeof Badge>["color"]> = {
  system: "zinc",
  user: "blue",
  assistant: "fuchsia",
  tool: "lime",
};

function Part({ part }: { part: unknown }) {
  if (typeof part === "string") return <p className="whitespace-pre-wrap">{part}</p>;
  if (part && typeof part === "object") {
    const p = part as Record<string, unknown>;
    if (p.type === "text" && typeof p.text === "string") return <p className="whitespace-pre-wrap">{p.text}</p>;
    if (p.type === "tool_use" || p.type === "tool-call" || p.type === "function") {
      return (
        <div className="rounded-md bg-info-subtle p-2">
          <div className="mb-1 text-xs font-medium text-info-foreground">Tool call · {String(p.name ?? p.toolName ?? "")}</div>
          <Json value={p.input ?? p.args ?? p.arguments ?? p} />
        </div>
      );
    }
    if (p.type === "tool_result" || p.type === "tool-result") {
      return (
        <div className="rounded-md bg-nested p-2">
          <div className="mb-1 text-column text-muted-foreground">Tool result</div>
          {Array.isArray(p.content) ? (p.content as unknown[]).map((c, i) => <Part key={i} part={c} />) : <Part part={p.content ?? p.output} />}
        </div>
      );
    }
  }
  return <Json value={part} />;
}

/** OpenAI-style `tool_calls` ({ function: { name, arguments } }) and plain { name, input } calls. */
function ToolCalls({ calls }: { calls: unknown[] }) {
  return (
    <>
      {calls.map((c, i) => {
        const call = (c ?? {}) as Record<string, unknown>;
        const fn = (call.function ?? {}) as Record<string, unknown>;
        const name = String(fn.name ?? call.name ?? "");
        let args: unknown = fn.arguments ?? call.arguments ?? call.input ?? call.args;
        if (typeof args === "string") {
          try {
            args = JSON.parse(args);
          } catch {
            // keep the raw string
          }
        }
        return (
          <div key={i} className="rounded-md bg-info-subtle p-2">
            <div className="mb-1 text-xs font-medium text-info-foreground">Tool call · {name}</div>
            {args !== undefined && args !== null && !(typeof args === "object" && Object.keys(args as object).length === 0) ? (
              <Json value={args} />
            ) : null}
          </div>
        );
      })}
    </>
  );
}

/** Reasoning blocks: [{ type: "thinking", content | thinking | text }] or a string. */
function Thinking({ value }: { value: unknown }) {
  const items = Array.isArray(value) ? value : [value];
  const text = items
    .map((t) =>
      typeof t === "string" ? t : String((t as Record<string, unknown>)?.content ?? (t as Record<string, unknown>)?.thinking ?? (t as Record<string, unknown>)?.text ?? ""),
    )
    .filter(Boolean)
    .join("\n\n");
  if (!text) return null;
  return (
    <details className="rounded-md bg-nested p-2">
      <summary className="cursor-pointer text-column text-muted-foreground">Thinking</summary>
      <p className="mt-2 text-body-sm whitespace-pre-wrap text-muted-foreground">{text}</p>
    </details>
  );
}

function MessageBody({ m }: { m: Message }) {
  const known = new Set(["role", "content", "tool_calls", "tool_results", "thinking", "reasoning", "name", "tool_call_id", "id"]);
  const results = Array.isArray(m.tool_results) ? (m.tool_results as Record<string, unknown>[]) : [];
  const extra = Object.fromEntries(Object.entries(m).filter(([k]) => !known.has(k)));
  return (
    <div className="space-y-2 pl-1">
      {m.thinking !== undefined || m.reasoning !== undefined ? <Thinking value={m.thinking ?? m.reasoning} /> : null}
      {Array.isArray(m.content) ? (
        (m.content as unknown[]).map((c, j) => <Part key={j} part={c} />)
      ) : m.content !== undefined && m.content !== null && m.content !== "" ? (
        <Part part={m.content} />
      ) : null}
      {Array.isArray(m.tool_calls) ? <ToolCalls calls={m.tool_calls} /> : null}
      {results.map((r, i) => (
        <div key={i} className="rounded-md bg-nested p-2">
          <div className="mb-1 text-column text-muted-foreground">
            Tool result{r.tool_name || r.name ? ` · ${String(r.tool_name ?? r.name)}` : ""}
            {r.is_error ? " · error" : ""}
          </div>
          <Part part={r.content ?? r.output ?? r.result ?? ""} />
        </div>
      ))}
      {Object.keys(extra).length > 0 ? <Json value={extra} /> : null}
    </div>
  );
}

function Json({ value }: { value: unknown }) {
  return (
    <pre className="overflow-x-auto font-mono text-xs/5 whitespace-pre-wrap text-foreground">
      {typeof value === "string" ? value : JSON.stringify(value, null, 2)}
    </pre>
  );
}

const COLLAPSE_AT = 12;

export function IOView({ label, text, truncated }: { label: string; text: string | null; truncated?: boolean }) {
  const [raw, setRaw] = useState(false);
  const [all, setAll] = useState(false);
  if (text === null || text === "") return null;
  const value = parse(text);
  const messages = asMessages(value);
  const shown = messages && !all && messages.length > COLLAPSE_AT ? messages.slice(-COLLAPSE_AT) : messages;

  return (
    <section className="rounded-xl bg-card shadow-raised">
      <div className="flex items-center justify-between border-b border-separator px-3 py-1">
        <span className="text-column text-foreground">{label}</span>
        <div className="flex items-center gap-1">
          {truncated ? <Badge color="amber">truncated</Badge> : null}
          {messages ? (
            <Button plain onClick={() => setRaw(!raw)}>
              {raw ? "Formatted" : "JSON"}
            </Button>
          ) : null}
        </div>
      </div>
      <div className="max-h-[36rem] overflow-y-auto p-3 text-body">
        {messages && !raw ? (
          <div className="space-y-3">
            {messages.length > (shown?.length ?? 0) ? (
              <Button plain onClick={() => setAll(true)}>
                Show {messages.length - (shown?.length ?? 0)} earlier messages
              </Button>
            ) : null}
            {shown!.map((m, i) => (
              <div key={i} className="space-y-1.5">
                <Badge color={ROLE_COLOR[String(m.role)] ?? "zinc"}>{String(m.role)}</Badge>
                <MessageBody m={m} />
              </div>
            ))}
          </div>
        ) : typeof value === "string" ? (
          <p className="whitespace-pre-wrap">{value}</p>
        ) : (
          <Json value={value} />
        )}
      </div>
    </section>
  );
}
