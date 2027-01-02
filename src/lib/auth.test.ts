import { Types } from "mongoose";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const userFindById = vi.fn();
const apiTokenFind = vi.fn();
const apiTokenUpdateOne = vi.fn();
const oauthTokenFindOne = vi.fn();
const oauthClientExists = vi.fn();
const sessionFindOne = vi.fn();
const sessionUpdateOne = vi.fn();
const bcryptCompare = vi.fn();

vi.mock("./db", () => ({ connectDB: vi.fn() }));
// A plain array, not a spy: beforeEach clears mocks, and this call happens once at module load
const hashSyncCalls: unknown[][] = [];
const bcryptHashSync = (...args: unknown[]) => {
  hashSyncCalls.push(args);
  return "$2a$10$absent";
};
vi.mock("bcryptjs", () => ({
  default: { compare: bcryptCompare, hashSync: bcryptHashSync },
}));
const userFindOne = vi.fn();
// A lookup by id now names the credential's organisation; the fake honours that, so a person in
// another organisation is not found, as in the database
const userInOrganisation = (filter: { _id: unknown; organisation?: unknown }) =>
  Promise.resolve(userFindById(filter._id)).then((found: { organisation?: unknown } | null) =>
    found && filter.organisation && String(found.organisation) === String(filter.organisation) ? found : null
  );
vi.mock("@/models/user", () => ({
  User: {
    findById: userFindById,
    findOne: (filter: { _id?: unknown; organisation?: unknown }, ...rest: unknown[]) =>
      filter && "_id" in filter ? userInOrganisation(filter as { _id: unknown }) : userFindOne(filter, ...rest),
  },
}));
vi.mock("@/models/apiToken", () => ({
  ApiToken: { find: apiTokenFind, updateOne: apiTokenUpdateOne },
}));
vi.mock("@/models/oauthToken", () => ({ OAuthToken: { findOne: oauthTokenFindOne } }));
vi.mock("@/models/oauthClient", () => ({
  OAuthClient: {
    findOne: (filter: unknown) => ({ select: () => ({ lean: () => Promise.resolve(oauthClientExists(filter)) }) }),
  },
}));
vi.mock("@/models/session", () => ({
  Session: { findOne: sessionFindOne, updateOne: sessionUpdateOne },
}));

const { getAuthUser, verifyCredentials, PASSWORD_COST_FACTOR } = await import("./auth");
const { scopedToDefaultOrganisation } = await import("./db-scope");
const { ProvenanceError, SESSION_IDLE_TTL_MS } = await import("./session");
const { sha256 } = await import("./oauth");
const { DEFAULT_ORGANISATION_ID: ORGANISATION } = await import("./organisation-field");

const DAY_MS = 24 * 60 * 60 * 1000;
const SESSION_TOKEN = "cps_" + "a".repeat(64);
const MACHINE_TOKEN = "cpat_" + "b".repeat(64);

function user(overrides: Record<string, unknown> = {}) {
  return { _id: "u1", username: "owner", role: "admin", organisation: ORGANISATION, ...overrides };
}

function sessionRow(overrides: Record<string, unknown> = {}) {
  const now = Date.now();
  return {
    _id: "s1",
    user: "u1",
    organisation: ORGANISATION,
    expiresAt: new Date(now + SESSION_IDLE_TTL_MS),
    absoluteExpiresAt: new Date(now + 90 * DAY_MS),
    ...overrides,
  };
}

function sessionFound(value: unknown) {
  sessionFindOne.mockReturnValue({ lean: () => Promise.resolve(value) });
}

function request(headers: Record<string, string>, method = "GET"): Request {
  return new Request("https://app.example.com/api/tasks", { method, headers });
}

function withCookie(value: string, extra: Record<string, string> = {}, method = "GET") {
  return request({ cookie: `__Host-bp_session=${value}`, ...extra }, method);
}

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.COOKIE_ALLOW_INSECURE;
  delete process.env.APP_ORIGIN;
  sessionFound(null);
  sessionUpdateOne.mockResolvedValue({});
  apiTokenFind.mockReturnValue({ lean: () => Promise.resolve([]) });
  apiTokenUpdateOne.mockReturnValue(Promise.resolve(null));
  oauthTokenFindOne.mockResolvedValue(null);
  oauthClientExists.mockResolvedValue({ _id: "c1" });
  userFindById.mockResolvedValue(user());
  bcryptCompare.mockResolvedValue(false);
});

afterEach(() => {
  delete process.env.COOKIE_ALLOW_INSECURE;
  delete process.env.APP_ORIGIN;
  delete process.env.PUBLIC_ORIGIN;
});

describe("getAuthUser — session cookie", () => {
  it("resolves a live session as a human credential and attaches the row id", async () => {
    sessionFound(sessionRow());

    const result = await getAuthUser(withCookie(SESSION_TOKEN));

    expect(result).toMatchObject({ username: "owner" });
    expect(result?.viaMachineCredential).toBe(false);
    expect(result?.sessionId).toBe("s1");
  });

  it("looks the cookie up by sha256 and never stores or queries the raw value", async () => {
    sessionFound(sessionRow());

    await getAuthUser(withCookie(SESSION_TOKEN));

    expect(sessionFindOne).toHaveBeenCalledWith({ tokenHash: sha256(SESSION_TOKEN) });
  });

  it("is null when the cookie matches no row", async () => {
    expect(await getAuthUser(withCookie(SESSION_TOKEN))).toBeNull();
  });

  it("is null when the session's user no longer exists", async () => {
    sessionFound(sessionRow());
    userFindById.mockResolvedValue(null);

    expect(await getAuthUser(withCookie(SESSION_TOKEN))).toBeNull();
  });
});

describe("getAuthUser — machine credentials", () => {
  it("marks an OAuth access token as a machine credential", async () => {
    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      user: "u1",
      accessExpiresAt: new Date(Date.now() + DAY_MS),
      allowedProjects: [],
    });
    oauthClientExists.mockResolvedValue({ _id: "c1", clientName: "Notion" });

    const result = await getAuthUser(
      request({ authorization: `Bearer ${MACHINE_TOKEN}` })
    );

    expect(result?.viaMachineCredential).toBe(true);
    expect(result?.oauthClientName).toBe("Notion");
    expect(result?.sessionId).toBeUndefined();
  });

  it("marks an API token as a machine credential", async () => {
    const token = "cp_" + "c".repeat(64);
    apiTokenFind.mockReturnValue({
      lean: () => Promise.resolve([{ _id: "t1", user: "u1", organisation: ORGANISATION, tokenHash: "hashed", allowedProjects: [] }]),
    });
    bcryptCompare.mockResolvedValue(true);

    const result = await getAuthUser(request({ authorization: `Bearer ${token}` }));

    expect(result?.viaMachineCredential).toBe(true);
  });
});

describe("getAuthUser — the agent session of a machine credential (BP-1280)", () => {
  const CLAIM = { "x-bp-agent-session": "a".repeat(64) };
  const API_TOKEN = "cp_" + "c".repeat(64);

  function oauthRow(over: Record<string, unknown> = {}) {
    oauthTokenFindOne.mockResolvedValue({ _id: "row-1", clientId: "client-1", organisation: ORGANISATION, user: "u1", accessExpiresAt: new Date(Date.now() + DAY_MS), ...over });
  }
  function apiTokenRow(id: string) {
    apiTokenFind.mockReturnValue({ lean: () => Promise.resolve([{ _id: id, user: "u1", organisation: ORGANISATION, tokenHash: "hashed" }]) });
    bcryptCompare.mockResolvedValue(true);
  }
  const sessionOf = async (token: string, headers: Record<string, string> = CLAIM) => {
    const found = await getAuthUser(request({ authorization: `Bearer ${token}`, ...headers }));
    expect(found).not.toBeNull();
    return found!.agentSession;
  };

  it("survives the refresh that replaces the OAuth token's row, and differs for another client or person", async () => {
    oauthRow();
    const before = await sessionOf(MACHINE_TOKEN);
    expect(before).toMatch(/^[0-9a-f]{64}$/);

    oauthRow({ _id: "row-2" });
    expect(await sessionOf("cpat_" + "d".repeat(64))).toBe(before);

    oauthRow({ clientId: "client-2" });
    expect(await sessionOf(MACHINE_TOKEN)).not.toBe(before);

    oauthRow({ user: "u2" });
    userFindById.mockResolvedValue(user({ _id: "u2" }));
    expect(await sessionOf(MACHINE_TOKEN)).not.toBe(before);
  });

  it("keeps one API token's claim from naming another token's session, or an OAuth client's", async () => {
    oauthRow();
    const oauth = await sessionOf(MACHINE_TOKEN);
    apiTokenRow("t1");
    const first = await sessionOf(API_TOKEN);
    apiTokenRow("t2");
    const second = await sessionOf(API_TOKEN);

    expect(new Set([oauth, first, second]).size).toBe(3);
  });

  it("is nothing for a token that claims none", async () => {
    apiTokenRow("t1");
    expect(await sessionOf(API_TOKEN, {})).toBeUndefined();
  });

  it("leaves the credential recognisable without a session, and apart from any other credential (BP-1246)", async () => {
    const credentialOf = async (headers: Record<string, string>) =>
      (await getAuthUser(request({ authorization: `Bearer ${API_TOKEN}`, ...headers })))!.agentCredential;
    apiTokenRow("t1");
    const own = await credentialOf(CLAIM);
    expect(own).toMatch(/^[0-9a-f]{64}$/);
    expect(await credentialOf({ "x-bp-agent-session": "b".repeat(64) })).toBe(own);
    expect(await credentialOf({})).toBe(own);
    apiTokenRow("t2");
    expect(await credentialOf(CLAIM)).not.toBe(own);
  });

  it("is nothing for a browser session, whatever header it sends", async () => {
    sessionFound(sessionRow());
    const found = await getAuthUser(withCookie(SESSION_TOKEN, CLAIM));

    expect(found?.sessionId).toBe("s1");
    expect(found?.agentSession).toBeUndefined();
  });
});

describe("getAuthUser — an OAuth row that cannot be shown to be live", () => {
  // BP-444: every stale shape here answers 401, and one of them arrived there by throwing. A row
  // whose expiry is missing read `.getTime()` off undefined, so an ordinary refusal left the
  // module as a TypeError — 401 downstream only because mcp-handler catches everything.
  it.each([
    ["missing", undefined],
    ["null", null],
    // NaN is not less than Date.now(), so this row was read as a LIVE credential
    ["an unparseable date", new Date("not a date")],
  ])("refuses a row whose accessExpiresAt is %s without throwing", async (_label, value) => {
    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      user: "u1",
      accessExpiresAt: value,
      allowedProjects: [],
    });

    await expect(
      getAuthUser(request({ authorization: `Bearer ${MACHINE_TOKEN}` }))
    ).resolves.toBeNull();
    // The refusal is the token's, not the user's: reaching the user lookup would mean the row was
    // read as live
    expect(userFindById).not.toHaveBeenCalled();
  });

  it("still refuses a plainly expired row, and still admits a live one", async () => {
    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      user: "u1",
      accessExpiresAt: new Date(Date.now() - 1000),
      allowedProjects: [],
    });
    await expect(
      getAuthUser(request({ authorization: `Bearer ${MACHINE_TOKEN}` }))
    ).resolves.toBeNull();

    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      user: "u1",
      accessExpiresAt: new Date(Date.now() + DAY_MS),
      allowedProjects: [],
    });
    userFindById.mockResolvedValue(user());
    await expect(
      getAuthUser(request({ authorization: `Bearer ${MACHINE_TOKEN}` }))
    ).resolves.toMatchObject({ username: "owner" });
  });

  // BP-747 review: the client's own deletion cascade (clients/route.ts) is four separate,
  // non-transactional writes. Ordering the client row first closes the race with a concurrent
  // grant, but a token already sitting in this collection stays readable here regardless of
  // ordering if any later step of that cascade never runs — this is the check that does not
  // depend on the cascade completing at all.
  it("refuses a token whose client no longer exists, live row or not", async () => {
    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      clientId: "deleted-client",
      user: "u1",
      accessExpiresAt: new Date(Date.now() + DAY_MS),
      allowedProjects: [],
    });
    oauthClientExists.mockResolvedValue(null);

    await expect(
      getAuthUser(request({ authorization: `Bearer ${MACHINE_TOKEN}` }))
    ).resolves.toBeNull();
    expect(oauthClientExists).toHaveBeenCalledWith({ clientId: "deleted-client" });
    // Refused before the user lookup — the same "the token's refusal, not the user's" shape as
    // the expiry checks above
    expect(userFindById).not.toHaveBeenCalled();
  });
});

describe("getAuthUser — Basic auth is gone", () => {
  it("rejects a Basic header instead of verifying the password it carries", async () => {
    const basic = Buffer.from("owner:correct-horse").toString("base64");

    expect(await getAuthUser(request({ authorization: `Basic ${basic}` }))).toBeNull();
    expect(bcryptCompare).not.toHaveBeenCalled();
  });

  it("does not fall back to a password check when a Basic header accompanies a dead cookie", async () => {
    const basic = Buffer.from("owner:correct-horse").toString("base64");

    const result = await getAuthUser(
      withCookie(SESSION_TOKEN, { authorization: `Basic ${basic}` })
    );

    expect(result).toBeNull();
    expect(bcryptCompare).not.toHaveBeenCalled();
  });
});

describe("getAuthUser — machine token planted in the session cookie", () => {
  it("refuses a cpat_ carried in the cookie: it is not in the Session collection", async () => {
    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      user: "u1",
      accessExpiresAt: new Date(Date.now() + DAY_MS),
      allowedProjects: [],
    });

    const result = await getAuthUser(withCookie(MACHINE_TOKEN));

    expect(result).toBeNull();
    expect(oauthTokenFindOne).not.toHaveBeenCalled();
    // Without this the assertion above is satisfied by the default empty Session collection and
    // would pass against code that has no cookie support at all
    expect(sessionFindOne).toHaveBeenCalledWith({ tokenHash: sha256(MACHINE_TOKEN) });
  });

  it("refuses a cpat_ in the cookie even when a session row happens to carry that hash", async () => {
    sessionFound(sessionRow());
    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      user: "u1",
      accessExpiresAt: new Date(Date.now() + DAY_MS),
      allowedProjects: [],
    });

    const result = await getAuthUser(withCookie(MACHINE_TOKEN));

    // A row keyed on sha256(cpat_) can only exist if someone put it there; it is still a session,
    // so it must not carry machine authority
    expect(result?.viaMachineCredential).toBe(false);
    expect(oauthTokenFindOne).not.toHaveBeenCalled();
  });

  it("refuses a cp_ carried in the cookie without consulting the API tokens", async () => {
    bcryptCompare.mockResolvedValue(true);
    apiTokenFind.mockReturnValue({
      lean: () => Promise.resolve([{ _id: "t1", user: "u1", organisation: ORGANISATION, tokenHash: "hashed", allowedProjects: [] }]),
    });

    const result = await getAuthUser(withCookie("cp_" + "c".repeat(64)));

    expect(result).toBeNull();
    expect(apiTokenFind).not.toHaveBeenCalled();
  });
});

describe("getAuthUser — provenance on the cookie branch", () => {
  it("passes a mutating same-origin request", async () => {
    sessionFound(sessionRow());

    const result = await getAuthUser(
      withCookie(SESSION_TOKEN, { "sec-fetch-site": "same-origin" }, "POST")
    );

    expect(result?.viaMachineCredential).toBe(false);
  });

  it("throws on a cross-site mutating request before the session is looked up", async () => {
    sessionFound(sessionRow());

    await expect(
      getAuthUser(withCookie(SESSION_TOKEN, { "sec-fetch-site": "cross-site" }, "POST"))
    ).rejects.toBeInstanceOf(ProvenanceError);
    expect(sessionFindOne).not.toHaveBeenCalled();
  });

  it("throws on a mutating request carrying neither Sec-Fetch-Site nor Origin", async () => {
    sessionFound(sessionRow());

    await expect(
      getAuthUser(withCookie(SESSION_TOKEN, {}, "POST"))
    ).rejects.toBeInstanceOf(ProvenanceError);
  });

  it("leaves a safe method alone even with no provenance headers", async () => {
    sessionFound(sessionRow());

    expect(await getAuthUser(withCookie(SESSION_TOKEN))).not.toBeNull();
  });

  it("does not apply the check to the Bearer path, which machines cannot satisfy", async () => {
    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      user: "u1",
      accessExpiresAt: new Date(Date.now() + DAY_MS),
      allowedProjects: [],
    });

    const result = await getAuthUser(
      request({ authorization: `Bearer ${MACHINE_TOKEN}` }, "POST")
    );

    expect(result?.viaMachineCredential).toBe(true);
  });
});

describe("getAuthUser — forwarded headers do not decide anything", () => {
  it("still refuses an unprefixed cookie when x-forwarded-proto claims http", async () => {
    sessionFound(sessionRow());

    const result = await getAuthUser(
      request({
        cookie: `bp_session=${SESSION_TOKEN}`,
        "x-forwarded-proto": "http",
        "x-forwarded-host": "localhost",
      })
    );

    expect(result).toBeNull();
    expect(sessionFindOne).not.toHaveBeenCalled();
  });

  it("does not let x-forwarded-host stand in for a missing Origin on a mutating request", async () => {
    sessionFound(sessionRow());
    process.env.APP_ORIGIN = "https://app.example.com";

    await expect(
      getAuthUser(
        withCookie(SESSION_TOKEN, { "x-forwarded-host": "app.example.com" }, "POST")
      )
    ).rejects.toBeInstanceOf(ProvenanceError);
  });
});

// BP-773 review: under auto both names can be in the jar, and the prefixed one is read first —
// but a revoked row under that name must not log a reader out while their other session is live.
describe("getAuthUser — two cookie names under auto", () => {
  beforeEach(() => {
    process.env.COOKIE_ALLOW_INSECURE = "auto";
    process.env.APP_ORIGIN = "http://localhost:3000";
    process.env.PUBLIC_ORIGIN = "http://localhost:3000";
  });

  const both = (headers: Record<string, string> = {}) =>
    request({ cookie: `__Host-bp_session=${SESSION_TOKEN}; bp_session=cps_plain`, ...headers });

  // Session fixation: only a secure context can set the prefixed name, so a request that carries
  // one is judged on it alone — a plain cookie a sibling subdomain planted must not take over once
  // the real session is revoked or expired (BP-773 review)
  it("does not read a planted plain cookie once the prefixed session is dead", async () => {
    sessionFindOne.mockImplementation((query: { tokenHash?: unknown }) => ({
      lean: async () => (JSON.stringify(query).includes(sha256("cps_plain")) ? sessionRow() : null),
    }));
    userFindById.mockResolvedValue({ _id: "u1", username: "ada", organisation: ORGANISATION });

    expect(await getAuthUser(both())).toBeNull();
  });

  it("still resolves a plain session when there is no prefixed cookie at all", async () => {
    sessionFindOne.mockImplementation((query: { tokenHash?: unknown }) => ({
      lean: async () => (JSON.stringify(query).includes(sha256("cps_plain")) ? sessionRow() : null),
    }));
    userFindById.mockResolvedValue({ _id: "u1", username: "ada", organisation: ORGANISATION });

    const result = await getAuthUser(request({ cookie: "bp_session=cps_plain" }));

    expect(result).toMatchObject({ username: "ada" });
  });

  it("reads the prefixed name first when both are live", async () => {
    sessionFound(sessionRow());
    userFindById.mockResolvedValue({ _id: "u1", username: "ada", organisation: ORGANISATION });

    await getAuthUser(both());

    expect(JSON.stringify(sessionFindOne.mock.calls[0])).toContain(sha256(SESSION_TOKEN));
  });
});

describe("getAuthUser — a presented Bearer never falls back to the cookie", () => {
  it("returns null for an unrecognised Bearer prefix even with a live session cookie", async () => {
    sessionFound(sessionRow());

    const result = await getAuthUser(
      request({
        authorization: "Bearer not-a-recognised-prefix",
        cookie: `__Host-bp_session=${SESSION_TOKEN}`,
      })
    );

    // /api/mcp gates on the header merely being present, so falling through here would hand it an
    // AuthInfo for a token nothing validated, authenticated by a cookie that rode along
    expect(result).toBeNull();
    expect(sessionFindOne).not.toHaveBeenCalled();
  });

  it("still resolves the cookie when no Authorization header is sent", async () => {
    sessionFound(sessionRow());

    const result = await getAuthUser(withCookie(SESSION_TOKEN));

    expect(result?.viaMachineCredential).toBe(false);
  });
});

describe("getAuthUser — the five machine-gated endpoints", () => {
  // Each gate is `if (user.viaMachineCredential) return 403`, so a cookie principal must carry a
  // strict false rather than an absent property
  it("gives a cookie session a strict false, which is what the gates test", async () => {
    sessionFound(sessionRow());

    const result = await getAuthUser(withCookie(SESSION_TOKEN));

    expect(result).not.toBeNull();
    expect(result!.viaMachineCredential).toBe(false);
    expect(Object.is(result!.viaMachineCredential, undefined)).toBe(false);
  });

  it("keeps a strict true on both machine paths", async () => {
    oauthTokenFindOne.mockResolvedValue({
      organisation: ORGANISATION,
      user: "u1",
      accessExpiresAt: new Date(Date.now() + DAY_MS),
      allowedProjects: [],
    });
    const viaOauth = await getAuthUser(request({ authorization: `Bearer ${MACHINE_TOKEN}` }));
    expect(viaOauth?.viaMachineCredential).toBe(true);

    bcryptCompare.mockResolvedValue(true);
    apiTokenFind.mockReturnValue({
      lean: () =>
        Promise.resolve([{ _id: "t1", user: "u1", organisation: ORGANISATION, tokenHash: "hashed", allowedProjects: [] }]),
    });
    const viaToken = await getAuthUser(request({ authorization: `Bearer cp_${"c".repeat(64)}` }));
    expect(viaToken?.viaMachineCredential).toBe(true);
  });
});

// BP-318: the miss path returned before bcrypt, so an unknown username answered in single-digit
// milliseconds against ~100 ms for a real one — a username oracle on /api/auth/login and
// /oauth/authorize that needs no statistics to read.
describe("verifyCredentials and the username oracle", () => {
  function lookupReturns(user: unknown) {
    userFindOne.mockReturnValue({ select: () => Promise.resolve(user) });
  }

  // BP-348: a machine account is refused even with the right password
  it("refuses a machine account even when the password matches", async () => {
    lookupReturns({ username: "pm", kind: "machine", password: "$2a$10$stored" });
    bcryptCompare.mockResolvedValue(true);

    expect(await verifyCredentials(scopedToDefaultOrganisation(), "pm", "the-password-it-was-given")).toBeNull();
  });

  it("still signs in a person whose password matches", async () => {
    lookupReturns({ username: "owner", kind: "human", password: "$2a$10$stored" });
    bcryptCompare.mockResolvedValue(true);

    expect(await verifyCredentials(scopedToDefaultOrganisation(), "owner", "hunter2")).toMatchObject({ username: "owner" });
  });

  // BP-828: an account made through an identity provider has no password at all; it must refuse,
  // and take as long as a miss, so timing does not say which accounts sign in that way
  it("refuses an account with no password, comparing against the stand-in hash", async () => {
    lookupReturns({ username: "sso-only", kind: "human" });
    bcryptCompare.mockResolvedValue(true);

    expect(await verifyCredentials(scopedToDefaultOrganisation(), "sso-only", "anything")).toBeNull();
    expect(bcryptCompare).toHaveBeenCalledTimes(1);
    expect(bcryptCompare.mock.calls[0][1]).toBe("$2a$10$absent");
  });

  it("compares against a hash even when no such user exists", async () => {
    lookupReturns(null);

    const result = await verifyCredentials(scopedToDefaultOrganisation(), "nobody", "hunter2");

    expect(result).toBeNull();
    expect(bcryptCompare).toHaveBeenCalledTimes(1);
    expect(bcryptCompare.mock.calls[0][0]).toBe("hunter2");
  });

  it("does the same amount of comparing for a hit and a miss", async () => {
    lookupReturns(null);
    await verifyCredentials(scopedToDefaultOrganisation(), "nobody", "hunter2");
    const onMiss = bcryptCompare.mock.calls.length;

    bcryptCompare.mockClear();
    lookupReturns({ username: "owner", password: "$2a$10$stored" });
    bcryptCompare.mockResolvedValue(true);
    await verifyCredentials(scopedToDefaultOrganisation(), "owner", "hunter2");

    expect(bcryptCompare.mock.calls.length).toBe(onMiss);
  });

  // The stand-in must be a real hash comparison, not a cheap string compare that returns at once
  // Counting calls is not enough: comparing against a string that is not a hash returns in
  // microseconds and restores the oracle with the suite green. Pin what it compares against.
  it("compares against the module's own hash, not against something cheap", async () => {
    lookupReturns(null);

    await verifyCredentials(scopedToDefaultOrganisation(), "nobody", "hunter2");

    // The mocked hashSync returns this; the assertion is that the compare uses what the module
    // hashed at load, not a literal that bcrypt would reject in microseconds
    expect(bcryptCompare.mock.calls[0][1]).toBe("$2a$10$absent");
  });

  it("generates that hash once, at the factor stored passwords use", () => {
    expect(hashSyncCalls.length).toBe(1);
    expect(hashSyncCalls[0][1]).toBe(PASSWORD_COST_FACTOR);
  });

  it("still refuses a wrong password for a user that does exist", async () => {
    lookupReturns({ username: "owner", password: "$2a$10$stored" });
    bcryptCompare.mockResolvedValue(false);

    expect(await verifyCredentials(scopedToDefaultOrganisation(), "owner", "wrong")).toBeNull();
  });
});

// BP-832. Every credential is revoked when an account is deactivated; these are the second line,
// for one minted or presented in between, and for the password that is never revoked
describe("a deactivated account", () => {
  const off = () => user({ deactivatedAt: new Date() });

  it("resolves from no session", async () => {
    sessionFound(sessionRow());
    userFindById.mockResolvedValue(off());

    expect(await getAuthUser(withCookie(SESSION_TOKEN))).toBeNull();
  });

  it("resolves from no OAuth access token", async () => {
    oauthTokenFindOne.mockResolvedValue({ user: "u1", accessExpiresAt: new Date(Date.now() + DAY_MS), allowedProjects: [] });
    userFindById.mockResolvedValue(off());

    expect(await getAuthUser(request({ authorization: `Bearer ${MACHINE_TOKEN}` }))).toBeNull();
  });

  it("resolves from no API token", async () => {
    apiTokenFind.mockReturnValue({
      lean: () => Promise.resolve([{ _id: "t1", user: "u1", organisation: ORGANISATION, tokenHash: "hashed", allowedProjects: [] }]),
    });
    bcryptCompare.mockResolvedValue(true);
    userFindById.mockResolvedValue(off());

    expect(await getAuthUser(request({ authorization: `Bearer cp_${"c".repeat(64)}` }))).toBeNull();
  });

  it("signs in with no password, at the cost of an unknown account", async () => {
    userFindOne.mockReturnValue({
      select: () => Promise.resolve({ username: "owner", kind: "human", password: "$2a$10$stored", deactivatedAt: new Date() }),
    });
    bcryptCompare.mockResolvedValue(true);

    expect(await verifyCredentials(scopedToDefaultOrganisation(), "owner", "hunter2")).toBeNull();
    expect(bcryptCompare).toHaveBeenCalledTimes(1);
  });
});

describe("getAuthUser — a credential bound to its own organisation (BP-665)", () => {
  const ELSEWHERE = new Types.ObjectId("0000000000000000000000b2");
  const cookie = () => request({ cookie: `__Host-bp_session=${SESSION_TOKEN}`, "sec-fetch-site": "same-origin" });

  it("refuses a session row whose organisation is not its person's", async () => {
    sessionFound(sessionRow({ organisation: ELSEWHERE }));
    expect(await getAuthUser(cookie())).toBeNull();
    sessionFound(sessionRow());
    expect(await getAuthUser(cookie())).not.toBeNull();
  });

  it("refuses a session row that carries no organisation", async () => {
    sessionFound(sessionRow({ organisation: null }));
    expect(await getAuthUser(cookie())).toBeNull();
  });

  it("refuses a person with no organisation at all, rather than placing them in the default one", async () => {
    sessionFound(sessionRow());
    userFindById.mockResolvedValue(user({ organisation: undefined }));
    expect(await getAuthUser(cookie())).toBeNull();
  });

  it("refuses an API token minted in another organisation than its person's", async () => {
    apiTokenFind.mockReturnValue({
      lean: () => Promise.resolve([{ _id: "t1", user: "u1", organisation: ELSEWHERE, tokenHash: "hashed", allowedProjects: [] }]),
    });
    bcryptCompare.mockResolvedValue(true);
    expect(await getAuthUser(request({ authorization: `Bearer cp_${"c".repeat(64)}` }))).toBeNull();
  });

  it("refuses an OAuth token whose organisation is not its person's", async () => {
    oauthTokenFindOne.mockResolvedValue({
      organisation: ELSEWHERE,
      user: "u1",
      clientId: "c1",
      accessExpiresAt: new Date(Date.now() + 60_000),
      allowedProjects: [],
    });
    expect(await getAuthUser(request({ authorization: `Bearer ${MACHINE_TOKEN}` }))).toBeNull();
  });
});

