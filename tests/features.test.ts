import { describe, expect, it } from "vitest";
import {
  handleFeatures,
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
