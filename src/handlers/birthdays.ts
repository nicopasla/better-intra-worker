import { Env, UserData } from "../types";
import { getBearerToken, jsonRes, textRes, validateSession } from "../utils";

/**
 * Admin-managed birthdays. One row per login with the person's display name
 * and the month/day of their birthday (no year is stored). The extension reads
 * its own (or a viewed profile's) record through the authenticated endpoint
 * and shows a birthday easter egg when the date matches today.
 */

export interface Birthday {
  login: string;
  name: string;
  month: number;
  day: number;
}

export interface BirthdayRow {
  login: string;
  name: string;
  month: number;
  day: number;
}

const MAX_NAME_LENGTH = 64;
const DAYS_IN_MONTH = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Trims the birthday display name (the name shown in the greeting). */
export function normalizeBirthdayName(raw: unknown): string | null {
  const value = String(raw ?? "").trim();
  if (!value) return null;
  return value.slice(0, MAX_NAME_LENGTH);
}

/**
 * Accepts `YYYY-MM-DD` (from `<input type="date">`) or `MM-DD`, keeping only
 * the month and day. February 29 is allowed.
 */
export function parseBirthdayDate(
  raw: unknown,
): { month: number; day: number } | null {
  const value = String(raw ?? "").trim();
  const full = value.match(/^\d{4}-(\d{2})-(\d{2})$/);
  const short = value.match(/^(\d{1,2})-(\d{1,2})$/);
  const match = full ?? short;
  if (!match) return null;
  const month = Number(match[1]);
  const day = Number(match[2]);
  if (!Number.isInteger(month) || month < 1 || month > 12) return null;
  if (!Number.isInteger(day) || day < 1) return null;
  if (day > DAYS_IN_MONTH[month - 1]) return null;
  return { month, day };
}

export function normalizeBirthdayRow(row: BirthdayRow | null | undefined): Birthday | null {
  if (!row) return null;
  const login = String(row.login ?? "").trim().toLowerCase();
  const name = normalizeBirthdayName(row.name);
  const month = Number(row.month);
  const day = Number(row.day);
  if (
    !login ||
    !name ||
    !Number.isInteger(month) ||
    month < 1 ||
    month > 12 ||
    !Number.isInteger(day) ||
    day < 1 ||
    day > DAYS_IN_MONTH[month - 1]
  ) {
    return null;
  }
  return { login, name, month, day };
}

/**
 * Creates the birthdays table on first use so a freshly deployed worker works
 * even before `schema.sql` has been applied to the remote database.
 */
export async function ensureBirthdaysTable(env: Env): Promise<void> {
  try {
    await env.better_intra_d1
      .prepare(
        `CREATE TABLE IF NOT EXISTS birthdays (
          login TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          month INTEGER NOT NULL,
          day INTEGER NOT NULL,
          updated_at INTEGER NOT NULL DEFAULT (unixepoch())
        )`,
      )
      .run();
  } catch {
    /* D1 unavailable; callers handle missing data gracefully */
  }
}

export async function readBirthday(
  env: Env,
  login: string,
): Promise<Birthday | null> {
  const target = login.trim().toLowerCase();
  if (!target) return null;
  try {
    const row = await env.better_intra_d1
      .prepare(
        "SELECT login, name, month, day FROM birthdays WHERE login = ? LIMIT 1",
      )
      .bind(target)
      .first<BirthdayRow>();
    return normalizeBirthdayRow(row);
  } catch {
    // Table missing (schema not applied yet) or D1 hiccup: birthdays are optional.
    return null;
  }
}

export async function handleBirthdays(
  request: Request,
  env: Env,
  existingData: UserData | null,
): Promise<Response> {
  if (request.method !== "GET") return textRes("Method not allowed", 405);

  const authHeader = getBearerToken(request);
  if (!authHeader) return textRes("Missing Authorization Token", 401);
  if (!existingData) return textRes("User not found", 404);
  if (!validateSession(existingData, authHeader)) {
    return textRes("Unauthorized: Invalid Session Token", 401);
  }

  const target = new URL(request.url).searchParams.get("target")?.trim();
  if (!target) return textRes("Missing target parameter", 400);

  return jsonRes({ birthday: await readBirthday(env, target) });
}
