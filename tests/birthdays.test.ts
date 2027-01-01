import { describe, expect, it } from "vitest";
import {
  handleBirthdays,
  normalizeBirthdayName,
  normalizeBirthdayRow,
  parseBirthdayDate,
} from "../src/handlers/birthdays";
import type { Env, UserData } from "../src/types";

function env(row: Record<string, unknown> | null): Env {
  return {
    BETTER_INTRA_KV: {} as unknown as KVNamespace,
    better_intra_d1: {
      prepare: () => ({
        bind: () => ({
          first: async () => row,
        }),
      }),
    } as unknown as D1Database,
    better_intra_images: {} as R2Bucket,
    CLIENT_ID: "id",
    CLIENT_SECRET: "secret",
  };
}

const data: UserData = {
  sessionTokens: ["session-token"],
  fortyTwoLogin: "JDoe",
};

function request(token?: string, target = "jdoe"): Request {
  return new Request(
    `https://api.betterintra.com/api/v1/private/birthdays?target=${target}`,
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  );
}

describe("parseBirthdayDate", () => {
  it("accepts a full date and keeps only month/day", () => {
    expect(parseBirthdayDate("2001-04-09")).toEqual({ month: 4, day: 9 });
    expect(parseBirthdayDate("04-09")).toEqual({ month: 4, day: 9 });
  });

  it("allows leap day", () => {
    expect(parseBirthdayDate("2024-02-29")).toEqual({ month: 2, day: 29 });
  });

  it("rejects invalid dates", () => {
    expect(parseBirthdayDate("2024-02-30")).toBeNull();
    expect(parseBirthdayDate("2024-04-31")).toBeNull();
    expect(parseBirthdayDate("2024-13-01")).toBeNull();
    expect(parseBirthdayDate("")).toBeNull();
    expect(parseBirthdayDate("nope")).toBeNull();
  });
});

describe("normalizeBirthdayName", () => {
  it("trims, caps length and rejects empty names", () => {
    expect(normalizeBirthdayName("  Ada  ")).toBe("Ada");
    expect(normalizeBirthdayName("x".repeat(100))?.length).toBe(64);
    expect(normalizeBirthdayName("   ")).toBeNull();
  });
});

describe("normalizeBirthdayRow", () => {
  it("keeps valid rows", () => {
    expect(
      normalizeBirthdayRow({
        login: "JDoe",
        name: "Ada",
        month: 4,
        day: 9,
      }),
    ).toEqual({ login: "jdoe", name: "Ada", month: 4, day: 9 });
  });

  it("drops invalid rows", () => {
    expect(
      normalizeBirthdayRow({ login: "", name: "Ada", month: 4, day: 9 }),
    ).toBeNull();
    expect(
      normalizeBirthdayRow({ login: "jdoe", name: "", month: 4, day: 9 }),
    ).toBeNull();
    expect(
      normalizeBirthdayRow({ login: "jdoe", name: "Ada", month: 2, day: 31 }),
    ).toBeNull();
  });
});

describe("handleBirthdays", () => {
  it("requires a valid session", async () => {
    expect((await handleBirthdays(request(), env(null), null)).status).toBe(401);
    expect(
      (await handleBirthdays(request("nope"), env(null), data)).status,
    ).toBe(401);
  });

  it("returns the target's birthday", async () => {
    const response = await handleBirthdays(
      request("session-token"),
      env({ login: "jdoe", name: "Ada", month: 4, day: 9 }),
      data,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      birthday: { login: "jdoe", name: "Ada", month: 4, day: 9 },
    });
  });

  it("returns null when there is no birthday", async () => {
    const response = await handleBirthdays(
      request("session-token"),
      env(null),
      data,
    );
    expect(await response.json()).toEqual({ birthday: null });
  });
});
