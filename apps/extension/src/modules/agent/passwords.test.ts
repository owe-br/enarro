import { beforeEach, describe, expect, it, vi } from "vitest";
import { MAX_SAVED_PASSWORDS } from "../../shared/agent.ts";
import {
  forgetPassword,
  savedLogins,
  savedPasswords,
  savedPasswordSecrets,
  savePassword,
} from "./passwords.ts";

/** chrome.storage with a session and a local area that keep what they are given. */
function fakeStorage() {
  const area = () => {
    const values = new Map<string, unknown>();
    return {
      get: vi.fn((key: string) =>
        Promise.resolve(values.has(key) ? { [key]: structuredClone(values.get(key)) } : {}),
      ),
      values,
      set: vi.fn((items: Record<string, unknown>) => {
        for (const [name, value] of Object.entries(items)) values.set(name, structuredClone(value));
        return Promise.resolve();
      }),
      remove: vi.fn((key: string) => {
        values.delete(key);
        return Promise.resolve();
      }),
      setAccessLevel: vi.fn(() => Promise.resolve()),
    };
  };
  const storage = { session: area(), local: area() };
  vi.stubGlobal("chrome", { storage });
  return storage;
}

const APP = "https://app.example.com";
const DOCS = "https://docs.example.com";
let storage: ReturnType<typeof fakeStorage>;
beforeEach(() => {
  storage = fakeStorage();
});

/** The id of the only login saved for a site. */
async function idOf(origin: string, username = ""): Promise<string> {
  const login = (await savedLogins()).find(
    (item) => item.origin === origin && item.username === username,
  );
  if (!login) throw new Error(`No login for ${origin}`);
  return login.id;
}

describe("saved logins", () => {
  it("stay for the session unless remembered, one area at a time, and pages see only site and account", async () => {
    await savePassword(APP, "ana@example.com", "session-secret", false);
    const id = await idOf(APP, "ana@example.com");
    expect(storage.session.values.get(`enarro-password:${id}`)).toBe("session-secret");
    expect(storage.local.values.has(`enarro-password:${id}`)).toBe(false);
    expect(await savedLogins()).toEqual([
      { id, origin: APP, username: "ana@example.com", remembered: false },
    ]);

    // The same site and account replace their login, in the area the new choice picks, spelled
    // as typed last.
    await savePassword(APP, " ANA@example.com ", "device-secret", true);
    expect(storage.local.values.get(`enarro-password:${id}`)).toBe("device-secret");
    expect(storage.session.values.has(`enarro-password:${id}`)).toBe(false);
    expect(await savedLogins()).toEqual([
      { id, origin: APP, username: "ANA@example.com", remembered: true },
    ]);
    // Only Enarro's own pages may read either area.
    expect(storage.local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
    expect(storage.session.setAccessLevel).toHaveBeenCalledWith({
      accessLevel: "TRUSTED_CONTEXTS",
    });
    expect(JSON.stringify(await savedLogins())).not.toContain("secret");
  });

  it("keeps several accounts on one site and picks the one the plan names, else the newest", async () => {
    await savePassword(APP, "ana.silva", "ana-secret", true);
    await savePassword(APP, "bia", "bia-secret", true);
    await savePassword(APP, "ana", "short-secret", true);
    const pick = async (said: string, picked: string[] = []) =>
      (await savedPasswords([APP], picked, said)).map(({ password }) => password);
    expect(await pick("Sign in as @ana.silva and open the inbox")).toEqual(["ana-secret"]);
    expect(await pick("Sign in as bia")).toEqual(["bia-secret"]);
    // Nothing named: the newest login.
    expect(await pick("Open the inbox")).toEqual(["short-secret"]);
    // The person's pick on the plan wins over the plan's words.
    expect(await pick("Sign in as bia", [await idOf(APP, "ana.silva")])).toEqual(["ana-secret"]);
    expect((await savedPasswords([APP], [], "Sign in as bia"))[0]).toMatchObject({
      origin: APP,
      username: "bia",
    });
  });

  it("reads a password saved before accounts existed, named by its site", async () => {
    await storage.local.set({ "enarro-password-sites": [APP] });
    await storage.local.set({ [`enarro-password:${APP}`]: "old-secret" });
    expect(await savedLogins()).toEqual([{ id: APP, origin: APP, username: "", remembered: true }]);
    expect(await savedPasswords([APP])).toEqual([{ id: APP, origin: APP, password: "old-secret" }]);
    // Saving it again without an account replaces it in place.
    await savePassword(APP, "", "new-secret", true);
    expect(await savedLogins()).toHaveLength(1);
    expect(storage.local.values.get(`enarro-password:${APP}`)).toBe("new-secret");
    expect(await forgetPassword(APP)).toBe(APP);
    expect(await savedLogins()).toEqual([]);
  });

  it("lists a login in the area its password lives in, so a session one leaves no trace on disk", async () => {
    const listed = (area: "session" | "local") =>
      (storage[area].values.get("enarro-password-sites") as { origin: string }[] | undefined) ?? [];
    await savePassword(APP, "ana", "session-secret", false);
    expect(listed("session").map(({ origin }) => origin)).toEqual([APP]);
    expect(listed("local")).toEqual([]);
    await savePassword(APP, "ana", "device-secret", true);
    expect(listed("local").map(({ origin }) => origin)).toEqual([APP]);
    expect(listed("session")).toEqual([]);
    await savePassword(APP, "ana", "session-again", false);
    expect(listed("local")).toEqual([]);
    await forgetPassword(await idOf(APP, "ana"));
    expect([listed("session"), listed("local")]).toEqual([[], []]);
  });

  it("refuses a site on plain http unless it runs on this computer", async () => {
    await expect(savePassword("http://app.example.com", "", "secret", false)).rejects.toThrow(
      "agent-password-insecure",
    );
    expect(storage.session.values.size + storage.local.values.size).toBe(0);
    await savePassword("http://localhost:3000", "", "local-secret", true);
    expect(await savedPasswords(["http://localhost:3000"])).toMatchObject([
      { origin: "http://localhost:3000", password: "local-secret" },
    ]);
  });

  it("gives a run only its own sites' passwords, and every one to the scrub", async () => {
    await savePassword(APP, "", "app-secret", true);
    await savePassword(DOCS, "", "docs-secret", false);
    expect(await savedPasswords([DOCS, "https://other.example.com"])).toMatchObject([
      { origin: DOCS, password: "docs-secret" },
    ]);
    expect(await savedPasswordSecrets()).toEqual(["app-secret", "docs-secret"]);
  });

  it("forgets one login in both areas and keeps the others", async () => {
    await savePassword(APP, "ana", "app-secret", true);
    await savePassword(DOCS, "", "docs-secret", false);
    const id = await idOf(APP, "ana");
    await storage.session.set({ [`enarro-password:${id}`]: "stray-copy" });
    expect(await forgetPassword(id)).toBe(APP);
    expect(storage.local.values.has(`enarro-password:${id}`)).toBe(false);
    expect(storage.session.values.has(`enarro-password:${id}`)).toBe(false);
    expect((await savedLogins()).map(({ origin }) => origin)).toEqual([DOCS]);
    expect(await forgetPassword("not-saved")).toBeNull();
  });

  it("drops a session password the browser closed on", async () => {
    await savePassword(APP, "", "session-secret", false);
    storage.session.values.clear();
    expect(await savedLogins()).toEqual([]);
    expect(await savedPasswords([APP])).toEqual([]);
  });

  it(`keeps at most ${MAX_SAVED_PASSWORDS} logins, and still changes a saved one at the limit`, async () => {
    for (let index = 0; index < MAX_SAVED_PASSWORDS; index++)
      await savePassword(APP, `user${index}`, `secret-${index}`, true);
    await expect(savePassword(APP, "one-too-many", "x", true)).rejects.toThrow(
      "agent-passwords-full",
    );
    await savePassword(APP, "user0", "changed", true);
    expect(await savedPasswords([APP], [await idOf(APP, "user0")])).toMatchObject([
      { password: "changed" },
    ]);
  });

  it("keeps both logins when two saves race", async () => {
    await Promise.all([savePassword(APP, "", "a", true), savePassword(DOCS, "", "b", true)]);
    expect((await savedLogins()).map(({ origin }) => origin).sort()).toEqual([APP, DOCS]);
  });
});
