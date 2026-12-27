import { describe, it, expect } from "vitest";
import {
  groupScaleTeamsByAttempt,
  normalizeScaleTeam,
} from "../src/handlers/project-scale-teams";

const person = (login: string, extra: Record<string, unknown> = {}) => ({
  login,
  displayname: login.toUpperCase(),
  image: { link: `https://cdn/${login}.png` },
  ...extra,
});

const scaleTeam = (overrides: Record<string, unknown> = {}) => ({
  id: 501,
  begin_at: "2026-02-01T10:00:00.000Z",
  grade: "ok",
  comment: "Good work",
  feedback: "Clean code",
  flag: { id: 1, name: "Ok", positive: true },
  scale: { id: 2, name: "Standard", duration: 15 },
  corrector: person("evaluator"),
  correcteds: [person("alice")],
  team: {
    id: 9,
    name: "team-alice",
    project_id: 42,
    final_mark: 100,
    users: [person("alice", { projects_user_id: 101 })],
  },
  ...overrides,
});

describe("normalizeScaleTeam", () => {
  it("maps visible scale team fields and computes the end time", () => {
    const team = normalizeScaleTeam(scaleTeam());
    expect(team).toMatchObject({
      id: 501,
      beginAt: "2026-02-01T10:00:00.000Z",
      endAt: "2026-02-01T10:15:00.000Z",
      durationMinutes: 15,
      grade: "ok",
      flag: { id: 1, name: "Ok", positive: true },
      scale: { id: 2, name: "Standard", kind: null },
      comment: "Good work",
      feedback: "Clean code",
      corrector: {
        login: "evaluator",
        displayName: "EVALUATOR",
        avatar: "https://cdn/evaluator.png",
      },
      correcteds: [
        {
          login: "alice",
          displayName: "ALICE",
          avatar: "https://cdn/alice.png",
        },
      ],
      correctorHidden: false,
      correctedsHidden: false,
    });
    expect(team?.team).toMatchObject({
      id: 9,
      name: "team-alice",
      projectId: 42,
      finalMark: 100,
    });
  });

  it("marks hidden corrector/correcteds placeholders", () => {
    const team = normalizeScaleTeam(
      scaleTeam({ corrector: "hidden", correcteds: "hidden" }),
    );
    expect(team?.corrector).toBeNull();
    expect(team?.correcteds).toEqual([]);
    expect(team?.correctorHidden).toBe(true);
    expect(team?.correctedsHidden).toBe(true);
  });

  it("rejects rows without an id", () => {
    expect(normalizeScaleTeam({ begin_at: "2026-02-01T10:00:00.000Z" })).toBeNull();
  });
});

describe("groupScaleTeamsByAttempt", () => {
  it("keeps only the project and groups retries by the target user's projects_user_id", () => {
    const raw = [
      scaleTeam({
        id: 1,
        begin_at: "2026-01-01T10:00:00.000Z",
        team: {
          id: 1,
          name: "t1",
          project_id: 42,
          users: [
            person("alice", { projects_user_id: 101 }),
            person("bob", { projects_user_id: 202 }),
          ],
        },
      }),
      scaleTeam({
        id: 2,
        begin_at: "2026-02-01T10:00:00.000Z",
        team: {
          id: 2,
          name: "t2",
          project_id: 42,
          users: [
            person("alice", { projects_user_id: 303 }),
            person("bob", { projects_user_id: 404 }),
          ],
        },
      }),
      scaleTeam({
        id: 3,
        begin_at: "2026-03-01T10:00:00.000Z",
        team: {
          id: 3,
          name: "other-project",
          project_id: 99,
          users: [person("alice", { projects_user_id: 505 })],
        },
      }),
    ];

    const attempts = groupScaleTeamsByAttempt(raw, 42, "alice");
    expect(attempts).toHaveLength(2);
    expect(attempts.map((a) => a.attempt)).toEqual([2, 1]);
    expect(attempts.map((a) => a.projectsUserId)).toEqual([303, 101]);
    expect(attempts.map((a) => a.scaleTeams[0].id)).toEqual([2, 1]);
  });

  it("ignores evaluations where the user is the corrector on the same project", () => {
    const raw = [
      scaleTeam({
        id: 1,
        corrector: person("alice"),
        correcteds: [person("bob")],
        team: {
          id: 1,
          name: "bob-team",
          project_id: 42,
          users: [person("bob", { projects_user_id: 700 })],
        },
      }),
      scaleTeam({
        id: 2,
        corrector: person("evaluator"),
        correcteds: [person("alice")],
        team: {
          id: 2,
          name: "alice-team",
          project_id: 42,
          users: [person("alice", { projects_user_id: 101 })],
        },
      }),
    ];

    const attempts = groupScaleTeamsByAttempt(raw, 42, "alice");
    expect(attempts).toHaveLength(1);
    expect(attempts[0].projectsUserId).toBe(101);
    expect(attempts[0].scaleTeams.map((team) => team.id)).toEqual([2]);
  });

  it("keeps retries separate even when they share projects_user_id", () => {
    const raw = [
      scaleTeam({
        id: 1,
        begin_at: "2026-01-01T10:00:00.000Z",
        team: {
          id: 10,
          name: "t1",
          project_id: 42,
          users: [person("alice", { projects_user_id: 101 })],
        },
      }),
      scaleTeam({
        id: 2,
        begin_at: "2026-02-01T10:00:00.000Z",
        team: {
          id: 11,
          name: "t2",
          project_id: 42,
          users: [person("alice", { projects_user_id: 101 })],
        },
      }),
    ];

    const attempts = groupScaleTeamsByAttempt(raw, 42, "alice");
    expect(attempts).toHaveLength(2);
    expect(attempts.map((a) => a.attempt)).toEqual([2, 1]);
    expect(attempts.map((a) => a.scaleTeams[0].id)).toEqual([2, 1]);
  });

  it("groups multiple scale teams from the same retry", () => {
    const raw = [
      scaleTeam({
        id: 10,
        corrector: person("eval1"),
        begin_at: "2026-02-01T10:00:00.000Z",
      }),
      scaleTeam({
        id: 11,
        corrector: person("eval2"),
        begin_at: "2026-02-01T10:05:00.000Z",
      }),
    ];
    const attempts = groupScaleTeamsByAttempt(raw, 42, "alice");
    expect(attempts).toHaveLength(1);
    expect(attempts[0].attempt).toBe(1);
    expect(attempts[0].projectsUserId).toBe(101);
    expect(attempts[0].finalMark).toBe(100);
    expect(attempts[0].scaleTeams.map((t) => t.id)).toEqual([11, 10]);
  });

  it("uses the team total mark for the attempt grade instead of one evaluation mark", () => {
    const raw = [
      scaleTeam({
        final_mark: 42,
        team: {
          id: 12,
          name: "t",
          project_id: 42,
          final_mark: 100,
          users: [person("alice", { projects_user_id: 101 })],
        },
      }),
    ];
    const attempts = groupScaleTeamsByAttempt(raw, 42, "alice");
    expect(attempts[0].finalMark).toBe(100);
  });

  it("falls back to one attempt per scale team when projects_user_id is missing", () => {
    const raw = [
      scaleTeam({
        id: 20,
        team: {
          id: 1,
          name: "t",
          project_id: 42,
          users: [person("alice")],
        },
      }),
    ];
    const attempts = groupScaleTeamsByAttempt(raw, 42, "alice");
    expect(attempts).toHaveLength(1);
    expect(attempts[0].projectsUserId).toBeNull();
    expect(attempts[0].scaleTeams[0].id).toBe(20);
  });
});
