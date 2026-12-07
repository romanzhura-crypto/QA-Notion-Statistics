// Cloudflare Worker — minimal edge adapter (board #171, architecture B).
// Role: (1) verify Notion webhook HMAC, (2) forward events to GitHub Actions
// via repository_dispatch, (3) serve the widget "Обновить данные" button as a
// CORS relay to workflow_dispatch (replaces github-sync-notion-proxy on QA VM).
// NO business logic here. GitHub Actions owns all Notion writes.
//
// Secrets (wrangler secret put ...):
//   GH_PAT              — GitHub PAT, minimal scope: actions:write (+ contents:read)
//   VERIFICATION_TOKEN  — Notion webhook verification_token (optional in setup mode)
// Vars:
//   GH_OWNER            — default romanzhura-crypto
//   GH_REPO             — default QA-Notion-Statistics
//   SYNC_WORKFLOW       — default release-widgets.yml (job "Sync Notion")

const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "content-type",
};

function json(obj, status) {
  return new Response(JSON.stringify(obj), {
    status: status || 200,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });
}

async function hmacHex(secret, body) {
  const key = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function ghApi(env, method, path, body) {
  const owner = env.GH_OWNER || "romanzhura-crypto";
  const repo = env.GH_REPO || "QA-Notion-Statistics";
  const res = await fetch("https://api.github.com" + path, {
    method,
    headers: {
      "authorization": "Bearer " + env.GH_PAT,
      "accept": "application/vnd.github+json",
      "user-agent": "status-webhook-worker",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

async function handleNotion(env, raw, request) {
  let body;
  try { body = JSON.parse(raw); } catch { return json({ ok: false, error: "bad json" }, 400); }

  // 1) One-time subscription verification POST: {"verification_token": "secret_..."}
  if (body && body.verification_token && !body.type) {
    // Capture for the operator: read it once from Worker logs, then store it as
    // the VERIFICATION_TOKEN secret. Never forwarded anywhere else.
    console.log("NOTION_VERIFICATION_TOKEN (store as secret VERIFICATION_TOKEN):", body.verification_token);
    return json({ ok: true, verified: true });
  }

  // 2) HMAC-SHA256 over the raw body, signed with the verification_token.
  const token = env.VERIFICATION_TOKEN || "";
  const sig = request.headers.get("x-notion-signature") || "";
  if (token) {
    const expected = "sha256=" + await hmacHex(token, raw);
    if (sig !== expected) return json({ ok: false, error: "bad signature" }, 401);
  } else {
    console.warn("VERIFICATION_TOKEN not set — accepting without signature check (setup mode)");
  }

  // 2b) Multi-base routing (board #263): tag the event with its widget base.
  //     The webhook payload carries data_source_id (or the entity's data source);
  //     the 1C base DS id maps to target "1c", everything else = legacy "sprint".
  //     The handler (status-webhook-event.py) double-checks the tag and skips
  //     mismatches — a misrouted event can never touch the wrong LOG STATISTICS.
  const DSID_1C = env.DSID_1C || "f2be17b6-8482-82e2-9892-07777ffeaa90";
  const dsid = body.data_source_id
    || (body.entity && body.entity.data_source_id)
    || (body.parent && body.parent.id)
    || "";
  const target = String(dsid).toLowerCase() === DSID_1C.toLowerCase() ? "1c" : "sprint";

  // 2c) Gantt chain append (board #947, Plan B: integration webhooks, no UI
  //     automation). Events page.created / page.properties_updated whose parent
  //     data source is in GANTT_DS_IDS -> dispatch gantt-chain-append.yml with the
  //     page id + data source id. Dual dispatch: the status-webhook route above
  //     stays untouched. Our own PATCH re-fires properties_updated -> the script
  //     is idempotent (SKIP), so the echo run is a cheap no-op.
  const evType = String(body.type || "");
  const pageEnt = (body.entity && body.entity.type === "page") ? body.entity.id : null;
  const parent = (body.data && body.data.parent) || {};
  const parentDs = String(parent.data_source_id || parent.id || "").replace(/-/g, "").toLowerCase();
  const ganttDs = String(env.GANTT_DS_IDS || "").toLowerCase().split(",")
    .map(s => s.trim().replace(/-/g, "")).filter(Boolean);
  if (pageEnt && parentDs && ganttDs.includes(parentDs)
      && (evType === "page.created" || evType === "page.properties_updated")) {
    const gdisp = await ghApi(env, "POST", `/repos/${env.GH_OWNER || "romanzhura-crypto"}/${env.GH_REPO || "QA-Notion-Statistics"}/actions/workflows/${encodeURIComponent(env.GANTT_WORKFLOW || "gantt-chain-append.yml")}/dispatches`, {
      ref: "main",
      inputs: {
        page_id: String(pageEnt).replace(/-/g, "").toLowerCase(),
        ds_id: parent.data_source_id || parent.id,
        source: "webhook/" + evType,
      },
    });
    if (gdisp.status !== 204) {
      console.error("gantt dispatch failed", gdisp.status, JSON.stringify(gdisp.data));
    } else {
      console.log("gantt dispatch", evType, pageEnt);
    }
  }

  // 3) Forward to GitHub Actions. Payload carries only ids/timestamps — the
  //    handler fetches fresh state from Notion (webhook payload has no values).
  const dispatched = await ghApi(env, "POST", `/repos/${env.GH_OWNER || "romanzhura-crypto"}/${env.GH_REPO || "QA-Notion-Statistics"}/dispatches`, {
    event_type: "notion-webhook",
    client_payload: {
      type: body.type || null,
      timestamp: body.timestamp || null,
      entity_id: (body.entity && body.entity.id) || null,
      entity_type: (body.entity && body.entity.type) || null,
      attempt_number: body.attempt_number || 1,
      authors: (body.authors || []).map(a => a && a.id).filter(Boolean),
      target,
    },
  });
  if (dispatched.status !== 204) {
    console.error("repository_dispatch failed", dispatched.status, JSON.stringify(dispatched.data));
    return json({ ok: false, error: "dispatch failed" }, 502);
  }
  return json({ ok: true, forwarded: true }, 202);
}

async function handleSync(env, request, raw) {
  // Button "Обновить данные" / external cron → workflow_dispatch with in-flight
  // reuse (same contract the QA proxy served).
  //   POST /sync-notion        → {ok, reused, run_id?, status}
  //   GET  /sync-notion?run_id → {ok, run_id, status, conclusion}
  // Board #263 (multi-base): POST body may be {"target": "1c"} (widget served
  // from /1c/). Default "sprint" — the legacy root button keeps its exact
  // behavior. The target is passed to the workflow as an informational input:
  // every run refreshes BOTH bases into one Pages artifact, so in-flight reuse
  // stays correct regardless of which base asked.
  const owner = env.GH_OWNER || "romanzhura-crypto";
  const repo = env.GH_REPO || "QA-Notion-Statistics";
  const wf = encodeURIComponent(env.SYNC_WORKFLOW || "release-widgets.yml");
  const url = new URL(request.url);
  const runId = url.searchParams.get("run_id");
  let syncTarget = "sprint";
  if (request.method === "POST" && raw) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.target) syncTarget = String(parsed.target);
    } catch { /* empty/non-JSON body = legacy */ }
  }
  if (url.searchParams.get("target")) syncTarget = url.searchParams.get("target");
  if (request.method === "GET") {
    if (runId) {
      const one = await ghApi(env, "GET", `/repos/${owner}/${repo}/actions/runs/${encodeURIComponent(runId)}`);
      if (one.status !== 200) return json({ ok: false, error: "run not found" }, 404);
      return json({ ok: true, run_id: one.data.id, status: one.data.status, conclusion: one.data.conclusion });
    }
    const list = await ghApi(env, "GET", `/repos/${owner}/${repo}/actions/workflows/${wf}/runs?per_page=3`);
    const runs = (list.data && list.data.workflow_runs) || [];
    const cur = runs[0];
    if (!cur) return json({ ok: true, status: "none" });
    return json({ ok: true, run_id: cur.id, status: cur.status, conclusion: cur.conclusion });
  }
  const list = await ghApi(env, "GET", `/repos/${owner}/${repo}/actions/workflows/${wf}/runs?status=in_progress&per_page=5`);
  const runs = (list.data && list.data.workflow_runs) || [];
  const active = runs.find(r => r.event === "workflow_dispatch" || r.event === "schedule");
  if (active) return json({ ok: true, reused: true, run_id: active.id, status: active.status });
  const disp = await ghApi(env, "POST", `/repos/${owner}/${repo}/actions/workflows/${wf}/dispatches`, {
    ref: "main", inputs: { source: "widget/" + syncTarget, target: syncTarget },
  });
  if (disp.status !== 204) return json({ ok: false, error: "dispatch failed" }, 502);
  return json({ ok: true, reused: false, status: "queued" }, 202);
}

// Board #229 (N1 variant 1): synthetic delivery heartbeat from the cron trigger
// (wrangler.toml [triggers] crons). Dispatches a ping through the SAME
// repository_dispatch chain as real Notion events. The handler
// (status-webhook-event.py) treats it as delivery proof only — refreshes the
// run-state last_delivery_at, never touches Segments/Notion (type="ping"
// short-circuits before any business work) — and the "Status Webhook" workflow
// skips the Pages refresh for pings. Keeps quality-gate N1 gap measuring the
// DELIVERY chain, so a silent Notion can never fail the gate again.
async function handleScheduled(env) {
  const ts = new Date().toISOString();
  const dispatched = await ghApi(env, "POST", `/repos/${env.GH_OWNER || "romanzhura-crypto"}/${env.GH_REPO || "QA-Notion-Statistics"}/dispatches`, {
    event_type: "notion-webhook",
    client_payload: { type: "ping", timestamp: ts, attempt_number: 1 },
  });
  if (dispatched.status !== 204) {
    console.error("ping dispatch failed", dispatched.status, JSON.stringify(dispatched.data));
    return;
  }
  console.log("ping dispatched", ts);
}

async function handleGantt(env, request, raw) {
  // Board #947 (Gantt-append v1, variant A): database automation "Page added"
  // -> Send webhook -> here -> workflow_dispatch gantt-chain-append.yml with the
  // page id. Auth: custom header (Send webhook supports custom headers; no HMAC).
  // Secrets: GH_PAT + GANTT_TOKEN (header x-gantt-token).
  const token = env.GANTT_TOKEN || "";
  const got = request.headers.get("x-gantt-token") || "";
  if (!token || got !== token) return json({ ok: false, error: "unauthorized" }, 401);
  const owner = env.GH_OWNER || "romanzhura-crypto";
  const repo = env.GH_REPO || "QA-Notion-Statistics";
  const wf = encodeURIComponent(env.GANTT_WORKFLOW || "gantt-chain-append.yml");
  // Page id extraction: payload format of Send webhook is not documented — accept
  // page_id / id / page.id / URL, else first 32-hex in the raw body (handler re-derives).
  const hex = (s) => String(s || "").replace(/-/g, "");
  const m = hex(raw).match(/([0-9a-fA-F]{32})/);
  let pageId = null;
  try {
    const body = JSON.parse(raw);
    const direct = body.page_id || body.id || (body.page && body.page.id);
    if (direct && /^[0-9a-fA-F-]{32,36}$/.test(String(direct))) pageId = hex(direct).toLowerCase();
  } catch { /* non-JSON body: fall back to regex */ }
  if (!pageId && m) pageId = m[1].toLowerCase();
  if (!pageId) return json({ ok: false, error: "no page id in payload" }, 400);
  const disp = await ghApi(env, "POST", `/repos/${owner}/${repo}/actions/workflows/${wf}/dispatches`, {
    ref: "main", inputs: { page_id: pageId, source: "automation" },
  });
  if (disp.status !== 204) {
    console.error("gantt dispatch failed", disp.status, JSON.stringify(disp.data));
    return json({ ok: false, error: "dispatch failed" }, 502);
  }
  return json({ ok: true, forwarded: true, page_id: pageId }, 202);
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const url = new URL(request.url);
    if (url.pathname === "/webhook/notion") {
      if (request.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
      return handleNotion(env, await request.text(), request);
    }
    if (url.pathname === "/sync-notion") {
      if (request.method !== "GET" && request.method !== "POST") return json({ ok: false, error: "GET/POST only" }, 405);
      return handleSync(env, request, request.method === "POST" ? await request.text() : null);
    }
    if (url.pathname === "/gantt-chain") {
      if (request.method !== "POST") return json({ ok: false, error: "POST only" }, 405);
      return handleGantt(env, request, await request.text());
    }
    return json({ ok: false, error: "unknown route" }, 404);
  },
  // Cron trigger entrypoint (board #229): hourly delivery heartbeat. Failures
  // are logged only — the next tick retries; one missed ping never fails a gate
  // (the 6h gap budget survives 5 consecutive misses).
  async scheduled(event, env, ctx) {
    await handleScheduled(env);
  },
};
