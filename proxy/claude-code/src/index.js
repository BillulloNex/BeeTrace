// Cloudflare Worker: Claude Code OTLP traces -> BeeTrace, with a copy to Langfuse.
// Rewrites Claude Code span attributes into the fields both of them display
// (input/output, usage, model, user, session) and holds the Langfuse keys
// so they are never distributed to employee machines.
//
// Mirror: when MIRROR_BASE_URL is set (Langfuse), every transformed request is also
// sent there in the background with the same keys. The client only ever sees the
// primary (LANGFUSE_BASE_URL) response, so the mirror can't break tracing.

const okEmpty = () =>
  new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === 'GET' && url.pathname === '/health') {
      return new Response('ok');
    }
    if (request.method !== 'POST') {
      return new Response('method not allowed', { status: 405 });
    }
    if (!authorized(request, env)) {
      return new Response('unauthorized', { status: 401 });
    }

    // Langfuse only ingests traces. Accept and drop other signals so a
    // misconfigured client does not retry forever.
    if (url.pathname.endsWith('/v1/logs') || url.pathname.endsWith('/v1/metrics')) {
      return okEmpty();
    }
    if (!url.pathname.endsWith('/v1/traces')) {
      return new Response('not found', { status: 404 });
    }

    const upstream = `${env.LANGFUSE_BASE_URL.replace(/\/$/, '')}/api/public/otel/v1/traces`;
    const headers = {
      authorization: 'Basic ' + btoa(`${env.LANGFUSE_PUBLIC_KEY}:${env.LANGFUSE_SECRET_KEY}`),
    };
    const contentType = request.headers.get('content-type') || '';
    const encoding = (request.headers.get('content-encoding') || '').toLowerCase();

    let body;
    if (contentType.includes('json')) {
      let raw = request.body;
      if (encoding === 'gzip') raw = raw.pipeThrough(new DecompressionStream('gzip'));
      const payload = JSON.parse(await new Response(raw).text());
      transformPayload(payload);
      body = JSON.stringify(payload);
      headers['content-type'] = 'application/json';
    } else {
      // Protobuf: forward untouched (no rewriting possible without a decoder).
      body = await request.arrayBuffer();
      headers['content-type'] = contentType || 'application/x-protobuf';
      if (encoding) headers['content-encoding'] = encoding;
    }

    if (env.MIRROR_BASE_URL) ctx.waitUntil(mirror(env, headers, body));

    const res = await fetch(upstream, { method: 'POST', headers, body });
    return new Response(await res.text(), {
      status: res.status,
      headers: { 'content-type': res.headers.get('content-type') || 'application/json' },
    });
  },
};

async function mirror(env, headers, body) {
  const target = `${env.MIRROR_BASE_URL.replace(/\/$/, '')}/api/public/otel/v1/traces`;
  try {
    const res = await fetch(target, { method: 'POST', headers, body });
    if (!res.ok) console.error(`mirror ${target} -> HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  } catch (err) {
    console.error(`mirror ${target} failed: ${err}`);
  }
}

function authorized(request, env) {
  if (!env.INGEST_TOKEN) return false;
  const auth = request.headers.get('authorization') || '';
  return timingSafeEqual(auth, `Bearer ${env.INGEST_TOKEN}`);
}

function timingSafeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- attribute helpers (OTLP/JSON) ----------

function anyValue(v) {
  if (!v) return undefined;
  if ('stringValue' in v) return v.stringValue;
  if ('intValue' in v) return String(v.intValue);
  if ('doubleValue' in v) return String(v.doubleValue);
  if ('boolValue' in v) return String(v.boolValue);
  return undefined;
}

function getAttr(attrs, key) {
  const hit = (attrs || []).find((a) => a.key === key);
  return hit ? anyValue(hit.value) : undefined;
}

function setAttr(attrs, key, value) {
  if (value === undefined || value === null || value === '') return;
  const v = Array.isArray(value)
    ? { arrayValue: { values: value.map((s) => ({ stringValue: String(s) })) } }
    : { stringValue: String(value) };
  const hit = attrs.find((a) => a.key === key);
  if (hit) hit.value = v;
  else attrs.push({ key, value: v });
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function compact(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) if (v !== undefined && v !== '') out[k] = v;
  return Object.keys(out).length ? out : undefined;
}

// ---------- transform ----------

export function transformPayload(payload) {
  for (const rs of payload.resourceSpans || []) {
    const resAttrs = rs.resource?.attributes || [];
    const service = getAttr(resAttrs, 'service.name');
    for (const ss of rs.scopeSpans || []) {
      for (const span of ss.spans || []) {
        span.attributes ||= [];
        transformSpan(span, service);
      }
    }
  }
  return payload;
}

function transformSpan(span, service) {
  const a = span.attributes;
  const type = getAttr(a, 'span.type');
  const isRoot = !span.parentSpanId;

  // Identity: show the real email instead of the hashed user.id.
  const email = getAttr(a, 'user.email');
  if (email) {
    setAttr(a, 'user.id', email);
    setAttr(a, 'langfuse.user.id', email);
  }
  const session = getAttr(a, 'session.id');
  if (session) setAttr(a, 'langfuse.session.id', session);

  if (type === 'interaction') {
    const prompt = getAttr(a, 'new_context') || getAttr(a, 'user_prompt');
    setAttr(a, 'langfuse.observation.type', 'agent');
    setAttr(a, 'langfuse.observation.input', prompt);
    if (isRoot) setAttr(a, 'langfuse.trace.input', prompt);
  } else if (type === 'llm_request') {
    const model = getAttr(a, 'model') || getAttr(a, 'gen_ai.request.model');
    const usage = {
      input: num(getAttr(a, 'input_tokens')),
      output: num(getAttr(a, 'output_tokens')),
      cache_read_input_tokens: num(getAttr(a, 'cache_read_tokens')),
      cache_creation_input_tokens: num(getAttr(a, 'cache_creation_tokens')),
    };
    setAttr(a, 'langfuse.observation.type', 'generation');
    setAttr(a, 'langfuse.observation.model.name', model);
    setAttr(a, 'langfuse.observation.usage_details', JSON.stringify(usage));
    // Content only exists under detailed beta tracing.
    setAttr(a, 'langfuse.observation.input', getAttr(a, 'new_context'));
    setAttr(
      a,
      'langfuse.observation.output',
      getAttr(a, 'response.model_output') ||
        JSON.stringify(compact({ stop_reason: getAttr(a, 'stop_reason'), output_tokens: usage.output })),
    );
  } else if (type === 'tool') {
    const tool = getAttr(a, 'tool_name');
    const input =
      getAttr(a, 'tool_input') ||
      JSON.stringify(
        compact({
          tool,
          file_path: getAttr(a, 'file_path'),
          command: getAttr(a, 'full_command'),
          skill: getAttr(a, 'skill_name'),
          subagent_type: getAttr(a, 'subagent_type'),
        }) || {},
      );
    setAttr(a, 'langfuse.observation.type', 'tool');
    setAttr(a, 'langfuse.observation.input', input);
    setAttr(a, 'langfuse.observation.output', toolOutput(span) || getAttr(a, 'new_context'));
  } else if (type === 'tool.blocked_on_user') {
    const decision = getAttr(a, 'decision');
    const source = getAttr(a, 'source');
    if (decision) setAttr(a, 'langfuse.observation.output', source ? `${decision} (${source})` : decision);
  } else if (type === 'tool.execution') {
    setAttr(a, 'langfuse.observation.output', getAttr(a, 'success') === 'false' ? 'failed' : 'success');
  }

  if (isRoot) {
    const tags = [service, getAttr(a, 'terminal.type')].filter(Boolean);
    // A root that is not a prompt comes from a headless SDK run with no
    // interaction span; label it so it is easy to filter.
    if (type !== 'interaction') {
      tags.push('no-prompt-span');
      const label = type === 'tool' ? getAttr(a, 'tool_name') : type === 'llm_request' ? 'LLM call' : span.name;
      setAttr(a, 'langfuse.trace.name', `(sdk) ${label}`);
    } else {
      setAttr(a, 'langfuse.trace.name', 'prompt');
    }
    setAttr(a, 'langfuse.trace.tags', tags);
  }
}

function toolOutput(span) {
  const ev = (span.events || []).find((e) => e.name === 'tool.output');
  if (!ev) return undefined;
  const ea = ev.attributes || [];
  return getAttr(ea, 'output') || getAttr(ea, 'content') || getAttr(ea, 'diff');
}
