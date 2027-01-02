import { describe, expect, it } from "vitest";
import {
  handleFeatures,
  handleJoinFeature,
  isAdminEmail,
  isKnownFeature,
  normalizeLogin,
} from "../src/handlers/features";
import type { Env, UserData } from "../src/types";

function env(features: string[]): Env {
  return {
    BETTER_INTRA_KV: {} as unknown as KVNamespace,
    better_intra_d1: {
      prepare: () => ({
        bind: () => ({
          all: async () => ({
            results: features.map((feature) => ({ feature })),
          }),
        }),
      }),
    } as unknown as D1Database,
    better_intra_images: {} as R2Bucket,
    CLIENT_ID: "id",
    CLIENT_SECRET: "secret",
  };
}

function request(token?: string): Request {
  return new Request(
    "https://api.betterintra.com/api/v1/private/features",
    { headers: token ? { Authorization: `Bearer ${token}` } : {} },
  );
}

const data: UserData = {
  sessionTokens: ["session-token"],
  fortyTwoLogin: "JDoe",
};

describe("normalizeLogin", () => {
  it("lowercases and keeps valid logins", () => {
    expect(normalizeLogin(" JDoe ")).toBe("jdoe");
    expect(normalizeLogin("jean-dupont")).toBe("jean-dupont");
  });

  it("rejects empty, long or malformed values", () => {
    expect(normalizeLogin("")).toBeNull();
    expect(normalizeLogin("has space")).toBeNull();
    expect(normalizeLogin("a".repeat(40))).toBeNull();
  });
});

describe("isKnownFeature", () => {
  it("only accepts registry ids", () => {
    expect(isKnownFeature("v2")).toBe(true);
    expect(isKnownFeature("projects_restyle")).toBe(false);
    expect(isKnownFeature("v3_sidebar")).toBe(false);
    expect(isKnownFeature("nope")).toBe(false);
  });
});

describe("isAdminEmail", () => {
  const withEmail = (email: string) =>
    new Request("https://admin.betterintra.com/admin", {
      headers: { "Cf-Access-Authenticated-User-Email": email },
    });

  it("requires the Access header", () => {
    expect(isAdminEmail(request(), env([]))).toBeNull();
  });

  it("accepts any email when no allowlist is configured", () => {
    expect(isAdminEmail(withEmail("Admin@Example.com"), env([]))).toBe(
      "admin@example.com",
    );
  });

  it("enforces the allowlist when configured", () => {
    const withAllow = { ...env([]), ADMIN_EMAILS: "a@example.com, b@example.com" };
    expect(isAdminEmail(withEmail("a@example.com"), withAllow)).toBe(
      "a@example.com",
    );
    expect(isAdminEmail(withEmail("c@example.com"), withAllow)).toBeNull();
  });
});

describe("handleFeatures", () => {
  it("rejects a missing or invalid session", async () => {
    expect((await handleFeatures(request(), env([]), null)).status).toBe(401);
    expect((await handleFeatures(request("nope"), env([]), data)).status).toBe(
      401,
    );
  });

  it("returns the allowlisted known features", async () => {
    const response = await handleFeatures(
      request("session-token"),
      env(["v2", "unknown_feature"]),
      data,
    );
    expect(await response.json()).toEqual({
      features: ["v2"],
    });
  });

  it("returns nothing when the login is missing", async () => {
    const response = await handleFeatures(
      request("session-token"),
      env(["v2"]),
      { sessionTokens: ["session-token"] },
    );
    expect(await response.json()).toEqual({ features: [] });
  });
});

describe("handleJoinFeature", () => {
  function joinRequest(token?: string, body?: unknown): Request {
    return new Request(
      "https://api.betterintra.com/api/v1/private/features/join",
      {
        method: "POST",
        headers: {
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          "Content-Type": "application/json",
        },
        body: body !== undefined ? JSON.stringify(body) : "{}",
      },
    );
  }

  function joinEnv(state: { enabled: number } | null) {
    const inserts: { sql: string; args: unknown[] }[] = [];
    const d1 = {
      prepare(sql: string) {
        return {
          bind(...args: unknown[]) {
            return {
              first: async () =>
                sql.includes("FROM feature_state") ? state : null,
              run: async () => {
                if (sql.includes("INSERT INTO user_features")) {
                  inserts.push({ sql, args });
                }
                return { success: true };
              },
            };
          },
        };
      },
    };
    return {
      env: {
        BETTER_INTRA_KV: {} as unknown as KVNamespace,
        better_intra_d1: d1 as unknown as D1Database,
        better_intra_images: {} as R2Bucket,
        CLIENT_ID: "id",
        CLIENT_SECRET: "secret",
      } as Env,
      inserts,
    };
  }

  it("rejects missing/invalid sessions and wrong methods", async () => {
    const { env: e } = joinEnv(null);
    expect((await handleJoinFeature(joinRequest(), e, null)).status).toBe(401);
    expect(
      (await handleJoinFeature(joinRequest("nope"), e, data)).status,
    ).toBe(401);
    expect(
      (
        await handleJoinFeature(
          new Request("https://x/api/v1/private/features/join", {
            method: "GET",
          }),
          e,
          data,
        )
      ).status,
    ).toBe(405);
  });

  it("rejects unknown features", async () => {
    const { env: e } = joinEnv(null);
    const response = await handleJoinFeature(
      joinRequest("session-token", { feature: "nope" }),
      e,
      data,
    );
    expect(response.status).toBe(400);
  });

  it("rejects a globally disabled feature", async () => {
    const { env: e, inserts } = joinEnv({ enabled: 0 });
    const response = await handleJoinFeature(
      joinRequest("session-token", { feature: "v2" }),
      e,
      data,
    );
    expect(response.status).toBe(403);
    expect(inserts).toHaveLength(0);
  });

  it("adds the login to the allowlist", async () => {
    const { env: e, inserts } = joinEnv(null);
    const response = await handleJoinFeature(
      joinRequest("session-token", { feature: "v2" }),
      e,
      data,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, features: ["v2"] });
    expect(inserts).toHaveLength(1);
    expect(inserts[0].args).toEqual(["jdoe", "v2"]);
  });
});
