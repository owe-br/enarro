import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveConnection, saveSignIn } from "../agent/connection.ts";
import {
  chooseVoice,
  copyGoogleKey,
  forgetVoice,
  readVoice,
  saveVoiceConnection,
  storedVoiceSecrets,
  voiceSettings,
} from "./connection.ts";

/** chrome.storage with a session and a local area that keep what they are given. */
function fakeStorage() {
  const area = () => {
    const values = new Map<string, unknown>();
    return {
      values,
      get: vi.fn((key: string) =>
        Promise.resolve(values.has(key) ? { [key]: values.get(key) } : {}),
      ),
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

const google = {
  provider: "google",
  apiKey: "fake-voice-key",
  model: "gemini-3.8-flash-tts",
  voice: "Kore",
} as const;
const custom = {
  provider: "custom",
  baseUrl: "http://localhost:8880/v1",
  apiKey: "",
  model: "kokoro",
  voice: "af_bella",
} as const;

let storage: ReturnType<typeof fakeStorage>;
beforeEach(() => {
  storage = fakeStorage();
});

describe("the voice slot", () => {
  it("lives in the browser session until the person remembers it", async () => {
    await saveVoiceConnection(google, false);
    expect(storage.session.values.has("enarro-voice-provider")).toBe(true);
    expect(storage.local.values.has("enarro-voice-provider")).toBe(false);

    await saveVoiceConnection(google, true);
    expect(storage.local.values.has("enarro-voice-provider")).toBe(true);
    expect(storage.session.values.has("enarro-voice-provider")).toBe(false);
    expect(await voiceSettings()).toMatchObject({ remembered: true });
  });

  it("is readable by Enarro's own pages only", async () => {
    await saveVoiceConnection(google, false);
    expect(storage.local.setAccessLevel).toHaveBeenCalledWith({ accessLevel: "TRUSTED_CONTEXTS" });
    expect(storage.session.setAccessLevel).toHaveBeenCalledWith({
      accessLevel: "TRUSTED_CONTEXTS",
    });
  });

  it("is a slot of its own, apart from the AI connection", async () => {
    await saveConnection({ provider: "openai", model: "gpt-test", apiKey: "fake-ai-key" }, false);
    expect(await readVoice()).toBeNull();
    await saveVoiceConnection(google, false);
    await forgetVoice();
    expect(await readVoice()).toBeNull();
    // Forgetting the voice leaves the AI alone.
    expect(storage.session.values.has("enarro-provider:openai")).toBe(true);
  });

  it("forgets the key from both areas", async () => {
    await saveVoiceConnection(google, true);
    await storage.session.set({ "enarro-voice-provider": google });
    await forgetVoice();
    expect(storage.local.values.size + storage.session.values.size).toBe(0);
  });

  it("ignores a stored value that no longer fits", async () => {
    await storage.session.set({ "enarro-voice-provider": { provider: "google", apiKey: "" } });
    expect(await readVoice()).toBeNull();
    expect(await voiceSettings()).toBeNull();
  });
});

describe("what a page may read", () => {
  it("is the provider, model, voice, address, hasKey and remembered, never the key", async () => {
    await saveVoiceConnection(google, false);
    const settings = await voiceSettings();
    expect(settings).toEqual({
      provider: "google",
      model: "gemini-3.8-flash-tts",
      voice: "Kore",
      hasKey: true,
      remembered: false,
    });
    expect(JSON.stringify(settings)).not.toContain("fake-voice-key");

    await saveVoiceConnection(custom, true);
    expect(await voiceSettings()).toEqual({
      provider: "custom",
      model: "kokoro",
      voice: "af_bella",
      baseUrl: "http://localhost:8880/v1",
      hasKey: false,
      remembered: true,
    });
  });
});

describe("choosing a voice", () => {
  it("changes the voice in the area it came from and keeps the key", async () => {
    await saveVoiceConnection(google, true);
    expect(await chooseVoice("Puck")).toBe(true);
    expect((await readVoice())?.connection).toMatchObject({
      apiKey: "fake-voice-key",
      voice: "Puck",
    });
    expect(storage.session.values.size).toBe(0);
  });

  // Google has no live voice list, so a voice outside the documented names is kept, not refused.
  it("keeps any Google voice name, refuses an empty one, and does nothing without a connection", async () => {
    expect(await chooseVoice("Puck")).toBe(false);
    await saveVoiceConnection(google, false);
    expect(await chooseVoice("Elvis")).toBe(true);
    expect((await readVoice())?.connection).toMatchObject({ voice: "Elvis" });
    await expect(chooseVoice("  ")).rejects.toThrow();
    expect((await readVoice())?.connection).toMatchObject({ voice: "Elvis" });
  });

  it("keeps an ElevenLabs voice's name beside its id, and drops a name that belongs to another voice", async () => {
    await saveVoiceConnection(
      { provider: "elevenlabs", apiKey: "fake-voice-key", model: "eleven_flash_v2_5", voice: "v1" },
      false,
    );
    await chooseVoice("v2", "Rachel");
    expect(await voiceSettings()).toMatchObject({ voice: "v2", voiceLabel: "Rachel" });
    await chooseVoice("v3");
    const settings = await voiceSettings();
    expect(settings?.voice).toBe("v3");
    expect(settings).not.toHaveProperty("voiceLabel");
    expect(JSON.stringify(settings)).not.toContain("fake-voice-key");
  });

  it("shows a Deepgram voice as its own model, and follows a new pick", async () => {
    await saveVoiceConnection(
      { provider: "deepgram", apiKey: "fake-voice-key", voice: "flux-bianca-pt" },
      false,
    );
    await chooseVoice("flux-bruno-pt", "Bruno");
    expect(await voiceSettings()).toMatchObject({
      model: "flux-bruno-pt",
      voice: "flux-bruno-pt",
      voiceLabel: "Bruno",
    });
  });
});

describe("saving without a key", () => {
  const withoutKey = <T extends { apiKey: string }>({ apiKey: _, ...rest }: T) => rest;

  it("keeps the saved Google key, so changing the model or the voice needs no paste", async () => {
    await saveVoiceConnection(google, false);
    const before = await readVoice();
    await saveVoiceConnection({ ...withoutKey(google), voice: "Puck" }, false);
    const after = await readVoice();
    expect(after?.connection).toEqual({ ...google, voice: "Puck" });
    // It is a new save, so a request on the old one can tell.
    expect(after?.id).not.toBe(before?.id);
  });

  it("moves the kept key to the area the person now chose", async () => {
    await saveVoiceConnection(google, false);
    await saveVoiceConnection(withoutKey(google), true);
    expect(storage.session.values.size).toBe(0);
    expect((await readVoice())?.connection).toMatchObject({ apiKey: "fake-voice-key" });
    expect(await voiceSettings()).toMatchObject({ remembered: true, hasKey: true });
  });

  it("keeps another server's key only at the address it was saved for", async () => {
    const keyed = { ...custom, apiKey: "server-key" };
    await saveVoiceConnection(keyed, false);
    await saveVoiceConnection({ ...withoutKey(keyed), voice: "bm_george" }, false);
    expect((await readVoice())?.connection).toEqual({ ...keyed, voice: "bm_george" });

    // A new address never gets the old key.
    await saveVoiceConnection(
      { ...withoutKey(keyed), baseUrl: "https://tts.example.com/v1" },
      false,
    );
    expect((await readVoice())?.connection).toMatchObject({
      baseUrl: "https://tts.example.com/v1",
      apiKey: "",
    });
  });

  it("removes the key only when the draft says it has none", async () => {
    const keyed = { ...custom, apiKey: "server-key" };
    await saveVoiceConnection(keyed, false);
    await saveVoiceConnection({ ...keyed, apiKey: "" }, false);
    expect((await readVoice())?.connection).toMatchObject({ apiKey: "" });
    expect(await voiceSettings()).toMatchObject({ hasKey: false });
  });

  it("never takes the key of one provider to another", async () => {
    await saveVoiceConnection(google, false);
    await saveVoiceConnection(withoutKey(custom), false);
    expect((await readVoice())?.connection).toMatchObject({ provider: "custom", apiKey: "" });
    expect(JSON.stringify(await readVoice())).not.toContain("fake-voice-key");
  });

  it("refuses a Google draft with no key when none is saved", async () => {
    await expect(saveVoiceConnection(withoutKey(google), false)).rejects.toThrow();
    expect(await readVoice()).toBeNull();
  });
});

describe("the id of the saved connection", () => {
  it("is new on every save, so a request can tell its connection from a newer one", async () => {
    await saveVoiceConnection(google, false);
    const first = await readVoice();
    await saveVoiceConnection(google, false);
    const second = await readVoice();
    expect(first?.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(second?.id).not.toBe(first?.id);
    // The connection itself has no id, and a page never sees one.
    expect(second?.connection).toEqual(google);
    expect(JSON.stringify(await voiceSettings())).not.toContain(second?.id ?? "?");
  });

  it("stays when only the voice is picked again", async () => {
    await saveVoiceConnection(google, true);
    const before = await readVoice();
    await chooseVoice("Puck");
    expect((await readVoice())?.id).toBe(before?.id);
  });

  it("is new when the same key is copied from the AI connection", async () => {
    await saveConnection(
      { provider: "google", model: "gemini-test", apiKey: "fake-google-key" },
      false,
    );
    await copyGoogleKey({ model: "gemini-3.8-flash-tts", voice: "Kore" }, false);
    const first = await readVoice();
    await copyGoogleKey({ model: "gemini-3.8-flash-tts", voice: "Kore" }, false);
    expect((await readVoice())?.id).not.toBe(first?.id);
  });
});

describe("Use my Google key", () => {
  it("copies the AI connection's Google key once, in the background", async () => {
    await saveConnection(
      { provider: "google", model: "gemini-test", apiKey: "fake-google-key" },
      false,
    );
    expect(await copyGoogleKey({ model: "gemini-3.8-flash-tts", voice: "Puck" }, false)).toBe(true);
    expect((await readVoice())?.connection).toEqual({
      provider: "google",
      apiKey: "fake-google-key",
      model: "gemini-3.8-flash-tts",
      voice: "Puck",
    });

    // A copy does not follow the AI connection when the person switches it.
    await saveConnection({ provider: "openai", model: "gpt-test", apiKey: "fake-ai-key" }, false);
    expect((await readVoice())?.connection).toMatchObject({ apiKey: "fake-google-key" });
  });

  it("copies the saved Google key while another AI is in use", async () => {
    await saveConnection(
      { provider: "google", model: "gemini-test", apiKey: "fake-google-key" },
      false,
    );
    await saveConnection({ provider: "openai", model: "gpt-test", apiKey: "fake-ai-key" }, false);
    expect(await copyGoogleKey({ model: "gemini-3.8-flash-tts", voice: "Puck" }, false)).toBe(true);
    expect((await readVoice())?.connection).toMatchObject({ apiKey: "fake-google-key" });
  });

  it("copies nothing from a plan sign-in or another provider's key", async () => {
    await saveConnection({ provider: "openai", model: "gpt-test", apiKey: "fake-ai-key" }, false);
    expect(await copyGoogleKey({ model: "gemini-3.8-flash-tts", voice: "Kore" }, false)).toBe(
      false,
    );
    await saveSignIn({
      provider: "antigravity",
      model: "m",
      credential: { accessToken: "a", refreshToken: "r", expiresAt: 1 },
    });
    expect(await copyGoogleKey({ model: "gemini-3.8-flash-tts", voice: "Kore" }, false)).toBe(
      false,
    );
    expect(await readVoice()).toBeNull();
  });
});

describe("what the AI must never repeat", () => {
  it("lists the stored voice key, and nothing without one", async () => {
    expect(await storedVoiceSecrets()).toEqual([]);
    await saveVoiceConnection(custom, false);
    expect(await storedVoiceSecrets()).toEqual([]);
    await saveVoiceConnection(google, false);
    expect(await storedVoiceSecrets()).toEqual(["fake-voice-key"]);
  });
});
