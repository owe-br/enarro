import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  aiSettings,
  connectionSettings,
  forgetConnection,
  getConnection,
  moveSingleConnection,
  nameSavedModel,
  saveConnection,
  savedConnection,
  savedSecrets,
  saveSignIn,
  switchConnection,
  updateConnection,
  updateSignIn,
} from "./connection.ts";

/** chrome.storage with a session and a local area that keep what they are given. */
function fakeStorage() {
  const area = () => {
    const values = new Map<string, unknown>();
    return {
      get: vi.fn((key: string) =>
        Promise.resolve(values.has(key) ? { [key]: values.get(key) } : {}),
      ),
      values,
      set: vi.fn((items: Record<string, unknown>) => {
        for (const [name, value] of Object.entries(items)) values.set(name, value);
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

const key = { provider: "openai", model: "gpt-test", apiKey: "fake-key" } as const;
const OPENAI = "enarro-provider:openai";
const CLAUDE = "enarro-provider:claude";
const credential = { accessToken: "a", refreshToken: "r", expiresAt: 1 };

let storage: ReturnType<typeof fakeStorage>;
beforeEach(() => {
  storage = fakeStorage();
});

describe("where the connection lives", () => {
  it("is the browser session until the person remembers it, and only one area at a time", async () => {
    await saveConnection(key, false);
    expect(storage.session.values.has(OPENAI)).toBe(true);
    expect(storage.local.values.has(OPENAI)).toBe(false);
    expect(await connectionSettings("openai")).toMatchObject({ remembered: false });

    await saveConnection(key, true);
    expect(storage.local.values.has(OPENAI)).toBe(true);
    expect(storage.session.values.has(OPENAI)).toBe(false);
    expect(await connectionSettings("openai")).toMatchObject({ remembered: true });

    await saveConnection(key, false);
    expect(storage.local.values.has(OPENAI)).toBe(false);
    expect(storage.session.values.has(OPENAI)).toBe(true);
  });

  it("is read back from the session first when both areas hold one", async () => {
    await storage.local.set({ [OPENAI]: { ...key, model: "saved" } });
    await storage.session.set({ [OPENAI]: { ...key, model: "session" } });
    expect((await savedConnection("openai"))?.model).toBe("session");
  });

  it("reads as absent from another provider's slot", async () => {
    await storage.local.set({ [CLAUDE]: key });
    expect(await savedConnection("claude")).toBeNull();
    expect((await aiSettings()).saved).toEqual([]);
  });

  it("stays readable by Enarro's own pages only", async () => {
    await saveConnection(key, false);
    expect(storage.local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
    expect(storage.session.setAccessLevel).toHaveBeenCalledWith({
      accessLevel: "TRUSTED_CONTEXTS",
    });
  });

  it("keeps a sign-in on this device, and renews it in its own slot", async () => {
    await saveSignIn({ provider: "claude", model: "m", credential });
    expect(storage.local.values.has(CLAUDE)).toBe(true);
    expect(storage.session.values.has(CLAUDE)).toBe(false);
    // Another AI in use does not stop a renewal from landing where the sign-in lives.
    await saveConnection(key, false);
    expect(await updateSignIn("claude", { credential: { ...credential, accessToken: "b" } })).toBe(
      true,
    );
    expect(storage.local.values.get(CLAUDE)).toMatchObject({ credential: { accessToken: "b" } });
    expect(await updateSignIn("chatgpt", { model: "other", modelName: undefined })).toBe(false);
    expect([...storage.session.values.keys()]).toEqual([OPENAI]);
  });

  it("is forgotten from both areas, one provider at a time", async () => {
    await storage.local.set({ [OPENAI]: key });
    await storage.session.set({ [OPENAI]: key });
    await saveSignIn({ provider: "claude", model: "m", credential });
    await forgetConnection("openai");
    expect(await connectionSettings("openai")).toBeNull();
    expect(await connectionSettings("claude")).toMatchObject({ signedIn: true });
    await forgetConnection("claude");
    expect((await aiSettings()).saved).toEqual([]);
  });

  it("shows a page the provider, model and whether a key exists, never the key", async () => {
    await saveConnection(key, false);
    expect(await aiSettings()).toEqual({
      active: "openai",
      saved: [{ provider: "openai", model: "gpt-test", hasKey: true, remembered: false }],
    });
    expect(JSON.stringify(await aiSettings())).not.toContain("fake-key");
  });
});

describe("several saved AIs", () => {
  const groq = { provider: "groq", model: "llama", apiKey: "groq-key" } as const;

  it("keeps one per provider: adding another leaves the first saved and puts the new one in use", async () => {
    await saveConnection(key, true);
    await saveConnection(groq, false);
    const settings = await aiSettings();
    expect(settings.active).toBe("groq");
    expect(settings.saved.map((item) => item.provider)).toEqual(["openai", "groq"]);
    expect(await getConnection()).toMatchObject({ provider: "groq", apiKey: "groq-key" });
  });

  it("switches to a saved AI with its own model and effort", async () => {
    await saveConnection({ ...key, effort: "high" }, true);
    await saveSignIn({ provider: "claude", model: "claude-m", effort: "low", credential });
    expect(await switchConnection("openai")).toBe(true);
    expect(await getConnection()).toMatchObject({ model: "gpt-test", effort: "high" });
    expect(await switchConnection("claude")).toBe(true);
    expect(await getConnection()).toMatchObject({ model: "claude-m", effort: "low" });
    expect((await aiSettings()).active).toBe("claude");
  });

  it("refuses to switch to an AI that is not saved", async () => {
    await saveConnection(key, true);
    expect(await switchConnection("groq")).toBe(false);
    expect((await aiSettings()).active).toBe("openai");
  });

  it("has none in use once the one in use is gone, and leaves the pick to the person", async () => {
    await saveSignIn({ provider: "claude", model: "m", credential });
    await saveConnection(key, false);
    // The browser closed: the session key went with it.
    storage.session.values.clear();
    expect(await getConnection()).toBeNull();
    expect((await aiSettings()).active).toBeNull();
    expect(await switchConnection("claude")).toBe(true);

    await saveConnection(key, true);
    await forgetConnection("openai");
    expect(await getConnection()).toBeNull();
    expect((await aiSettings()).saved.map((item) => item.provider)).toEqual(["claude"]);
  });

  it("keeps a simultaneous token renewal, model change and effort change", async () => {
    await saveSignIn({ provider: "claude", model: "first", credential });
    const renewed = { ...credential, refreshToken: "rotated" };
    await Promise.all([
      updateSignIn("claude", { credential: renewed }),
      updateSignIn("claude", { model: "second", modelName: "Second" }),
      updateConnection("claude", { effort: "low" }),
    ]);
    expect(await getConnection()).toMatchObject({
      model: "second",
      effort: "low",
      credential: renewed,
    });
  });

  it("hides every saved key and token, not only the one in use", async () => {
    await saveConnection(key, true);
    await saveSignIn({ provider: "claude", model: "m", credential });
    await saveConnection(groq, false);
    expect((await savedSecrets()).toSorted()).toEqual(["a", "fake-key", "groq-key", "r"]);
  });
});

describe("the move from a single saved AI", () => {
  const OLD = "enarro-provider";

  it("moves the remembered connection to its provider's slot, puts it in use and deletes the old slot", async () => {
    await storage.local.set({ [OLD]: { ...key, effort: "max" } });
    await moveSingleConnection();
    expect(storage.local.values.has(OLD)).toBe(false);
    expect(storage.local.values.get(OPENAI)).toEqual({ ...key, effort: "max" });
    expect(storage.session.values.has(OPENAI)).toBe(false);
    expect(await aiSettings()).toMatchObject({ active: "openai", saved: [{ remembered: true }] });
  });

  it("keeps a session key in the session, and a sign-in with its tokens", async () => {
    await storage.session.set({ [OLD]: key });
    await moveSingleConnection();
    expect(storage.session.values.get(OPENAI)).toEqual(key);
    expect(storage.local.values.has(OPENAI)).toBe(false);

    await storage.local.set({ [OLD]: { provider: "claude", model: "m", credential } });
    await moveSingleConnection();
    expect(storage.local.values.get(CLAUDE)).toEqual({
      provider: "claude",
      model: "m",
      credential,
    });
    // The first move already picked the AI in use.
    expect((await aiSettings()).active).toBe("openai");
  });

  it("leaves a newer connection of the same provider alone and still deletes the old slot", async () => {
    await saveConnection({ ...key, apiKey: "newer" }, true);
    await storage.local.set({ [OLD]: key });
    await moveSingleConnection();
    expect(await getConnection()).toMatchObject({ apiKey: "newer" });
    expect(storage.local.values.has(OLD)).toBe(false);
  });

  it("deletes an old value that no longer fits, and does nothing when there is none", async () => {
    await storage.local.set({ [OLD]: { provider: "openai" } });
    await moveSingleConnection();
    await moveSingleConnection();
    expect(storage.local.values.size).toBe(0);
    expect((await aiSettings()).saved).toEqual([]);
  });
});

describe("the effort of a connection", () => {
  it("is set and cleared without touching the key", async () => {
    await saveConnection(key, false);
    await updateConnection("openai", { effort: "high" });
    expect(await connectionSettings("openai")).toMatchObject({
      provider: "openai",
      effort: "high",
    });
    expect(await getConnection()).toMatchObject({ apiKey: "fake-key", effort: "high" });

    await updateConnection("openai", { effort: null });
    expect(await getConnection()).not.toHaveProperty("effort", "high");
    expect((await connectionSettings("openai"))?.effort).toBeUndefined();
  });

  it("stays when the same provider gets a new key, and is its own for another provider", async () => {
    await saveConnection({ ...key, effort: "max" }, true);
    await saveConnection({ ...key, apiKey: "new-key" }, true);
    expect(await getConnection()).toMatchObject({ apiKey: "new-key", effort: "max" });

    await saveConnection({ provider: "groq", model: "m", apiKey: "k" }, true);
    expect((await getConnection())?.effort).toBeUndefined();
    expect((await connectionSettings("openai"))?.effort).toBe("max");
  });

  it("stays through a new sign-in of the same provider", async () => {
    await saveSignIn({ provider: "claude", model: "m", effort: "low", credential });
    await saveSignIn({ provider: "claude", model: "m", credential });
    expect(await getConnection()).toMatchObject({ provider: "claude", effort: "low" });
  });
});

describe("the model of a connection", () => {
  it("changes for a key provider", async () => {
    await saveConnection(key, false);
    expect(await updateConnection("openai", { model: "gpt-other", modelName: undefined })).toBe(
      true,
    );
    expect((await connectionSettings("openai"))?.model).toBe("gpt-other");
  });

  it("is left to the sign-in's own list for a plan, and to nobody without a connection", async () => {
    expect(await updateConnection("openai", { model: "m", modelName: undefined })).toBe(false);
    await saveSignIn({ provider: "chatgpt", model: "gpt-test", credential });
    expect(await updateConnection("chatgpt", { model: "m", modelName: undefined })).toBe(false);
    expect((await connectionSettings("chatgpt"))?.model).toBe("gpt-test");
  });
});

describe("the model's name", () => {
  const claude = { provider: "claude", model: "claude-sonnet-5-5", credential } as const;

  it("comes from the live list, stays through a new sign-in of the same model and goes with another", async () => {
    await saveSignIn(claude);
    await nameSavedModel("claude", [
      { id: "claude-opus-5", name: "Claude Opus 5" },
      { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    ]);
    expect(await connectionSettings("claude")).toMatchObject({
      model: "claude-sonnet-5-5",
      modelName: "Claude Sonnet 5.5",
    });
    await saveSignIn({ ...claude, credential: { ...credential, accessToken: "renewed" } });
    expect((await connectionSettings("claude"))?.modelName).toBe("Claude Sonnet 5.5");

    await updateSignIn("claude", { model: "claude-opus-5", modelName: "Claude Opus 5" });
    expect(await connectionSettings("claude")).toMatchObject({ modelName: "Claude Opus 5" });
    await updateSignIn("claude", { model: "claude-haiku-5", modelName: undefined });
    expect(await connectionSettings("claude")).not.toHaveProperty("modelName");
  });

  it("is never made up: a list without names, or without the model, leaves only the id", async () => {
    await saveConnection(key, false);
    await updateConnection("openai", { model: "gpt-test", modelName: "GPT Test" });
    await nameSavedModel("openai", [{ id: "gpt-test" }, { id: "gpt-other" }]);
    expect(await connectionSettings("openai")).not.toHaveProperty("modelName");

    await updateConnection("openai", { model: "gpt-test", modelName: "GPT Test" });
    await nameSavedModel("openai", [{ id: "gpt-other", name: "GPT Other" }]);
    expect(await connectionSettings("openai")).not.toHaveProperty("modelName");

    // A new key for the same model keeps the name; another model drops it.
    await updateConnection("openai", { model: "gpt-test", modelName: "GPT Test" });
    await saveConnection({ ...key, apiKey: "new-key" }, false);
    expect((await connectionSettings("openai"))?.modelName).toBe("GPT Test");
    await saveConnection({ ...key, model: "gpt-other" }, false);
    expect(await connectionSettings("openai")).not.toHaveProperty("modelName");
  });
});
