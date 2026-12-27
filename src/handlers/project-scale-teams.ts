import { Env, UserData } from "../types";
import {
  getBearerToken,
  jsonRes,
  resolveUserToken,
  textRes,
  tokenFailureResponse,
  validateSession,
} from "../utils";
import { intraFetch } from "../rate";
import { markCache } from "../metrics";
import { mintAvatarUrl } from "./avatar";

const API_BASE = "https://api.intra.42.fr";
const CACHE_TTL_SECONDS = 5 * 60;
const MAX_SCALE_TEAM_PAGES = 20;

interface RawPerson {
  login?: unknown;
  displayname?: unknown;
  usual_full_name?: unknown;
  image?: {
    link?: unknown;
    versions?: { small?: unknown; medium?: unknown; large?: unknown };
  };
  projects_user_id?: unknown;
}

export interface NormalizedPerson {
  login: string;
  displayName: string | null;
  /** Raw 42 photo URL; signed on the way out so it never goes stale in cache. */
  avatar: string | null;
}

export interface NormalizedScaleTeam {
  id: number;
  beginAt: string | null;
  endAt: string | null;
  durationMinutes: number | null;
  grade: string | null;
  finalMark: number | null;
  flag: { id: number | null; name: string; positive: boolean } | null;
  scale: { id: number | null; name: string | null; kind: string | null } | null;
  comment: string | null;
  feedback: string | null;
  corrector: NormalizedPerson | null;
  correctorHidden: boolean;
  correcteds: NormalizedPerson[];
  correctedsHidden: boolean;
  team: {
    id: number | null;
    name: string | null;
    projectId: number | null;
    finalMark: number | null;
    users: NormalizedPerson[];
  } | null;
}

export interface ProjectAttempt {
  projectsUserId: number | null;
  /** 1-based chronological attempt number (oldest first, newest highest). */
  attempt: number;
  /** Project total mark for this attempt (team final mark, falling back to a scale team mark). */
  finalMark: number | null;
  scaleTeams: NormalizedScaleTeam[];
}

export interface ProjectScaleTeamsPayload {
  project: { id: number; name: string | null; slug: string };
  attempts: ProjectAttempt[];
}

const asString = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
};

const asNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
};

function normalizePerson(value: unknown): NormalizedPerson | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as RawPerson;
  const login = asString(raw.login)?.toLowerCase();
  if (!login) return null;
  const versions = raw.image?.versions;
  const avatar =
    asString(versions?.small) ??
    asString(versions?.medium) ??
    asString(raw.image?.link) ??
    asString(versions?.large) ??
    null;
  return {
    login,
    displayName:
      asString(raw.usual_full_name) ??
      asString(raw.displayname) ??
      null,
    avatar,
  };
}

function normalizePeople(value: unknown): NormalizedPerson[] {
  if (!Array.isArray(value)) return [];
  const out: NormalizedPerson[] = [];
  const seen = new Set<string>();
  for (const item of value) {
    const person = normalizePerson(item);
    if (!person || seen.has(person.login)) continue;
    seen.add(person.login);
    out.push(person);
  }
  return out;
}

/** Maps one raw 42 scale_team into the compact PWA shape. */
export function normalizeScaleTeam(raw: unknown): NormalizedScaleTeam | null {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Record<string, any>;
  const id = asNumber(item.id);
  if (id == null) return null;

  const scaleRaw = item.scale && typeof item.scale === "object" ? item.scale : null;
  const durationMinutes = asNumber(scaleRaw?.duration);
  const beginAt = asString(item.begin_at);
  let endAt = asString(item.end_at);
  if (!endAt && beginAt && durationMinutes != null) {
    const startMs = Date.parse(beginAt);
    if (Number.isFinite(startMs)) {
      endAt = new Date(startMs + durationMinutes * 60_000).toISOString();
    }
  }

  const flagRaw = item.flag && typeof item.flag === "object" ? item.flag : null;
  const flagName = asString(flagRaw?.name);
  const flagId = asNumber(flagRaw?.id);
  const teamRaw = item.team && typeof item.team === "object" ? item.team : null;
  const teamUsers = Array.isArray(teamRaw?.users) ? teamRaw.users : [];
  const teamName = asString(teamRaw?.name);
  const teamId = asNumber(teamRaw?.id);
  const projectId = asNumber(teamRaw?.project_id);
  const teamFinalMark = asNumber(teamRaw?.final_mark);

  const correctorHidden = typeof item.corrector === "string";
  const correctedsHidden = typeof item.correcteds === "string";
  const corrector = correctorHidden ? null : normalizePerson(item.corrector);
  const correcteds = correctedsHidden ? [] : normalizePeople(item.correcteds);

  const gradeValue = item.grade;
  const grade =
    typeof gradeValue === "string"
      ? asString(gradeValue)
      : typeof gradeValue === "number" && Number.isFinite(gradeValue)
        ? String(gradeValue)
        : null;

  return {
    id,
    beginAt,
    endAt,
    durationMinutes,
    grade,
    finalMark: asNumber(item.final_mark),
    flag:
      flagRaw && (flagId != null || flagName)
        ? {
            id: flagId,
            name: flagName ?? "",
            positive: Boolean(flagRaw.positive),
          }
        : null,
    scale: scaleRaw
      ? {
          id: asNumber(scaleRaw.id),
          name: asString(scaleRaw.name),
          kind: asString(scaleRaw.kind),
        }
      : null,
    comment: asString(item.comment),
    feedback: asString(item.feedback),
    corrector,
    correctorHidden,
    correcteds,
    correctedsHidden,
    team: teamRaw
      ? {
          id: teamId,
          name: teamName,
          projectId,
          finalMark: teamFinalMark,
          users: normalizePeople(teamUsers),
        }
      : null,
  };
}

function projectsUserIdFor(
  raw: Record<string, any>,
  targetLogin: string,
): number | null {
  const users = Array.isArray(raw?.team?.users) ? raw.team.users : [];
  const match = users.find(
    (u: { login?: unknown }) =>
      typeof u?.login === "string" &&
      u.login.toLowerCase() === targetLogin,
  );
  return asNumber(match?.projects_user_id);
}

/**
 * Keeps the target user's scale teams for one project and groups them per
 * attempt/retry (`projects_user_id`). Newest attempt is returned first.
 */
export function groupScaleTeamsByAttempt(
  rawScaleTeams: unknown[],
  projectId: number,
  targetLogin: string,
): ProjectAttempt[] {
  const login = targetLogin.trim().toLowerCase();
  const groups = new Map<
    string,
    { projectsUserId: number | null; earliest: number; teams: NormalizedScaleTeam[] }
  >();

  for (const raw of rawScaleTeams) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, any>;
    if (asNumber(item.team?.project_id) !== projectId) continue;
    const teamUsers = Array.isArray(item.team?.users) ? item.team.users : [];
    const isInTeam = teamUsers.some(
      (u: { login?: unknown }) =>
        typeof u?.login === "string" && u.login.toLowerCase() === login,
    );
    const isInCorrecteds =
      Array.isArray(item.correcteds) &&
      item.correcteds.some(
        (u: { login?: unknown }) =>
          typeof u?.login === "string" && u.login.toLowerCase() === login,
      );
    // A user can also evaluate other teams on the same project: those scale
    // teams list them as corrector, not as a member/corrected of the team.
    if (!isInTeam && !isInCorrecteds) continue;

    const team = normalizeScaleTeam(item);
    if (!team) continue;

    const projectsUserId = projectsUserIdFor(item, login);
    // Each retry creates its own team: group by team id so multiple retries
    // (including flagged ones) stay separate attempts, while several
    // evaluations of the same team remain together.
    const key =
      team.team?.id != null
        ? `team:${team.team.id}`
        : projectsUserId != null
          ? `pu:${projectsUserId}`
          : `st:${team.id}`;
    const beginMs = team.beginAt ? Date.parse(team.beginAt) : NaN;
    const begin = Number.isFinite(beginMs) ? beginMs : Number.MAX_SAFE_INTEGER;
    const existing = groups.get(key);
    if (existing) {
      existing.earliest = Math.min(existing.earliest, begin);
      existing.teams.push(team);
    } else {
      groups.set(key, {
        projectsUserId,
        earliest: begin,
        teams: [team],
      });
    }
  }

  const ordered = [...groups.values()].sort((a, b) => a.earliest - b.earliest);
  return ordered
    .map((group, index) => {
      const scaleTeams = group.teams.sort((a, b) => {
        const at = a.beginAt ? Date.parse(a.beginAt) : 0;
        const bt = b.beginAt ? Date.parse(b.beginAt) : 0;
        return bt - at;
      });
      const finalMark =
        scaleTeams.find((t) => t.team?.finalMark != null)?.team?.finalMark ??
        scaleTeams.find((t) => t.finalMark != null)?.finalMark ??
        null;
      return {
        projectsUserId: group.projectsUserId,
        attempt: index + 1,
        finalMark,
        scaleTeams,
      };
    })
    .reverse();
}

async function resolveProject(
  env: Env,
  token: string,
  slug: string,
): Promise<{ id: number; name: string | null; slug: string } | null> {
  try {
    const row = await env.better_intra_d1
      .prepare("SELECT id, name, slug FROM projects WHERE slug = ?")
      .bind(slug)
      .first<{ id: number; name: string; slug: string }>();
    if (row?.id) return { id: row.id, name: row.name ?? null, slug: row.slug };
  } catch {
    /* D1 table missing/unavailable: fall back to the 42 API below */
  }

  const res = await intraFetch(
    env,
    token,
    `${API_BASE}/v2/projects/${encodeURIComponent(slug)}`,
    {},
    { op: "project.scale_teams.project" },
  );
  if (!res.ok) return null;
  const data = (await res.json()) as {
    id?: unknown;
    name?: unknown;
    slug?: unknown;
  };
  const id = asNumber(data?.id);
  if (id == null) return null;
  const project = {
    id,
    name: asString(data?.name),
    slug: asString(data?.slug)?.toLowerCase() ?? slug,
  };
  try {
    await env.better_intra_d1
      .prepare(
        "INSERT OR IGNORE INTO projects (id, name, slug) VALUES (?, ?, ?)",
      )
      .bind(project.id, project.name ?? project.slug, project.slug)
      .run();
  } catch {
    /* best effort cache; the API answer is still usable */
  }
  return project;
}

async function fetchUserScaleTeams(
  env: Env,
  token: string,
  login: string,
): Promise<any[]> {
  const all: any[] = [];
  const seen = new Set<number>();
  for (let page = 1; page <= MAX_SCALE_TEAM_PAGES; page++) {
    const res = await intraFetch(
      env,
      token,
      `${API_BASE}/v2/users/${encodeURIComponent(login)}/scale_teams/as_corrected?page[size]=100&page[number]=${page}&sort=-id`,
      {},
      { op: "project.scale_teams" },
    );
    if (!res.ok) {
      if (page === 1) throw new Error(`42 API error: ${res.status}`);
      break;
    }
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) break;
    for (const item of data) {
      const id = asNumber(item?.id);
      if (id != null) {
        if (seen.has(id)) continue;
        seen.add(id);
      }
      all.push(item);
    }
    if (data.length < 100) break;
  }
  return all;
}

async function decoratePerson(
  env: Env,
  origin: string,
  person: NormalizedPerson,
) {
  return {
    login: person.login,
    displayName: person.displayName,
    avatarUrl: await mintAvatarUrl(env, person.login, origin, person.avatar),
  };
}

async function decorateTeam(env: Env, origin: string, team: NormalizedScaleTeam) {
  return {
    ...team,
    corrector: team.corrector
      ? await decoratePerson(env, origin, team.corrector)
      : null,
    correcteds: await Promise.all(
      team.correcteds.map((p) => decoratePerson(env, origin, p)),
    ),
    team: team.team
      ? {
          id: team.team.id,
          name: team.team.name,
          projectId: team.team.projectId,
          finalMark: team.team.finalMark,
          users: await Promise.all(
            team.team.users.map((p) => decoratePerson(env, origin, p)),
          ),
        }
      : null,
  };
}

async function decoratePayload(
  env: Env,
  origin: string,
  payload: ProjectScaleTeamsPayload,
) {
  return {
    project: payload.project,
    attempts: await Promise.all(
      payload.attempts.map(async (attempt) => ({
        projectsUserId: attempt.projectsUserId,
        attempt: attempt.attempt,
        finalMark: attempt.finalMark,
        scaleTeams: await Promise.all(
          attempt.scaleTeams.map((team) => decorateTeam(env, origin, team)),
        ),
      })),
    ),
  };
}

export async function handleProjectScaleTeams(
  request: Request,
  env: Env,
  loginParam: string,
  existingData: UserData | null,
): Promise<Response> {
  if (request.method !== "GET") return textRes("Method not allowed", 405);

  const authHeader = getBearerToken(request);
  if (!authHeader) return textRes("Missing Authorization Token", 401);
  if (!existingData) return textRes("User not found", 404);
  if (!validateSession(existingData, authHeader)) {
    return textRes("Unauthorized: Invalid Session Token", 401);
  }

  const url = new URL(request.url);
  const targetRaw = url.searchParams.get("target")?.trim().toLowerCase() ?? "";
  const slugRaw = url.searchParams.get("slug")?.trim().toLowerCase() ?? "";
  if (!/^[a-z0-9_-]{1,32}$/.test(targetRaw)) {
    return textRes("Missing or invalid target parameter", 400);
  }
  if (!/^[a-z0-9._-]{1,128}$/.test(slugRaw)) {
    return textRes("Missing or invalid slug parameter", 400);
  }

  const cacheKey = `PROJECT_SCALE_TEAMS_V5_${targetRaw}_${slugRaw}`;
  const cached =
    await env.BETTER_INTRA_KV.get<ProjectScaleTeamsPayload>(cacheKey, {
      type: "json",
    });
  const origin = new URL(request.url).origin;

  if (cached && cached.project?.id) {
    return markCache(
      jsonRes(await decoratePayload(env, origin, cached)),
      "hit",
    );
  }

  const country: string | null =
    (request.cf?.country as string | undefined) || null;
  const tokenResult = await resolveUserToken(
    env,
    existingData,
    loginParam,
    country,
  );
  if ("failure" in tokenResult)
    return tokenFailureResponse(tokenResult.failure);
  const token = tokenResult.token;

  const project = await resolveProject(env, token, slugRaw);
  if (!project) return textRes("Project not found", 404);

  let rawScaleTeams: any[];
  try {
    rawScaleTeams = await fetchUserScaleTeams(env, token, targetRaw);
  } catch (e) {
    const msg = e instanceof Error ? e.message : "42 API error";
    if (msg === "42 API error: 404") return textRes("User not found", 404);
    return textRes(msg, 502);
  }

  const payload: ProjectScaleTeamsPayload = {
    project,
    attempts: groupScaleTeamsByAttempt(rawScaleTeams, project.id, targetRaw),
  };
  await env.BETTER_INTRA_KV.put(cacheKey, JSON.stringify(payload), {
    expirationTtl: CACHE_TTL_SECONDS,
  });

  return markCache(
    jsonRes(await decoratePayload(env, origin, payload)),
    "miss",
  );
}
