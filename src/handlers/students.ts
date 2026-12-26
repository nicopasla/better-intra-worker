import { Env, UserData } from "../types";
import {
  decodeBytes,
  encryptBytes,
  getAppToken,
  getBearerToken,
  getUserToken,
  jsonRes,
  textRes,
  validateSession,
} from "../utils";
import { intraFetch } from "../rate";
import { markCache, recordCacheLookup, type CacheState } from "../metrics";
import { getCustomAvatarMap } from "./custom-avatars";
import { BELGIUM_CAMPUS_ID, requireBelgiumCampus } from "./campus-access";

const API_BASE = "https://api.intra.42.fr";
const PAGE_SIZE = 100;
const STUDENTS_CURSUS_ID = 21;
const STUDENTS_CACHE_TTL = 24 * 60 * 60;
const STUDENTS_CACHE_VERSION = "v2";

const DEFAULT_PAGE_SIZE = 60;
const MAX_PAGE_SIZE = 100;

const MONTH_NAMES = [
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
];

const MONTH_LABELS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

export interface StudentEntry {
  login: string;
  displayname: string;
  image_url: string;
  custom_avatar?: string | null;
  begin_at: string | null;
  blackholed_at: string | null;
  active: boolean;
  alumni: boolean;
  pool_month: string | null;
  pool_year: string | null;
  alumnized_at?: string;
  level?: number;
  correction_point?: number;
  wallet?: number;
}

function checkSecret(request: Request, env: Env): boolean {
  return (
    !!env.PROXY_SECRET &&
    request.headers.get("X-Proxy-Key") === env.PROXY_SECRET
  );
}

export function cursusUsersParams(
  cursusId: number,
  opts?: { future?: boolean; rangeBegin?: string; rangeEnd?: string },
): URLSearchParams {
  const params = new URLSearchParams({
    "filter[cursus_id]": String(cursusId),
    "filter[campus_id]": String(BELGIUM_CAMPUS_ID),
    "page[size]": String(PAGE_SIZE),
  });
  if (opts?.future) params.set("filter[future]", "true");
  if (opts?.rangeBegin && opts?.rangeEnd) {
    params.set("range[begin_at]", `${opts.rangeBegin},${opts.rangeEnd}`);
  }
  return params;
}

async function ensureCacheTable(env: Env): Promise<void> {
  await env.better_intra_d1
    .prepare(
      "CREATE TABLE IF NOT EXISTS students_cache (cursus_id INTEGER NOT NULL, range_begin TEXT NOT NULL, range_end TEXT NOT NULL, data BLOB NOT NULL, cached_at INTEGER NOT NULL, PRIMARY KEY (cursus_id, range_begin, range_end))",
    )
    .run();
}

interface CacheRow {
  data: string;
  cached_at: number;
}

async function readCacheRow(
  env: Env,
  cursusId: number,
  cacheBegin: string,
  cacheEnd: string,
  op = "students",
): Promise<CacheRow | null> {
  await ensureCacheTable(env);
  const cached = await env.better_intra_d1
    .prepare(
      "SELECT data, cached_at FROM students_cache WHERE cursus_id = ? AND range_begin = ? AND range_end = ?",
    )
    .bind(cursusId, cacheBegin, cacheEnd)
    .first<{ data: ArrayBuffer | string; cached_at: number }>();

  if (!cached) {
    if (op) recordCacheLookup(env, op, "empty", -1);
    return null;
  }
  const decoded = await decodeBytes(env, cached.data);
  if (!decoded.ok) {
    if (op) {
      console.warn(
        `[${op}] cache row ${cacheBegin || "-"}/${cacheEnd || "-"} is ${decoded.reason} (age=${Math.floor(Date.now() / 1000) - cached.cached_at}s)`,
      );
      recordCacheLookup(
        env,
        op,
        decoded.reason,
        Math.floor(Date.now() / 1000) - cached.cached_at,
      );
    }
    return null;
  }
  return { data: decoded.text, cached_at: cached.cached_at };
}

function cacheResponse(origin: string | null, row: CacheRow): Response {
  const wrapped = `{"cached_at":${row.cached_at},"data":${row.data}}`;
  return new Response(wrapped, {
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": origin || "*",
    },
  });
}

const REFRESH_LEASE_SECONDS = 60;
const REFRESH_RETRY_SECONDS = 300;
const STUDENTS_PARTIAL_CACHE_VERSION = `${STUDENTS_CACHE_VERSION}:partial`;
let refreshCursorColumnReady = false;

async function ensureRefreshTable(env: Env): Promise<void> {
  await env.better_intra_d1
    .prepare(
      "CREATE TABLE IF NOT EXISTS students_refresh (cursus_id INTEGER NOT NULL, range_begin TEXT NOT NULL, range_end TEXT NOT NULL, started_at INTEGER NOT NULL, finished_at INTEGER NOT NULL DEFAULT 0, ok INTEGER, error TEXT, cursor TEXT, PRIMARY KEY (cursus_id, range_begin, range_end))",
    )
    .run();
  if (!refreshCursorColumnReady) {
    refreshCursorColumnReady = true;
    try {
      await env.better_intra_d1
        .prepare("ALTER TABLE students_refresh ADD COLUMN cursor TEXT")
        .run();
    } catch {
      /* column already exists */
    }
  }
}

export interface RefreshRow {
  started_at: number;
  finished_at: number;
  ok: number | null;
  error: string | null;
  cursor?: string | null;
}

export interface StudentCacheMeta {
  stale: boolean;
  refreshing: boolean;
  refresh_failed: boolean;
  partial?: boolean;
}

const NO_REFRESH_META: StudentCacheMeta = {
  stale: false,
  refreshing: false,
  refresh_failed: false,
};

async function readRefreshRow(
  env: Env,
  cursusId: number,
  cacheBegin: string,
  cacheEnd: string,
): Promise<RefreshRow | null> {
  await ensureRefreshTable(env);
  const row = await env.better_intra_d1
    .prepare(
      "SELECT started_at, finished_at, ok, error, cursor FROM students_refresh WHERE cursus_id = ? AND range_begin = ? AND range_end = ?",
    )
    .bind(cursusId, cacheBegin, cacheEnd)
    .first<RefreshRow>();
  return row ?? null;
}

/**
 * Atomically claims the refresh slot for a cache key. Succeeds when there is
 * no active lease, the previous lease expired, or the last refresh succeeded /
 * its retry cooldown elapsed (or the caller forced a retry).
 */
async function claimStudentRefresh(
  env: Env,
  cursusId: number,
  cacheBegin: string,
  cacheEnd: string,
  now: number,
  force: boolean,
): Promise<boolean> {
  await ensureRefreshTable(env);
  const leaseCutoff = now - REFRESH_LEASE_SECONDS;
  const retryCutoff = now - REFRESH_RETRY_SECONDS;
  const result = await env.better_intra_d1
    .prepare(
      `INSERT INTO students_refresh (cursus_id, range_begin, range_end, started_at, finished_at, ok, error)
       VALUES (?, ?, ?, ?, 0, NULL, NULL)
       ON CONFLICT(cursus_id, range_begin, range_end) DO UPDATE SET
         started_at = excluded.started_at,
         finished_at = 0,
         ok = NULL,
         error = NULL
       WHERE (students_refresh.finished_at = 0 AND students_refresh.started_at <= ?)
          OR (students_refresh.finished_at > 0 AND (students_refresh.ok = 1 OR ? = 1 OR students_refresh.finished_at <= ?))`,
    )
    .bind(
      cursusId,
      cacheBegin,
      cacheEnd,
      now,
      leaseCutoff,
      force ? 1 : 0,
      retryCutoff,
    )
    .run();
  return (result.meta?.changes ?? 0) > 0;
}

export function refreshMeta(
  state: RefreshRow | null,
  now: number,
  claimed: boolean,
  stale: boolean,
  partial = false,
): StudentCacheMeta {
  // finished_at = 0 means the refresh is incomplete (possibly between bounded
  // fetch slices), so clients keep polling until it finishes or fails.
  const running = claimed || Boolean(state && state.finished_at === 0);
  const failed =
    !running &&
    Boolean(
      state &&
      state.finished_at > 0 &&
      state.ok === 0 &&
      state.finished_at > now - REFRESH_RETRY_SECONDS,
    );
  return partial
    ? { stale, refreshing: running, refresh_failed: failed, partial: true }
    : { stale, refreshing: running, refresh_failed: failed };
}

async function finishStudentRefresh(
  env: Env,
  cursusId: number,
  cacheBegin: string,
  cacheEnd: string,
  ok: boolean,
  error: string | null,
): Promise<void> {
  const finishedAt = Math.floor(Date.now() / 1000);
  await env.better_intra_d1
    .prepare(
      "UPDATE students_refresh SET finished_at = ?, ok = ?, error = ?, cursor = CASE WHEN ? = 1 THEN NULL ELSE cursor END WHERE cursus_id = ? AND range_begin = ? AND range_end = ?",
    )
    .bind(
      finishedAt,
      ok ? 1 : 0,
      error,
      ok ? 1 : 0,
      cursusId,
      cacheBegin,
      cacheEnd,
    )
    .run();
}

/** Marks the slice as finished without completing the refresh, so the next
 *  polling request can claim it and continue from the saved cursor. */
async function saveRefreshProgress(
  env: Env,
  cursusId: number,
  cacheBegin: string,
  cacheEnd: string,
  cursor: string,
): Promise<void> {
  await env.better_intra_d1
    .prepare(
      "UPDATE students_refresh SET started_at = 0, finished_at = 0, ok = NULL, error = NULL, cursor = ? WHERE cursus_id = ? AND range_begin = ? AND range_end = ?",
    )
    .bind(cursor, cursusId, cacheBegin, cacheEnd)
    .run();
}

interface RawCursusUser {
  begin_at?: string | null;
  blackholed_at?: string | null;
  level?: number;
  user: {
    login: string;
    displayname?: string;
    first_name?: string;
    last_name?: string;
    image?: { versions?: { small?: string } };
    kind?: string;
    "active?"?: boolean;
    "alumni?"?: boolean;
    pool_month?: string | null;
    pool_year?: string | null;
    alumnized_at?: string | null;
    correction_point?: number;
    wallet?: number;
  };
}

interface RosterWindow {
  start: string;
  end: string;
  page: number;
}

const MAX_REFRESH_PAGES_PER_SLICE = 3;
const ROSTER_START_YEAR = 2017;

function rosterWindows(): RosterWindow[] {
  const nowYear = new Date().getUTCFullYear();
  const windows: RosterWindow[] = [];
  // Newest years first so the first page has current students immediately;
  // older cohorts stream in as subsequent slices complete.
  for (let year = nowYear; year >= ROSTER_START_YEAR; year--) {
    windows.push({
      start: `${year}-01-01`,
      end: `${year + 1}-01-01`,
      page: 1,
    });
  }
  return windows;
}

function parseRosterCursor(
  raw: string | null | undefined,
): RosterWindow[] | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    const windows: RosterWindow[] = [];
    for (const item of parsed) {
      const w = item as Partial<RosterWindow> | null;
      if (
        !w ||
        typeof w.start !== "string" ||
        typeof w.end !== "string" ||
        typeof w.page !== "number" ||
        !Number.isInteger(w.page) ||
        w.page < 1 ||
        w.start >= w.end
      ) {
        return null;
      }
      windows.push({ start: w.start, end: w.end, page: w.page });
    }
    return windows;
  } catch {
    return null;
  }
}

function splitRosterWindow(
  window: RosterWindow,
): [RosterWindow, RosterWindow] | null {
  const start = Date.parse(`${window.start}T00:00:00Z`);
  const end = Date.parse(`${window.end}T00:00:00Z`);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (end - start <= 86_400_000) return null;
  const mid = new Date(start + Math.floor((end - start) / 2))
    .toISOString()
    .slice(0, 10);
  if (mid <= window.start || mid >= window.end) return null;
  return [
    { start: window.start, end: mid, page: 1 },
    { start: mid, end: window.end, page: 1 },
  ];
}

function toStudentEntry(u: RawCursusUser): StudentEntry {
  return {
    login: u.user.login,
    displayname:
      u.user.displayname ||
      [u.user.first_name, u.user.last_name].filter(Boolean).join(" ") ||
      u.user.login,
    image_url:
      u.user.image?.versions?.small ||
      `https://cdn.intra.42.fr/users/${u.user.login}.jpg`,
    begin_at: u.begin_at ?? null,
    blackholed_at: u.blackholed_at ?? null,
    active: u.user["active?"] ?? true,
    alumni: u.user["alumni?"] ?? false,
    pool_month: u.user.pool_month ?? null,
    pool_year: u.user.pool_year ?? null,
    level: u.level ?? 0,
    correction_point: u.user.correction_point ?? 0,
    wallet: u.user.wallet ?? 0,
    ...(u.user.alumnized_at ? { alumnized_at: u.user.alumnized_at } : {}),
  };
}

async function fetchRosterPage(
  env: Env,
  token: string,
  cursusId: number,
  window: RosterWindow,
): Promise<
  { ok: true; users: RawCursusUser[] } | { ok: false; status: number }
> {
  const params = cursusUsersParams(cursusId, {
    rangeBegin: window.start,
    rangeEnd: window.end,
  });
  params.set("page[number]", String(window.page));
  const apiRes = await intraFetch(
    env,
    token,
    `${API_BASE}/v2/cursus_users?${params}`,
    {},
    { op: "students" },
  );
  if (!apiRes.ok) return { ok: false, status: apiRes.status };
  const users = (await apiRes.json()) as RawCursusUser[];
  if (!Array.isArray(users)) return { ok: false, status: 502 };
  return { ok: true, users };
}

/**
 * Runs one bounded refresh slice. The date-range cursor and partial roster are
 * persisted after every upstream page, so a slice finishes well within the
 * worker lifetime and the next polling request resumes where it stopped.
 * If a range hits the 42 pagination cap, it is split in half and retried.
 */
async function runStudentRefreshSlice(
  env: Env,
  existingData: UserData,
  loginParam: string,
  country: string | null,
  cursusId: number,
  cacheBegin: string,
  cacheEnd: string,
  maxPages: number,
): Promise<"done" | "progress" | "failed"> {
  try {
    let token: string | null = null;
    try {
      token = await getUserToken(env, existingData, loginParam, country, {
        appTokenFallback: true,
      });
    } catch {
      token = null;
    }
    if (!token) {
      await finishStudentRefresh(
        env,
        cursusId,
        cacheBegin,
        cacheEnd,
        false,
        "no_token",
      );
      return "failed";
    }

    const state = await readRefreshRow(env, cursusId, cacheBegin, cacheEnd);
    let stack = parseRosterCursor(state?.cursor ?? null);
    const roster = new Map<string, StudentEntry>();
    if (stack) {
      const partialRow = await readCacheRow(
        env,
        cursusId,
        STUDENTS_PARTIAL_CACHE_VERSION,
        cacheEnd,
        "",
      );
      if (partialRow) {
        try {
          const entries = JSON.parse(partialRow.data) as StudentEntry[];
          for (const entry of entries) {
            if (entry?.login) roster.set(entry.login, entry);
          }
        } catch {
          /* start the slice with whatever the next pages provide */
        }
      }
    } else {
      stack = rosterWindows();
      await writePartialCache(
        env,
        cursusId,
        STUDENTS_PARTIAL_CACHE_VERSION,
        cacheEnd,
        [],
      );
      await saveRefreshProgress(
        env,
        cursusId,
        cacheBegin,
        cacheEnd,
        JSON.stringify(stack),
      );
    }

    let pages = 0;
    while (stack.length > 0 && pages < maxPages) {
      const window = stack[0];
      const res = await fetchRosterPage(env, token, cursusId, window);
      pages++;
      if (!res.ok) {
        if (window.page > 1) {
          const split = splitRosterWindow(window);
          if (split) {
            stack.splice(0, 1, ...split);
            await saveRefreshProgress(
              env,
              cursusId,
              cacheBegin,
              cacheEnd,
              JSON.stringify(stack),
            );
            continue;
          }
        }
        await finishStudentRefresh(
          env,
          cursusId,
          cacheBegin,
          cacheEnd,
          false,
          `upstream_${res.status}`,
        );
        return "failed";
      }

      for (const u of res.users) {
        if (u.user.kind === "admin" || !u.user.login) continue;
        roster.set(u.user.login, toStudentEntry(u));
      }
      if (res.users.length < PAGE_SIZE) stack.shift();
      else stack[0] = { ...window, page: window.page + 1 };

      const entries = [...roster.values()];
      await writePartialCache(
        env,
        cursusId,
        STUDENTS_PARTIAL_CACHE_VERSION,
        cacheEnd,
        entries,
      );

      if (stack.length === 0) {
        await writeCache(env, cursusId, cacheBegin, cacheEnd, entries);
        await finishStudentRefresh(
          env,
          cursusId,
          cacheBegin,
          cacheEnd,
          true,
          null,
        );
        return "done";
      }
      await saveRefreshProgress(
        env,
        cursusId,
        cacheBegin,
        cacheEnd,
        JSON.stringify(stack),
      );
    }

    if (stack.length === 0) {
      const entries = [...roster.values()];
      await writeCache(env, cursusId, cacheBegin, cacheEnd, entries);
      await finishStudentRefresh(
        env,
        cursusId,
        cacheBegin,
        cacheEnd,
        true,
        null,
      );
      return "done";
    }
    return "progress";
  } catch (e) {
    try {
      await finishStudentRefresh(
        env,
        cursusId,
        cacheBegin,
        cacheEnd,
        false,
        e instanceof Error ? e.message : String(e),
      );
    } catch {
      /* best effort: the lease expires and a later request resumes */
    }
    return "failed";
  }
}

async function fetchAllCursusUsers(
  env: Env,
  cursusId: number,
  rangeBegin?: string,
  rangeEnd?: string,
  opts?: {
    future?: boolean;
    token?: string;
    onPage?: (partial: StudentEntry[]) => void | Promise<void>;
  },
): Promise<StudentEntry[] | null> {
  const token = opts?.token ?? (await getAppToken(env));
  const all: StudentEntry[] = [];
  let page = 1;

  while (true) {
    const params = cursusUsersParams(cursusId, {
      future: opts?.future,
      rangeBegin,
      rangeEnd,
    });
    params.set("page[number]", String(page));

    const apiRes = await intraFetch(
      env,
      token,
      `${API_BASE}/v2/cursus_users?${params}`,
      {},
      { op: "students" },
    );
    if (!apiRes.ok) return null;

    const users = (await apiRes.json()) as Array<{
      begin_at?: string | null;
      blackholed_at?: string | null;
      level?: number;
      user: {
        login: string;
        displayname?: string;
        first_name?: string;
        last_name?: string;
        image?: { versions?: { small?: string } };
        kind?: string;
        "active?"?: boolean;
        "alumni?"?: boolean;
        pool_month?: string | null;
        pool_year?: string | null;
        alumnized_at?: string | null;
        correction_point?: number;
        wallet?: number;
      };
    }>;

    if (users.length === 0) break;

    for (const u of users) {
      if (u.user.kind === "admin") continue;
      all.push({
        login: u.user.login,
        displayname:
          u.user.displayname ||
          [u.user.first_name, u.user.last_name].filter(Boolean).join(" ") ||
          u.user.login,
        image_url:
          u.user.image?.versions?.small ||
          `https://cdn.intra.42.fr/users/${u.user.login}.jpg`,
        begin_at: u.begin_at ?? null,
        blackholed_at: u.blackholed_at ?? null,
        active: u.user["active?"] ?? true,
        alumni: u.user["alumni?"] ?? false,
        pool_month: u.user.pool_month ?? null,
        pool_year: u.user.pool_year ?? null,
        level: u.level ?? 0,
        correction_point: u.user.correction_point ?? 0,
        wallet: u.user.wallet ?? 0,
        ...(u.user.alumnized_at ? { alumnized_at: u.user.alumnized_at } : {}),
      });
    }

    if (opts?.onPage) await opts.onPage(all);

    if (users.length < PAGE_SIZE) break;
    page++;
  }

  return all;
}

async function writeCache(
  env: Env,
  cursusId: number,
  cacheBegin: string,
  cacheEnd: string,
  all: StudentEntry[],
  cachedAt?: number,
): Promise<number> {
  await ensureCacheTable(env);
  const now = cachedAt ?? Math.floor(Date.now() / 1000);
  await env.better_intra_d1
    .prepare(
      "INSERT OR REPLACE INTO students_cache (cursus_id, range_begin, range_end, data, cached_at) VALUES (?, ?, ?, ?, ?)",
    )
    .bind(
      cursusId,
      cacheBegin,
      cacheEnd,
      await encryptBytes(env, JSON.stringify(all)),
      now,
    )
    .run();
  return now;
}

/** Persists an in-progress snapshot marked with cached_at = 0. */
function writePartialCache(
  env: Env,
  cursusId: number,
  cacheBegin: string,
  cacheEnd: string,
  all: StudentEntry[],
): Promise<number> {
  return writeCache(env, cursusId, cacheBegin, cacheEnd, all, 0);
}

export type StudentSortField = "name" | "date";
export type StudentSortDir = "asc" | "desc";
export type StudentStatusFilter = "none" | "blackhole" | "alumni" | "freeze";

export interface StudentPageOptions {
  offset: number;
  limit: number;
  sort: StudentSortField;
  dir: StudentSortDir;
  filter: StudentStatusFilter;
  poolMonth: number | null;
  poolYear: number | null;
  q: string;
}

export interface StudentPageResult {
  total: number;
  active: number;
  filtered: number;
  data: StudentEntry[];
  options?: {
    intakes: { month: number; year: number; label: string }[];
    poolYears: number[];
  };
}

function normalizeSearch(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function isFutureStudent(e: StudentEntry, now = Date.now()): boolean {
  if (!e.begin_at) return false;
  const t = new Date(e.begin_at).getTime();
  return Number.isFinite(t) && t > now;
}

function isBlackholed(e: StudentEntry, now = Date.now()): boolean {
  return (
    e.active === false &&
    typeof e.blackholed_at === "string" &&
    new Date(e.blackholed_at).getTime() < now
  );
}

function isFrozen(e: StudentEntry, now = Date.now()): boolean {
  return (
    e.active === false &&
    typeof e.blackholed_at === "string" &&
    new Date(e.blackholed_at).getTime() >= now
  );
}

function beginTimestamp(e: StudentEntry): number {
  return e.begin_at ? new Date(e.begin_at).getTime() : 0;
}

function poolTimestamp(e: StudentEntry): number {
  if (!e.pool_year || !e.pool_month) return 0;
  const d = new Date(Date.parse(`${e.pool_month} 1, ${e.pool_year}`));
  return Number.isNaN(d.getTime()) ? 0 : d.getTime();
}

function monthNumber(name?: string | null): number | null {
  if (!name) return null;
  const idx = MONTH_NAMES.indexOf(name.toLowerCase());
  return idx === -1 ? null : idx + 1;
}

function poolIntakes(
  entries: StudentEntry[],
  currentYear: number,
): { month: number; year: number; label: string }[] {
  const seen = new Set<string>();
  const list: { month: number; year: number; label: string }[] = [];
  for (const e of entries) {
    const y = Number(e.pool_year);
    const m = monthNumber(e.pool_month);
    if (!Number.isInteger(y) || y <= 0 || y > currentYear || m == null)
      continue;
    const key = `${m}-${y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push({ month: m, year: y, label: `${MONTH_LABELS[m - 1]} ${y}` });
  }
  return list.sort((a, b) => b.year - a.year || b.month - a.month);
}

function yearOptions(currentYear: number): number[] {
  const years: number[] = [];
  for (let y = currentYear; y >= 2023; y--) years.push(y);
  return years;
}

function poolYearOptions(
  entries: StudentEntry[],
  currentYear: number,
): number[] {
  const years = new Set<number>();
  for (const e of entries) {
    const y = Number(e.pool_year);
    if (Number.isInteger(y) && y > 0 && y <= currentYear) years.add(y);
  }
  const list = [...years].sort((a, b) => b - a);
  return list.length > 0 ? list : yearOptions(currentYear);
}

export function paginateStudents(
  entries: StudentEntry[],
  opts: StudentPageOptions,
): StudentPageResult {
  const now = Date.now();
  const base = entries.filter((e) => !isFutureStudent(e, now));
  const active = base.filter((e) => e.active !== false).length;

  const q = normalizeSearch(opts.q.trim());
  const filtered = base.filter((e) => {
    if (opts.filter === "blackhole" && !isBlackholed(e, now)) return false;
    if (opts.filter === "alumni" && !e.alumni) return false;
    if (opts.filter === "freeze" && !isFrozen(e, now)) return false;
    if (opts.poolMonth != null) {
      if (
        e.pool_year !== String(opts.poolYear) ||
        e.pool_month?.toLowerCase() !== MONTH_NAMES[opts.poolMonth - 1]
      )
        return false;
    } else if (opts.poolYear != null && e.pool_year !== String(opts.poolYear)) {
      return false;
    }
    return !q || normalizeSearch(`${e.login} ${e.displayname}`).includes(q);
  });

  let display: StudentEntry[];
  if (opts.filter === "blackhole") {
    display = [...filtered].sort(
      (a, b) =>
        new Date(b.blackholed_at ?? 0).getTime() -
        new Date(a.blackholed_at ?? 0).getTime(),
    );
  } else if (opts.filter === "alumni") {
    display = [...filtered].sort((a, b) => {
      const ta = a.alumnized_at ? new Date(a.alumnized_at).getTime() : 0;
      const tb = b.alumnized_at ? new Date(b.alumnized_at).getTime() : 0;
      return tb - ta;
    });
  } else if (opts.sort === "date") {
    display = [...filtered].sort((a, b) => {
      const diff = beginTimestamp(b) - beginTimestamp(a);
      const result = opts.dir === "desc" ? diff : -diff;
      return result || a.login.localeCompare(b.login);
    });
  } else {
    display = [...filtered].sort((a, b) => {
      const an = normalizeSearch(`${a.displayname || a.login}`);
      const bn = normalizeSearch(`${b.displayname || b.login}`);
      const cmp = an.localeCompare(bn) || a.login.localeCompare(b.login);
      return opts.dir === "asc" ? cmp : -cmp;
    });
  }

  const result: StudentPageResult = {
    total: base.length,
    active,
    filtered: display.length,
    data: display.slice(opts.offset, opts.offset + opts.limit),
  };

  if (opts.offset === 0) {
    const currentYear = new Date(now).getFullYear();
    result.options = {
      intakes: poolIntakes(base, currentYear),
      poolYears: poolYearOptions(base, currentYear),
    };
  }

  return result;
}

export function parseStudentPageOptions(url: URL): StudentPageOptions {
  const limitRaw = Number(url.searchParams.get("limit"));
  const limit =
    Number.isFinite(limitRaw) && limitRaw > 0
      ? Math.min(Math.floor(limitRaw), MAX_PAGE_SIZE)
      : DEFAULT_PAGE_SIZE;
  const offsetRaw = Number(url.searchParams.get("offset"));
  const offset =
    Number.isFinite(offsetRaw) && offsetRaw > 0 ? Math.floor(offsetRaw) : 0;
  const sort: StudentSortField =
    url.searchParams.get("sort") === "date" ? "date" : "name";
  const dirParam = url.searchParams.get("dir");
  const dir: StudentSortDir =
    dirParam === "asc" || dirParam === "desc"
      ? dirParam
      : sort === "name"
        ? "asc"
        : "desc";
  const filterParam = url.searchParams.get("filter");
  const filter: StudentStatusFilter =
    filterParam === "blackhole" ||
    filterParam === "alumni" ||
    filterParam === "freeze"
      ? filterParam
      : "none";
  const poolMonthRaw = Number(url.searchParams.get("pool_month"));
  const poolMonth =
    Number.isInteger(poolMonthRaw) && poolMonthRaw >= 1 && poolMonthRaw <= 12
      ? poolMonthRaw
      : null;
  const poolYearRaw = Number(url.searchParams.get("pool_year"));
  const poolYear =
    Number.isInteger(poolYearRaw) && poolYearRaw > 0 ? poolYearRaw : null;
  return {
    offset,
    limit,
    sort,
    dir,
    filter,
    poolMonth,
    poolYear,
    q: url.searchParams.get("q") ?? "",
  };
}

function withRefreshMeta(
  origin: string | null,
  row: CacheRow,
  meta: StudentCacheMeta,
): Response {
  const wrapped = `{"cached_at":${row.cached_at},"data":${row.data},"stale":${meta.stale},"refreshing":${meta.refreshing},"refresh_failed":${meta.refresh_failed},"partial":${Boolean(meta.partial)}}`;
  return new Response(wrapped, {
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": origin || "*",
    },
  });
}

export async function handleStudentsList(
  request: Request,
  env: Env,
  origin: string | null,
  loginParam: string,
  existingData: UserData | null,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (request.method !== "GET") return textRes("Method not allowed", 405);

  const bearer = getBearerToken(request);
  if (
    !bearer ||
    !loginParam ||
    !existingData ||
    !validateSession(existingData, bearer)
  ) {
    return textRes("Unauthorized", 401);
  }

  const denied = await requireBelgiumCampus(
    request,
    env,
    loginParam,
    existingData,
  );
  if (denied) return denied;

  const url = new URL(request.url);
  const paged = url.searchParams.has("limit");
  const pageOpts = paged ? parseStudentPageOptions(url) : null;
  const forceRefresh = url.searchParams.get("refresh") === "1";

  const respond = async (
    row: CacheRow,
    cacheState: CacheState = "hit",
    meta: StudentCacheMeta = NO_REFRESH_META,
  ): Promise<Response> => {
    const avatars = await getCustomAvatarMap(env);
    if (!paged && avatars.size === 0) {
      return markCache(withRefreshMeta(origin, row, meta), cacheState);
    }

    let entries: StudentEntry[] = [];
    try {
      entries = JSON.parse(row.data) as StudentEntry[];
    } catch {
      entries = [];
    }
    if (avatars.size > 0) {
      for (const entry of entries) {
        entry.custom_avatar = avatars.get(entry.login.toLowerCase()) ?? null;
      }
    }
    if (!paged || !pageOpts) {
      return markCache(
        jsonRes({ cached_at: row.cached_at, data: entries, ...meta }),
        cacheState,
      );
    }
    return markCache(
      jsonRes({
        cached_at: row.cached_at,
        ...paginateStudents(entries, pageOpts),
        ...meta,
      }),
      cacheState,
    );
  };

  const fullRow = await readCacheRow(
    env,
    STUDENTS_CURSUS_ID,
    STUDENTS_CACHE_VERSION,
    "",
  );
  const now = Math.floor(Date.now() / 1000);
  if (fullRow && fullRow.cached_at > now - STUDENTS_CACHE_TTL) {
    recordCacheLookup(env, "students", "hit", now - fullRow.cached_at);
    return respond(fullRow, "hit");
  }
  // Only a real-completed row is a stale snapshot. Legacy partial rows
  // (cached_at = 0) are ignored in favour of the dedicated partial cache.
  const staleFull = fullRow && fullRow.cached_at > 0 ? fullRow : null;
  if (staleFull) {
    recordCacheLookup(env, "students", "stale", now - staleFull.cached_at);
  }

  const readPartialEntries = async (): Promise<StudentEntry[]> => {
    const row = await readCacheRow(
      env,
      STUDENTS_CURSUS_ID,
      STUDENTS_PARTIAL_CACHE_VERSION,
      "",
      "",
    );
    if (!row) return [];
    try {
      const parsed = JSON.parse(row.data) as unknown;
      return Array.isArray(parsed) ? (parsed as StudentEntry[]) : [];
    } catch {
      return [];
    }
  };

  const country: string | null =
    (request.cf?.country as string | undefined) || null;
  const claimed = await claimStudentRefresh(
    env,
    STUDENTS_CURSUS_ID,
    STUDENTS_CACHE_VERSION,
    "",
    now,
    forceRefresh,
  );

  if (claimed && staleFull) {
    // Never delay stale data: run a bounded refresh slice in the background.
    // The next polling request advances the cursor again.
    const job = runStudentRefreshSlice(
      env,
      existingData,
      loginParam,
      country,
      STUDENTS_CURSUS_ID,
      STUDENTS_CACHE_VERSION,
      "",
      MAX_REFRESH_PAGES_PER_SLICE,
    ).catch(() => {});
    if (ctx) ctx.waitUntil(job);
    else await job;
    return respond(
      staleFull,
      "stale",
      refreshMeta(null, now, true, true, false),
    );
  }

  if (claimed && !staleFull) {
    let partialEntries = await readPartialEntries();
    await runStudentRefreshSlice(
      env,
      existingData,
      loginParam,
      country,
      STUDENTS_CURSUS_ID,
      STUDENTS_CACHE_VERSION,
      "",
      partialEntries.length === 0 ? 1 : MAX_REFRESH_PAGES_PER_SLICE,
    ).catch(() => {});
  }

  if (staleFull) {
    const state = await readRefreshRow(
      env,
      STUDENTS_CURSUS_ID,
      STUDENTS_CACHE_VERSION,
      "",
    );
    return respond(
      staleFull,
      "stale",
      refreshMeta(state, Math.floor(Date.now() / 1000), false, true, false),
    );
  }

  const latestNow = Math.floor(Date.now() / 1000);
  const latestFull = await readCacheRow(
    env,
    STUDENTS_CURSUS_ID,
    STUDENTS_CACHE_VERSION,
    "",
  );
  if (latestFull && latestFull.cached_at > latestNow - STUDENTS_CACHE_TTL) {
    recordCacheLookup(env, "students", "hit", latestNow - latestFull.cached_at);
    return respond(latestFull, "hit");
  }

  const partialEntries = await readPartialEntries();
  const state = await readRefreshRow(
    env,
    STUDENTS_CURSUS_ID,
    STUDENTS_CACHE_VERSION,
    "",
  );
  if (partialEntries.length > 0) {
    return respond(
      { data: JSON.stringify(partialEntries), cached_at: 0 },
      "stale",
      refreshMeta(state, latestNow, false, false, true),
    );
  }

  const meta = refreshMeta(state, latestNow, false, false, false);
  if (paged && pageOpts) {
    return markCache(
      jsonRes({
        cached_at: 0,
        total: 0,
        active: 0,
        filtered: 0,
        offset: pageOpts.offset,
        limit: pageOpts.limit,
        data: [],
        stale: false,
        refreshing: meta.refreshing,
        refresh_failed: meta.refresh_failed,
      }),
      "miss",
    );
  }
  return markCache(
    jsonRes({
      cached_at: 0,
      data: [],
      stale: false,
      refreshing: meta.refreshing,
      refresh_failed: meta.refresh_failed,
    }),
    "miss",
  );
}

export async function handleFutureStudentsList(
  request: Request,
  env: Env,
  origin: string | null,
  loginParam: string,
  existingData: UserData | null,
): Promise<Response> {
  if (request.method !== "GET") return textRes("Method not allowed", 405);

  const bearer = getBearerToken(request);
  if (
    !bearer ||
    !loginParam ||
    !existingData ||
    !validateSession(existingData, bearer)
  ) {
    return textRes("Unauthorized", 401);
  }

  const denied = await requireBelgiumCampus(
    request,
    env,
    loginParam,
    existingData,
  );
  if (denied) return denied;

  const row = await readCacheRow(env, STUDENTS_CURSUS_ID, "FUTURE", "FUTURE");
  const now = Math.floor(Date.now() / 1000);
  if (row && now - row.cached_at < STUDENTS_CACHE_TTL) {
    return cacheResponse(origin, row);
  }

  // Stale or missing: refresh lazily (same 24h TTL as the students tab). On
  // failure, serve the stale cache rather than erroring.
  try {
    const all = await fetchAllCursusUsers(
      env,
      STUDENTS_CURSUS_ID,
      undefined,
      undefined,
      { future: true },
    );
    if (all) {
      const cachedAt = await writeCache(
        env,
        STUDENTS_CURSUS_ID,
        "FUTURE",
        "FUTURE",
        all,
      );
      return jsonRes({ cached_at: cachedAt, data: all });
    }
  } catch {
    /* fall through to stale/empty */
  }

  return row ? cacheResponse(origin, row) : jsonRes({ cached_at: 0, data: [] });
}

export async function handleFutureStudentsRefresh(
  request: Request,
  env: Env,
): Promise<Response> {
  if (request.method !== "GET") return textRes("Method not allowed", 405);
  if (!checkSecret(request, env)) return textRes("Forbidden", 403);

  const all = await fetchAllCursusUsers(
    env,
    STUDENTS_CURSUS_ID,
    undefined,
    undefined,
    { future: true },
  );
  if (!all) return textRes("42 API error", 502);

  const cachedAt = await writeCache(
    env,
    STUDENTS_CURSUS_ID,
    "FUTURE",
    "FUTURE",
    all,
  );
  return jsonRes({ cached_at: cachedAt, data: all });
}
