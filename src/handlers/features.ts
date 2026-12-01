import { Env, UserData } from "../types";
import { getBearerToken, jsonRes, textRes, validateSession } from "../utils";

/**
 * Beta features: a generic per-login allowlist with a global kill switch per
 * feature. The admin site on admin.betterintra.com (behind Cloudflare Access)
 * manages the lists; more features only need a new registry entry.
 */

export const FEATURES = [
  {
    id: "projects_restyle",
    label: "Projects restyle",
    description:
      "Restyles projects.intra.42.fr (project page, list, graph, teams, feedbacks, sidebar).",
  },
] as const;

export type FeatureId = (typeof FEATURES)[number]["id"];

export function isKnownFeature(id: string): id is FeatureId {
  return FEATURES.some((feature) => feature.id === id);
}

const SESSION_COOKIE = "ft_admin_csrf";
const MAX_LOGIN_LENGTH = 32;
const MAX_NOTE_LENGTH = 120;

export function normalizeLogin(raw: unknown): string | null {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!value || value.length > MAX_LOGIN_LENGTH) return null;
  if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) return null;
  return value;
}

export function isAdminEmail(request: Request, env: Env): string | null {
  const email = request.headers
    .get("Cf-Access-Authenticated-User-Email")
    ?.trim()
    .toLowerCase();
  if (!email) return null;
  const allow = (env.ADMIN_EMAILS ?? "")
    .split(",")
    .map((value) => value.trim().toLowerCase())
    .filter(Boolean);
  if (allow.length && !allow.includes(email)) return null;
  return email;
}

/** `GET /api/v1/private/features?login=…` — enabled beta features of a session. */
export async function handleFeatures(
  request: Request,
  env: Env,
  data: UserData | null,
): Promise<Response> {
  if (!data) return jsonRes({ features: [] }, 401);
  const token = getBearerToken(request);
  if (!token || !validateSession(data, token)) {
    return jsonRes({ features: [] }, 401);
  }

  const login = normalizeLogin(data.fortyTwoLogin);
  if (!login) return jsonRes({ features: [] });

  const rows = await env.better_intra_d1
    .prepare(
      `SELECT f.feature AS feature
         FROM user_features f
         LEFT JOIN feature_state s ON s.feature = f.feature
        WHERE f.login = ? AND COALESCE(s.enabled, 1) = 1`,
    )
    .bind(login)
    .all<{ feature: string }>();

  const features = (rows.results ?? [])
    .map((row) => row.feature)
    .filter((id): id is FeatureId => isKnownFeature(id));

  return jsonRes({ features });
}

const escapeHtml = (value: string): string =>
  value.replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c] ?? c,
  );

const when = (unix: number | null | undefined): string => {
  if (!unix) return "—";
  return new Date(unix * 1000).toISOString().replace("T", " ").slice(0, 16);
};

function getCookie(request: Request, name: string): string | null {
  const header = request.headers.get("Cookie") ?? "";
  for (const part of header.split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return decodeURIComponent(rest.join("="));
  }
  return null;
}

function page(title: string, body: string, email: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Better Intra admin</title>
<style>
  :root { color-scheme: light dark; --bg:#f4f5f7; --card:#fff; --text:#16181d; --muted:#6b7280; --line:#e3e5ea; --accent:#00babc; --danger:#d8636f; }
  @media (prefers-color-scheme: dark) { :root { --bg:#15171c; --card:#1e212a; --text:#e8ebf1; --muted:#9aa2b1; --line:#2b2f3a; } }
  * { box-sizing: border-box; }
  body { margin:0; padding:28px 16px; background:var(--bg); color:var(--text); font:14px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
  main { max-width: 920px; margin: 0 auto; }
  header { display:flex; flex-wrap:wrap; align-items:center; gap:12px; margin-bottom:18px; }
  h1 { margin:0; font-size:1.25rem; }
  nav { display:flex; gap:6px; margin-left:auto; }
  nav a { color:inherit; text-decoration:none; padding:5px 12px; border-radius:10px; border:1px solid var(--line); }
  nav a:hover, nav a[aria-current="page"] { background: color-mix(in srgb, currentColor 8%, transparent); }
  .who { color:var(--muted); font-size:.8rem; }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px 18px; margin-bottom:14px; }
  .stats { display:flex; gap:24px; flex-wrap:wrap; }
  .stat b { display:block; font-size:1.4rem; }
  .stat span { color:var(--muted); font-size:.78rem; text-transform:uppercase; letter-spacing:.04em; }
  .feature { display:flex; flex-wrap:wrap; gap:10px; align-items:center; padding:10px 0; border-bottom:1px solid var(--line); }
  .feature:last-child { border-bottom:0; }
  .feature .meta { flex:1 1 14rem; min-width:0; }
  .feature .meta b { display:block; }
  .feature .meta span { color:var(--muted); font-size:.82rem; }
  form { display:flex; flex-wrap:wrap; gap:8px; align-items:center; margin:0; }
  input[type=text] { flex:1 1 12rem; min-width:0; padding:8px 10px; border-radius:10px; border:1px solid var(--line); background:transparent; color:inherit; font:inherit; }
  button { padding:8px 14px; border-radius:10px; border:0; background:var(--accent); color:#fff; font:inherit; font-weight:600; cursor:pointer; }
  button.ghost { background:transparent; border:1px solid var(--line); color:inherit; }
  button.danger { background:transparent; border:1px solid color-mix(in srgb, var(--danger) 45%, transparent); color:var(--danger); }
  button.small { padding:4px 10px; font-size:.78rem; }
  table { width:100%; border-collapse:collapse; }
  th, td { text-align:left; padding:8px 6px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { font-size:.72rem; text-transform:uppercase; letter-spacing:.04em; color:var(--muted); }
  td code { font-family:ui-monospace,SFMono-Regular,Menlo,monospace; }
  .empty { color:var(--muted); padding:8px 0; }
  .note { color:var(--muted); font-size:.85rem; }
  .back { display:inline-block; margin-bottom:12px; color:var(--muted); text-decoration:none; font-size:.85rem; }
  .back:hover { color:inherit; }
</style>
</head>
<body>
<main>
<header>
  <h1>Better Intra admin</h1>
  <nav>
    <a href="/admin"${title === "Features" ? ' aria-current="page"' : ""}>Features</a>
    <a href="/admin/logs"${title === "Logs" ? ' aria-current="page"' : ""}>Logs</a>
  </nav>
  <div class="who">${escapeHtml(email)}</div>
</header>
${body}
</main>
</body>
</html>`;
  return new Response(html, {
    headers: { "Content-Type": "text/html; charset=utf-8" },
  });
}

function csrfField(token: string): string {
  return `<input type="hidden" name="csrf" value="${escapeHtml(token)}">`;
}

async function logAction(
  env: Env,
  actor: string,
  action: string,
  target: string | null,
  detail: string | null,
): Promise<void> {
  await env.better_intra_d1
    .prepare(
      "INSERT INTO admin_audit (actor, action, target, detail) VALUES (?, ?, ?, ?)",
    )
    .bind(actor, action, target, detail)
    .run();
}

type FeatureRow = { feature: string; enabled: number; count: number };

async function featureRows(env: Env): Promise<FeatureRow[]> {
  const rows = await env.better_intra_d1
    .prepare(
      `SELECT s.feature AS feature, COALESCE(s.enabled, 1) AS enabled, COUNT(f.login) AS count
         FROM feature_state s
         LEFT JOIN user_features f ON f.feature = s.feature
        GROUP BY s.feature`,
    )
    .all<FeatureRow>();
  const known = new Map((rows.results ?? []).map((r) => [r.feature, r]));

  // Features that were never toggled still show up, enabled by default.
  for (const feature of FEATURES) {
    if (!known.has(feature.id)) {
      const count = await env.better_intra_d1
        .prepare("SELECT COUNT(*) AS n FROM user_features WHERE feature = ?")
        .bind(feature.id)
        .first<{ n: number }>();
      known.set(feature.id, {
        feature: feature.id,
        enabled: 1,
        count: count?.n ?? 0,
      });
    }
  }
  return [...known.values()].sort((a, b) => a.feature.localeCompare(b.feature));
}

async function dashboard(env: Env, email: string, csrf: string): Promise<Response> {
  const rows = await featureRows(env);
  const body = `
<div class="card">
  <h1 style="font-size:1rem;margin:0 0 10px">Beta features</h1>
  <p class="note" style="margin:0 0 8px">Each feature has its own allowlist and kill switch. Disabling one hides it for everyone, allowlist included.</p>
  ${rows
    .map((row) => {
      const meta = FEATURES.find((f) => f.id === row.feature);
      const enabled = Boolean(row.enabled);
      return `<div class="feature">
        <div class="meta"><b>${escapeHtml(meta?.label ?? row.feature)}</b><span>${escapeHtml(meta?.description ?? "")} · ${row.count} ${row.count === 1 ? "user" : "users"}</span></div>
        <a class="back" href="/admin/f/${encodeURIComponent(row.feature)}">Manage</a>
        <form method="post" action="/admin/f/${encodeURIComponent(row.feature)}/toggle">
          ${csrfField(csrf)}
          <input type="hidden" name="enabled" value="${enabled ? "0" : "1"}">
          <button class="small ${enabled ? "danger" : ""}" type="submit">${enabled ? "Disable" : "Enable"}</button>
        </form>
      </div>`;
    })
    .join("")}
</div>`;
  return page("Features", body, email);
}

async function featurePage(
  env: Env,
  email: string,
  csrf: string,
  id: FeatureId,
): Promise<Response> {
  const meta = FEATURES.find((feature) => feature.id === id)!;
  const state = await env.better_intra_d1
    .prepare("SELECT enabled FROM feature_state WHERE feature = ?")
    .bind(id)
    .first<{ enabled: number }>();
  const enabled = state ? Boolean(state.enabled) : true;

  const rows = await env.better_intra_d1
    .prepare(
      "SELECT login, added_by, added_at, note FROM user_features WHERE feature = ? ORDER BY login",
    )
    .bind(id)
    .all<{
      login: string;
      added_by: string | null;
      added_at: number;
      note: string | null;
    }>();

  const body = `
<a class="back" href="/admin">← All features</a>
<div class="card">
  <h1 style="font-size:1rem;margin:0 0 6px">${escapeHtml(meta.label)}</h1>
  <p class="note" style="margin:0 0 12px">${escapeHtml(meta.description)}</p>
  <form method="post" action="/admin/f/${encodeURIComponent(id)}/toggle">
    ${csrfField(csrf)}
    <input type="hidden" name="enabled" value="${enabled ? "0" : "1"}">
    <button class="${enabled ? "danger" : ""}" type="submit">${enabled ? "Disable for everyone" : "Enable for everyone"}</button>
    <span class="note">${enabled ? "Currently on" : "Currently off"}</span>
  </form>
</div>
<div class="card">
  <h1 style="font-size:1rem;margin:0 0 10px">Add a user</h1>
  <form method="post" action="/admin/f/${encodeURIComponent(id)}/add">
    ${csrfField(csrf)}
    <input type="text" name="login" placeholder="42 login" autocomplete="off" required>
    <input type="text" name="note" placeholder="note (optional)" autocomplete="off" maxlength="${MAX_NOTE_LENGTH}">
    <button type="submit">Add</button>
  </form>
</div>
<div class="card">
  <h1 style="font-size:1rem;margin:0 0 10px">Users (${rows.results?.length ?? 0})</h1>
  ${
    rows.results?.length
      ? `<table><thead><tr><th>Login</th><th>Added</th><th>By</th><th>Note</th><th></th></tr></thead><tbody>
        ${rows.results
          .map(
            (row) => `<tr><td><code>${escapeHtml(row.login)}</code></td><td>${when(row.added_at)}</td><td>${escapeHtml(row.added_by ?? "")}</td><td>${escapeHtml(row.note ?? "")}</td><td>
              <form method="post" action="/admin/f/${encodeURIComponent(id)}/remove">
                ${csrfField(csrf)}
                <input type="hidden" name="login" value="${escapeHtml(row.login)}">
                <button class="danger small" type="submit">Remove</button>
              </form></td></tr>`,
          )
          .join("")}
      </tbody></table>`
      : '<div class="empty">Nobody yet.</div>'
  }
</div>`;
  return page("Features", body, email);
}

async function logsPage(env: Env, email: string): Promise<Response> {
  const rows = await env.better_intra_d1
    .prepare(
      "SELECT actor, action, target, detail, created_at FROM admin_audit ORDER BY id DESC LIMIT 200",
    )
    .all<{
      actor: string;
      action: string;
      target: string | null;
      detail: string | null;
      created_at: number;
    }>();

  const body = `
<div class="card">
  <h1 style="font-size:1rem;margin:0 0 10px">Admin log</h1>
  ${
    rows.results?.length
      ? `<table><thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead><tbody>
        ${rows.results
          .map(
            (row) => `<tr><td>${when(row.created_at)}</td><td>${escapeHtml(row.actor)}</td><td>${escapeHtml(row.action)}</td><td><code>${escapeHtml(row.target ?? "")}</code></td><td>${escapeHtml(row.detail ?? "")}</td></tr>`,
          )
          .join("")}
      </tbody></table>`
      : '<div class="empty">No entries yet.</div>'
  }
</div>`;
  return page("Logs", body, email);
}

export async function handleAdmin(request: Request, env: Env): Promise<Response> {
  const email = isAdminEmail(request, env);
  if (!email) {
    return new Response("Cloudflare Access is required to open this page.", {
      status: 403,
      headers: { "Content-Type": "text/plain; charset=utf-8" },
    });
  }

  const url = new URL(request.url);
  // On the admin hostname the dashboard lives at "/" too.
  const path = url.pathname === "/" ? "/admin" : url.pathname;
  let csrf = getCookie(request, SESSION_COOKIE);
  if (!csrf) csrf = crypto.randomUUID();

  const featureMatch = path.match(
    /^\/admin\/f\/([^/]+)(?:\/(add|remove|toggle))?$/,
  );
  const featureId = featureMatch?.[1] ? decodeURIComponent(featureMatch[1]) : null;
  const action = featureMatch?.[2] ?? null;

  if (request.method === "POST") {
    const form = await request.formData().catch(() => null);
    const sent = String(form?.get("csrf") ?? "");
    if (!form || !sent || sent !== csrf) {
      return new Response("Invalid CSRF token.", {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    if (featureId && isKnownFeature(featureId)) {
      if (action === "add") {
        const login = normalizeLogin(form.get("login"));
        const note = String(form.get("note") ?? "")
          .trim()
          .slice(0, MAX_NOTE_LENGTH);
        if (!login) return redirect(`/admin/f/${encodeURIComponent(featureId)}`);
        await env.better_intra_d1
          .prepare(
            `INSERT INTO user_features (login, feature, added_by, note)
             VALUES (?, ?, ?, ?)
             ON CONFLICT(login, feature) DO UPDATE SET added_by = excluded.added_by, note = excluded.note`,
          )
          .bind(login, featureId, email, note || null)
          .run();
        await logAction(env, email, `${featureId}.add`, login, note || null);
        return redirect(`/admin/f/${encodeURIComponent(featureId)}`);
      }

      if (action === "remove") {
        const login = normalizeLogin(form.get("login"));
        if (login) {
          await env.better_intra_d1
            .prepare(
              "DELETE FROM user_features WHERE login = ? AND feature = ?",
            )
            .bind(login, featureId)
            .run();
          await logAction(env, email, `${featureId}.remove`, login, null);
        }
        return redirect(`/admin/f/${encodeURIComponent(featureId)}`);
      }

      if (action === "toggle") {
        const enabled = String(form.get("enabled") ?? "1") === "1" ? 1 : 0;
        await env.better_intra_d1
          .prepare(
            `INSERT INTO feature_state (feature, enabled, updated_at)
             VALUES (?, ?, unixepoch())
             ON CONFLICT(feature) DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
          )
          .bind(featureId, enabled)
          .run();
        await logAction(
          env,
          email,
          `${featureId}.toggle`,
          null,
          enabled ? "on" : "off",
        );
        return redirect(`/admin/f/${encodeURIComponent(featureId)}`);
      }
    }

    return textRes("Not found", 404);
  }

  let response: Response;
  if (path === "/admin") response = await dashboard(env, email, csrf);
  else if (path === "/admin/logs") response = await logsPage(env, email);
  else if (featureId && isKnownFeature(featureId))
    response = await featurePage(env, email, csrf, featureId);
  else response = textRes("Not found", 404);

  response.headers.append(
    "Set-Cookie",
    `${SESSION_COOKIE}=${csrf}; Path=/admin; HttpOnly; Secure; SameSite=Lax; Max-Age=3600`,
  );
  return response;
}

function redirect(path: string): Response {
  return new Response(null, { status: 303, headers: { Location: path } });
}
