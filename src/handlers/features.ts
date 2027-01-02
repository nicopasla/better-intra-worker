import { Env, UserData } from "../types";
import { getBearerToken, jsonRes, textRes, validateSession } from "../utils";
import { parseLogins } from "./custom-badges";
import { ensureBirthdaysTable, parseBirthdayDate } from "./birthdays";

/**
 * Beta features: a generic per-login allowlist with a global kill switch per
 * feature. The admin site on admin.betterintra.com (behind Cloudflare Access)
 * manages the lists; more features only need a new registry entry.
 */

export const FEATURES = [
  {
    id: "v2",
    label: "Better Intra v2",
    description:
      "Beta of Better Intra v2: sidebar/top-bar tools, Meta shortcuts, and the restyled projects, events, profile and shop pages.",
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

/** `POST /api/v1/private/features/join?login=…` — self-serve beta opt-in. */
export async function handleJoinFeature(
  request: Request,
  env: Env,
  data: UserData | null,
): Promise<Response> {
  if (request.method !== "POST") return textRes("Method not allowed", 405);
  if (!data) return textRes("Unauthorized", 401);
  const token = getBearerToken(request);
  if (!token || !validateSession(data, token)) {
    return textRes("Unauthorized", 401);
  }

  const login = normalizeLogin(data.fortyTwoLogin);
  if (!login) return textRes("Missing 42 login", 400);

  let body: { feature?: unknown };
  try {
    body = (await request.json()) as { feature?: unknown };
  } catch {
    return textRes("Invalid JSON", 400);
  }
  const feature = typeof body.feature === "string" ? body.feature.trim() : "";
  if (!isKnownFeature(feature)) return textRes("Unknown feature", 400);

  const state = await env.better_intra_d1
    .prepare("SELECT enabled FROM feature_state WHERE feature = ?")
    .bind(feature)
    .first<{ enabled: number } | null>();
  if (state && !state.enabled) return textRes("Feature is disabled", 403);

  await env.better_intra_d1
    .prepare(
      "INSERT INTO user_features (login, feature, added_by, note) VALUES (?, ?, 'self', 'joined from extension') ON CONFLICT(login, feature) DO NOTHING",
    )
    .bind(login, feature)
    .run();

  return jsonRes({ ok: true, features: [feature] });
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

/** daisyUI shell (Tailwind + daisyUI browser CDN, no build step). */
function page(title: string, body: string, email: string): Response {
  const html = `<!DOCTYPE html>
<html lang="en" data-theme="light">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · Better Intra admin</title>
<script>
  document.documentElement.dataset.theme =
    matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
</script>
<script src="https://cdn.jsdelivr.net/npm/@tailwindcss/browser@4"></script>
<link href="https://cdn.jsdelivr.net/npm/daisyui@5" rel="stylesheet" type="text/css" />
</head>
<body class="min-h-screen bg-base-200">
<main class="mx-auto w-full max-w-4xl p-4 sm:p-6">
  <header class="mb-4 flex flex-wrap items-center gap-2 rounded-box border border-base-300 bg-base-100 px-3 py-2 shadow-sm">
    <span class="mr-auto text-base font-semibold">Better Intra admin</span>
    <nav class="flex items-center gap-1">
      <a class="btn btn-ghost btn-sm" href="/admin"${title === "Features" ? ' aria-current="page"' : ""}>Features</a>
      <a class="btn btn-ghost btn-sm" href="/admin/badges"${title === "Badges" ? ' aria-current="page"' : ""}>Badges</a>
      <a class="btn btn-ghost btn-sm" href="/admin/birthdays"${title === "Birthdays" ? ' aria-current="page"' : ""}>Birthdays</a>
      <a class="btn btn-ghost btn-sm" href="/admin/logs"${title === "Logs" ? ' aria-current="page"' : ""}>Logs</a>
    </nav>
    <span class="w-full truncate text-xs opacity-60 sm:w-auto">${escapeHtml(email)}</span>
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
  const rows: FeatureRow[] = [];
  for (const feature of FEATURES) {
    const state = await env.better_intra_d1
      .prepare("SELECT enabled FROM feature_state WHERE feature = ?")
      .bind(feature.id)
      .first<{ enabled: number }>();
    const count = await env.better_intra_d1
      .prepare("SELECT COUNT(*) AS n FROM user_features WHERE feature = ?")
      .bind(feature.id)
      .first<{ n: number }>();
    rows.push({
      feature: feature.id,
      enabled: state ? state.enabled : 1,
      count: count?.n ?? 0,
    });
  }
  return rows.sort((a, b) => a.feature.localeCompare(b.feature));
}

async function dashboard(env: Env, email: string, csrf: string): Promise<Response> {
  const rows = await featureRows(env);
  const body = `
<section class="card mb-4 border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">Beta features</h2>
    <p class="text-sm opacity-70">Each feature has its own allowlist and kill switch. Disabling one hides it for everyone, allowlist included.</p>
    <ul class="divide-y divide-base-300">
      ${rows
        .map((row) => {
          const meta = FEATURES.find((feature) => feature.id === row.feature);
          const enabled = Boolean(row.enabled);
          return `<li class="flex flex-col gap-3 py-3 sm:flex-row sm:items-center">
            <div class="min-w-0 flex-1">
              <div class="font-semibold">${escapeHtml(meta?.label ?? row.feature)}</div>
              <div class="text-sm opacity-70">${escapeHtml(meta?.description ?? "")} · ${row.count} ${row.count === 1 ? "user" : "users"}</div>
            </div>
            <div class="flex flex-row gap-2">
              <a class="btn btn-outline btn-sm" href="/admin/f/${encodeURIComponent(row.feature)}">Manage</a>
              <form method="post" action="/admin/f/${encodeURIComponent(row.feature)}/toggle">
                ${csrfField(csrf)}
                <input type="hidden" name="enabled" value="${enabled ? "0" : "1"}">
                <button class="btn btn-sm ${enabled ? "btn-error btn-outline" : "btn-primary"}" type="submit">${enabled ? "Disable" : "Enable"}</button>
              </form>
            </div>
          </li>`;
        })
        .join("")}
    </ul>
  </div>
</section>`;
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
<a class="link link-hover mb-3 inline-block text-sm opacity-70" href="/admin">← All features</a>
<section class="card mb-4 border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">${escapeHtml(meta.label)}</h2>
    <p class="text-sm opacity-70">${escapeHtml(meta.description)}</p>
    <form class="flex flex-wrap items-center gap-2" method="post" action="/admin/f/${encodeURIComponent(id)}/toggle">
      ${csrfField(csrf)}
      <input type="hidden" name="enabled" value="${enabled ? "0" : "1"}">
      <button class="btn btn-sm ${enabled ? "btn-error btn-outline" : "btn-primary"}" type="submit">${enabled ? "Disable for everyone" : "Enable for everyone"}</button>
      <span class="text-sm opacity-70">${enabled ? "Currently on" : "Currently off"}</span>
    </form>
  </div>
</section>
<section class="card mb-4 border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">Add a user</h2>
    <form class="flex flex-col gap-2 sm:flex-row" method="post" action="/admin/f/${encodeURIComponent(id)}/add">
      ${csrfField(csrf)}
      <input class="input input-bordered w-full sm:flex-1" type="text" name="login" placeholder="42 login" autocomplete="off" required>
      <input class="input input-bordered w-full sm:flex-1" type="text" name="note" placeholder="note (optional)" autocomplete="off" maxlength="${MAX_NOTE_LENGTH}">
      <button class="btn btn-primary" type="submit">Add</button>
    </form>
  </div>
</section>
<section class="card border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">Users (${rows.results?.length ?? 0})</h2>
    ${
      rows.results?.length
        ? `<div class="w-full max-w-full overflow-x-auto">
            <table class="table table-zebra table-sm">
              <thead><tr><th>Login</th><th>Added</th><th>By</th><th>Note</th><th class="text-right"></th></tr></thead>
              <tbody>
                ${rows.results
                  .map(
                    (row) => `<tr>
                      <td><code class="text-xs">${escapeHtml(row.login)}</code></td>
                      <td class="whitespace-nowrap text-xs opacity-70">${when(row.added_at)}</td>
                      <td class="text-xs opacity-70">${escapeHtml(row.added_by ?? "")}</td>
                      <td class="text-xs">${escapeHtml(row.note ?? "")}</td>
                      <td class="text-right">
                        <form method="post" action="/admin/f/${encodeURIComponent(id)}/remove">
                          ${csrfField(csrf)}
                          <input type="hidden" name="login" value="${escapeHtml(row.login)}">
                          <button class="btn btn-error btn-outline btn-xs" type="submit">Remove</button>
                        </form>
                      </td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>`
        : '<p class="text-sm opacity-60">Nobody yet.</p>'
    }
  </div>
</section>`;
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
<section class="card border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">Admin log</h2>
    ${
      rows.results?.length
        ? `<div class="w-full max-w-full overflow-x-auto">
            <table class="table table-zebra table-sm">
              <thead><tr><th>When</th><th>Actor</th><th>Action</th><th>Target</th><th>Detail</th></tr></thead>
              <tbody>
                ${rows.results
                  .map(
                    (row) => `<tr>
                      <td class="whitespace-nowrap text-xs opacity-70">${when(row.created_at)}</td>
                      <td class="text-xs">${escapeHtml(row.actor)}</td>
                      <td class="text-xs">${escapeHtml(row.action)}</td>
                      <td><code class="text-xs">${escapeHtml(row.target ?? "")}</code></td>
                      <td class="text-xs">${escapeHtml(row.detail ?? "")}</td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>`
        : '<p class="text-sm opacity-60">No entries yet.</p>'
    }
  </div>
</section>`;
  return page("Logs", body, email);
}


type BadgeRecord = {
  badge: string;
  label: string;
  color: string | null;
  icon: string | null;
  tooltip: string | null;
  sort: number;
  logins: string | null;
};

function normalizeBadgeSlug(raw: unknown): string | null {
  const value = String(raw ?? "")
    .trim()
    .toLowerCase();
  if (!value || value.length > 32) return null;
  if (!/^[a-z0-9][a-z0-9_-]*$/.test(value)) return null;
  return value;
}

const normalizeColor = (raw: unknown): string | null => {
  const value = String(raw ?? "").trim();
  return /^#[0-9a-f]{6}$/i.test(value) ? value : null;
};

const normalizeIcon = (raw: unknown): string | null => {
  const value = String(raw ?? "").trim();
  return value ? value.slice(0, 8) : null;
};

const normalizeTooltip = (raw: unknown): string | null => {
  const value = String(raw ?? "").trim();
  return value ? value.slice(0, 160) : null;
};

function normalizeSort(raw: unknown): number {
  const value = Number.parseInt(String(raw ?? ""), 10);
  return Number.isFinite(value) ? Math.max(0, Math.min(9999, value)) : 100;
}

async function badgeRows(env: Env): Promise<BadgeRecord[]> {
  const rows = await env.better_intra_d1
    .prepare(
      "SELECT badge, label, color, icon, tooltip, sort, logins FROM custom_badges ORDER BY sort, badge",
    )
    .all<BadgeRecord>();
  return rows.results ?? [];
}

/** Public badge reads are KV-cached for a minute; drop it after a change. */
async function bustBadgeCache(env: Env): Promise<void> {
  await env.BETTER_INTRA_KV.delete("CUSTOM_BADGES_TABLE").catch(() => {});
}

function swatch(color: string | null, icon: string | null): string {
  const tint = color ?? "#00babc";
  return `<span class="inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-xs font-semibold" style="color:${escapeHtml(tint)};border-color:${escapeHtml(tint)}4d;background:${escapeHtml(tint)}1f">${escapeHtml(icon ?? "★")} ${escapeHtml(color ?? "no color")}</span>`;
}

async function badgesPage(env: Env, email: string, csrf: string): Promise<Response> {
  const badges = await badgeRows(env);
  const body = `
<section class="card mb-4 border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">New badge</h2>
    <form class="flex flex-col gap-2 sm:flex-row sm:flex-wrap" method="post" action="/admin/badges/add">
      ${csrfField(csrf)}
      <input class="input input-bordered input-sm w-full sm:w-40" type="text" name="badge" placeholder="slug (e.g. staff)" autocomplete="off" required>
      <input class="input input-bordered input-sm w-full sm:flex-1" type="text" name="label" placeholder="Label" autocomplete="off" required>
      <input class="input input-bordered input-sm w-full sm:w-28" type="text" name="icon" placeholder="★" autocomplete="off" maxlength="8">
      <input class="input input-bordered input-sm w-full sm:w-32" type="text" name="color" placeholder="#3366cc" autocomplete="off" maxlength="7">
      <input class="input input-bordered input-sm w-full sm:w-24" type="number" name="sort" placeholder="10" min="0" max="9999">
      <input class="input input-bordered input-sm w-full sm:flex-1" type="text" name="tooltip" placeholder="Tooltip" autocomplete="off" maxlength="160">
      <button class="btn btn-primary btn-sm" type="submit">Create</button>
    </form>
  </div>
</section>
<section class="card border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">Badges (${badges.length})</h2>
    ${
      badges.length
        ? `<div class="w-full max-w-full overflow-x-auto">
            <table class="table table-zebra table-sm">
              <thead><tr><th>Badge</th><th>Label</th><th>Style</th><th>Sort</th><th>Owners</th><th class="text-right"></th></tr></thead>
              <tbody>
                ${badges
                  .map(
                    (row) => `<tr>
                      <td><code class="text-xs">${escapeHtml(row.badge)}</code></td>
                      <td class="text-sm">${escapeHtml(row.label)}</td>
                      <td>${swatch(row.color, row.icon)}</td>
                      <td class="text-xs opacity-70">${row.sort}</td>
                      <td class="text-xs">${parseLogins(row.logins).length}</td>
                      <td class="text-right"><a class="btn btn-outline btn-xs" href="/admin/badges/${encodeURIComponent(row.badge)}">Manage</a></td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>`
        : '<p class="text-sm opacity-60">No badges yet.</p>'
    }
  </div>
</section>`;
  return page("Badges", body, email);
}

async function badgePage(
  env: Env,
  email: string,
  csrf: string,
  slug: string,
): Promise<Response> {
  const row = await env.better_intra_d1
    .prepare(
      "SELECT badge, label, color, icon, tooltip, sort, logins FROM custom_badges WHERE badge = ? LIMIT 1",
    )
    .bind(slug)
    .first<BadgeRecord>();
  if (!row) return textRes("Badge not found", 404);

  const owners = parseLogins(row.logins);
  const body = `
<a class="link link-hover mb-3 inline-block text-sm opacity-70" href="/admin/badges">← All badges</a>
<section class="card mb-4 border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <div class="flex flex-wrap items-center gap-2">
      <h2 class="card-title text-base">${escapeHtml(row.label)}</h2>
      <code class="text-xs opacity-70">${escapeHtml(row.badge)}</code>
      ${swatch(row.color, row.icon)}
    </div>
    <form class="flex flex-col gap-2 sm:flex-row sm:flex-wrap" method="post" action="/admin/badges/${encodeURIComponent(row.badge)}/update">
      ${csrfField(csrf)}
      <input class="input input-bordered input-sm w-full sm:flex-1" type="text" name="label" value="${escapeHtml(row.label)}" required>
      <input class="input input-bordered input-sm w-full sm:w-28" type="text" name="icon" value="${escapeHtml(row.icon ?? "")}" maxlength="8">
      <input class="input input-bordered input-sm w-full sm:w-32" type="text" name="color" value="${escapeHtml(row.color ?? "")}" maxlength="7">
      <input class="input input-bordered input-sm w-full sm:w-24" type="number" name="sort" value="${row.sort}" min="0" max="9999">
      <input class="input input-bordered input-sm w-full sm:flex-1" type="text" name="tooltip" value="${escapeHtml(row.tooltip ?? "")}" maxlength="160">
      <button class="btn btn-primary btn-sm" type="submit">Save</button>
    </form>
    <form method="post" action="/admin/badges/${encodeURIComponent(row.badge)}/delete" onsubmit="return confirm('Delete this badge for everyone?')">
      ${csrfField(csrf)}
      <button class="btn btn-error btn-outline btn-sm" type="submit">Delete badge</button>
    </form>
  </div>
</section>
<section class="card border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">Owners (${owners.length})</h2>
    <form class="flex flex-col gap-2 sm:flex-row" method="post" action="/admin/badges/${encodeURIComponent(row.badge)}/owners/add">
      ${csrfField(csrf)}
      <input class="input input-bordered w-full sm:flex-1" type="text" name="login" placeholder="42 login" autocomplete="off" required>
      <button class="btn btn-primary" type="submit">Add</button>
    </form>
    ${
      owners.length
        ? `<div class="flex flex-wrap gap-2">
            ${owners
              .map(
                (login) => `<form class="flex items-center gap-1 rounded-lg border border-base-300 pl-2" method="post" action="/admin/badges/${encodeURIComponent(row.badge)}/owners/remove">
                  ${csrfField(csrf)}
                  <input type="hidden" name="login" value="${escapeHtml(login)}">
                  <code class="text-xs">${escapeHtml(login)}</code>
                  <button class="btn btn-ghost btn-xs" type="submit" title="Remove">✕</button>
                </form>`,
              )
              .join("")}
          </div>`
        : '<p class="text-sm opacity-60">Nobody owns this badge yet.</p>'
    }
  </div>
</section>`;
  return page("Badges", body, email);
}

type BirthdayRecord = {
  login: string;
  month: number;
  day: number;
};

async function birthdayRows(env: Env): Promise<BirthdayRecord[]> {
  try {
    const rows = await env.better_intra_d1
      .prepare(
        "SELECT login, month, day FROM birthdays ORDER BY month, day, login",
      )
      .all<BirthdayRecord>();
    return rows.results ?? [];
  } catch {
    return [];
  }
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

async function birthdaysPage(
  env: Env,
  email: string,
  csrf: string,
): Promise<Response> {
  const rows = await birthdayRows(env);
  const body = `
<section class="card mb-4 border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">Add birthday</h2>
    <p class="text-sm opacity-70">Shown as a confetti easter egg on the person's profile on their birthday. Only the month and day are stored.</p>
    <form class="flex flex-col gap-2 sm:flex-row sm:flex-wrap" method="post" action="/admin/birthdays/add">
      ${csrfField(csrf)}
      <input class="input input-bordered input-sm w-full sm:w-48" type="text" name="login" placeholder="42 login" autocomplete="off" required>
      <input class="input input-bordered input-sm w-full sm:w-28" type="number" name="day" placeholder="Day (1-31)" min="1" max="31" required>
      <input class="input input-bordered input-sm w-full sm:w-28" type="number" name="month" placeholder="Month (1-12)" min="1" max="12" required>
      <button class="btn btn-primary btn-sm" type="submit">Save</button>
    </form>
  </div>
</section>
<section class="card border border-base-300 bg-base-100 shadow-sm">
  <div class="card-body min-w-0 gap-3">
    <h2 class="card-title text-base">Birthdays (${rows.length})</h2>
    ${
      rows.length
        ? `<div class="w-full max-w-full overflow-x-auto">
            <table class="table table-zebra table-sm">
              <thead><tr><th>Date</th><th>Login</th><th class="text-right"></th></tr></thead>
              <tbody>
                ${rows
                  .map(
                    (row) => `<tr>
                      <td class="whitespace-nowrap text-sm font-semibold">${pad2(row.day)}-${pad2(row.month)}</td>
                      <td><code class="text-xs">${escapeHtml(row.login)}</code></td>
                      <td class="text-right">
                        <form method="post" action="/admin/birthdays/delete" onsubmit="return confirm('Remove this birthday?')">
                          ${csrfField(csrf)}
                          <input type="hidden" name="login" value="${escapeHtml(row.login)}">
                          <button class="btn btn-ghost btn-xs" type="submit">Delete</button>
                        </form>
                      </td>
                    </tr>`,
                  )
                  .join("")}
              </tbody>
            </table>
          </div>`
        : '<p class="text-sm opacity-60">No birthdays yet.</p>'
    }
  </div>
</section>`;
  return page("Birthdays", body, email);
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

  if (path.startsWith("/admin/birthdays")) {
    await ensureBirthdaysTable(env);
  }

  let csrf = getCookie(request, SESSION_COOKIE);
  if (!csrf) csrf = crypto.randomUUID();

  const featureMatch = path.match(
    /^\/admin\/f\/([^/]+)(?:\/(add|remove|toggle))?$/,
  );
  const badgeMatch = path.match(
    /^\/admin\/badges\/([^/]+)(?:\/(update|delete|owners\/add|owners\/remove))?$/,
  );
  const badgeSlug = badgeMatch?.[1]
    ? decodeURIComponent(badgeMatch[1])
    : null;
  const badgeAction = badgeMatch?.[2] ?? null;
  const featureId = featureMatch?.[1]
    ? decodeURIComponent(featureMatch[1])
    : null;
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

    if (path === "/admin/birthdays/add") {
      const login = normalizeLogin(form.get("login"));
      const date = parseBirthdayDate(
        `${String(form.get("month") ?? "")}-${String(form.get("day") ?? "")}`,
      );
      if (!login || !date) return redirect("/admin/birthdays");
      await env.better_intra_d1
        .prepare(
          `INSERT INTO birthdays (login, month, day, updated_at)
           VALUES (?, ?, ?, unixepoch())
           ON CONFLICT(login) DO UPDATE SET month = excluded.month, day = excluded.day, updated_at = excluded.updated_at`,
        )
        .bind(login, date.month, date.day)
        .run();
      await logAction(
        env,
        email,
        "birthday.add",
        login,
        `${pad2(date.month)}-${pad2(date.day)}`,
      );
      return redirect("/admin/birthdays");
    }

    if (path === "/admin/birthdays/delete") {
      const login = normalizeLogin(form.get("login"));
      if (login) {
        await env.better_intra_d1
          .prepare("DELETE FROM birthdays WHERE login = ?")
          .bind(login)
          .run();
        await logAction(env, email, "birthday.delete", login, null);
      }
      return redirect("/admin/birthdays");
    }

    if (path === "/admin/badges/add") {
      const slug = normalizeBadgeSlug(form.get("badge"));
      const label = String(form.get("label") ?? "").trim().slice(0, 32);
      if (!slug || !label) return redirect("/admin/badges");
      await env.better_intra_d1
        .prepare(
          `INSERT INTO custom_badges (badge, label, color, icon, tooltip, sort, logins)
           VALUES (?, ?, ?, ?, ?, ?, '')
           ON CONFLICT(badge) DO UPDATE SET label = excluded.label, color = excluded.color, icon = excluded.icon, tooltip = excluded.tooltip, sort = excluded.sort`,
        )
        .bind(
          slug,
          label,
          normalizeColor(form.get("color")),
          normalizeIcon(form.get("icon")),
          normalizeTooltip(form.get("tooltip")),
          normalizeSort(form.get("sort")),
        )
        .run();
      await bustBadgeCache(env);
      await logAction(env, email, "badge.add", slug, label);
      return redirect(`/admin/badges/${encodeURIComponent(slug)}`);
    }

    if (badgeSlug && badgeAction) {
      const row = await env.better_intra_d1
        .prepare("SELECT logins FROM custom_badges WHERE badge = ? LIMIT 1")
        .bind(badgeSlug)
        .first<{ logins: string | null }>();
      if (!row) return textRes("Badge not found", 404);

      if (badgeAction === "update") {
        const label = String(form.get("label") ?? "").trim().slice(0, 32);
        if (!label) return redirect(`/admin/badges/${encodeURIComponent(badgeSlug)}`);
        await env.better_intra_d1
          .prepare(
            "UPDATE custom_badges SET label = ?, color = ?, icon = ?, tooltip = ?, sort = ? WHERE badge = ?",
          )
          .bind(
            label,
            normalizeColor(form.get("color")),
            normalizeIcon(form.get("icon")),
            normalizeTooltip(form.get("tooltip")),
            normalizeSort(form.get("sort")),
            badgeSlug,
          )
          .run();
        await bustBadgeCache(env);
        await logAction(env, email, "badge.update", badgeSlug, label);
        return redirect(`/admin/badges/${encodeURIComponent(badgeSlug)}`);
      }

      if (badgeAction === "delete") {
        await env.better_intra_d1
          .prepare("DELETE FROM custom_badges WHERE badge = ?")
          .bind(badgeSlug)
          .run();
        await bustBadgeCache(env);
        await logAction(env, email, "badge.delete", badgeSlug, null);
        return redirect("/admin/badges");
      }

      const login = normalizeLogin(form.get("login"));
      const owners = parseLogins(row.logins);
      if (login) {
        const next =
          badgeAction === "owners/add"
            ? [...new Set([...owners, login])]
            : owners.filter((value) => value !== login);
        await env.better_intra_d1
          .prepare("UPDATE custom_badges SET logins = ? WHERE badge = ?")
          .bind(next.join(","), badgeSlug)
          .run();
        await bustBadgeCache(env);
        await logAction(
          env,
          email,
          `badge.${badgeAction === "owners/add" ? "owner.add" : "owner.remove"}`,
          badgeSlug,
          login,
        );
      }
      return redirect(`/admin/badges/${encodeURIComponent(badgeSlug)}`);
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
            .prepare("DELETE FROM user_features WHERE login = ? AND feature = ?")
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
  else if (path === "/admin/badges") response = await badgesPage(env, email, csrf);
  else if (path === "/admin/birthdays")
    response = await birthdaysPage(env, email, csrf);
  else if (badgeSlug) response = await badgePage(env, email, csrf, badgeSlug);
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
