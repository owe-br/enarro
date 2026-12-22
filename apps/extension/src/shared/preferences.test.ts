import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  PreferencesSchema,
  readPreferences,
  resolvePreferences,
  timeZoneChoices,
} from "@enarro/shared";

const fake = vi.hoisted(() => {
  const values = new Map<string, unknown>();
  const watchers = new Map<string, Set<(value: unknown) => void>>();
  return {
    values,
    watchers,
    getItems: vi.fn<(keys: string[]) => Promise<{ key: string; value: unknown }[]>>(),
    getItem: vi.fn<(key: string) => Promise<unknown>>(),
    setItems: vi.fn<(items: { key: string; value: unknown }[]) => Promise<void>>(),
    watch: (key: string, callback: (value: unknown) => void) => {
      const listeners = watchers.get(key) ?? new Set<(value: unknown) => void>();
      listeners.add(callback);
      watchers.set(key, listeners);
      return () => {
        listeners.delete(callback);
      };
    },
  };
});

vi.mock("wxt/utils/storage", () => ({ storage: fake }));

const device = { languages: ["de-DE", "pt-PT", "en-US"], timeZone: "America/Sao_Paulo" };
const automatic = { language: null, formatLocale: null, timeZone: null } as const;

beforeEach(() => {
  vi.resetModules();
  fake.values.clear();
  fake.watchers.clear();
  fake.getItem
    .mockReset()
    .mockImplementation((key) => Promise.resolve(fake.values.get(key) ?? null));
  fake.getItems
    .mockReset()
    .mockImplementation((keys) =>
      Promise.resolve(keys.map((key) => ({ key, value: fake.values.get(key) ?? null }))),
    );
  fake.setItems.mockReset().mockImplementation((items) => {
    for (const item of items) {
      fake.values.set(item.key, item.value);
      for (const notify of fake.watchers.get(item.key) ?? []) notify(item.value);
    }
    return Promise.resolve();
  });
  vi.stubGlobal("navigator", { languages: device.languages, language: "de-DE" });
});

describe("regional choices", () => {
  it("matches browser language order while preserving the number-format region", () => {
    expect(resolvePreferences(automatic, device)).toEqual({
      language: "pt-BR",
      formatLocale: "de-DE",
      timeZone: "America/Sao_Paulo",
    });
  });

  it("keeps UI language, regional format and time zone independent", () => {
    const choices = PreferencesSchema.parse({
      language: "es",
      formatLocale: "EN-gb",
      timeZone: "utc",
    });
    expect(resolvePreferences(choices, device)).toEqual({
      language: "es",
      formatLocale: "en-GB",
      timeZone: "UTC",
    });
    expect(resolvePreferences({ ...automatic, language: "en" }, device).formatLocale).toBe("de-DE");
  });

  it("falls back per field for invalid storage instead of throwing during rendering", () => {
    expect(
      readPreferences({ language: "en-US", formatLocale: "zz-ZZ", timeZone: "-03:00" }),
    ).toEqual(automatic);
    expect(
      readPreferences({ language: "es", formatLocale: "invalid_", timeZone: "Mars/Olympus" }),
    ).toEqual({ ...automatic, language: "es" });
    expect(resolvePreferences(automatic, { languages: ["invalid_"], timeZone: "invalid" })).toEqual(
      { language: "en", formatLocale: "en-US", timeZone: "UTC" },
    );
  });

  it("offers UTC and a valid saved alias even when it is not in the runtime list", () => {
    expect(timeZoneChoices("Brazil/East")).toContain("Brazil/East");
    expect(timeZoneChoices("UTC")).toContain("UTC");
  });
});

describe("extension preference persistence", () => {
  it("keeps two pages in sync without overwriting unrelated choices", async () => {
    const first = await import("../lib/preferences.ts");
    await first.initializePreferences();
    vi.resetModules();
    const second = await import("../lib/preferences.ts");
    await second.initializePreferences();
    const changed = vi.fn<() => void>();
    const unsubscribe = second.subscribePreferences(changed);
    await first.savePreferences({ language: "en" });
    await second.savePreferences({ timeZone: "UTC", formatLocale: "pt-BR" });
    expect(first.getPreferences().preferences).toEqual({
      language: "en",
      timeZone: "UTC",
      formatLocale: "pt-BR",
    });
    expect(second.getPreferences().preferences).toEqual(first.getPreferences().preferences);
    expect(changed).toHaveBeenCalled();
    unsubscribe();
    await first.savePreferences(automatic);
    expect(second.getPreferences().language).toBe("pt-BR");
    expect(second.getPreferences().formatLocale).toBe("de-DE");
  });

  it("does not let a delayed initial read undo a newer event", async () => {
    let finishRead: (value: unknown) => void = () => undefined;
    const delayed = new Promise<unknown>((resolve) => {
      finishRead = resolve;
    });
    fake.getItem.mockImplementation((key) =>
      key === "local:enarro:language" ? delayed : Promise.resolve(null),
    );
    const preferences = await import("../lib/preferences.ts");
    const ready = preferences.initializePreferences();
    for (const notify of fake.watchers.get("local:enarro:language") ?? []) notify("es");
    finishRead(null);
    await ready;
    expect(preferences.getPreferences().language).toBe("es");
  });

  it("ignores a stale read failure after a newer successful update", async () => {
    let failRead: (cause: Error) => void = () => undefined;
    const delayed = new Promise<unknown>((_resolve, reject) => {
      failRead = reject;
    });
    fake.getItem.mockImplementation((key) =>
      key === "local:enarro:language" ? delayed : Promise.resolve(null),
    );
    const preferences = await import("../lib/preferences.ts");
    const ready = preferences.initializePreferences();
    for (const notify of fake.watchers.get("local:enarro:language") ?? []) notify("es");
    failRead(new Error("stale-read-failed"));
    await ready;
    expect(preferences.getPreferences().language).toBe("es");
    expect(preferences.getPreferences().unavailable).toBe(false);
  });

  it("validates watcher updates and reports unavailable storage without a blank app", async () => {
    fake.getItem.mockRejectedValue(new Error("browser-storage-unavailable"));
    const preferences = await import("../lib/preferences.ts");
    await preferences.initializePreferences();
    expect(preferences.getPreferences().unavailable).toBe(true);
    expect(preferences.getPreferences().language).toBe("pt-BR");
    for (const notify of fake.watchers.get("local:enarro:time-zone") ?? []) notify("not-a-zone");
    expect(preferences.getPreferences().timeZone).not.toBe("not-a-zone");
  });

  it("retries a failed initial read without adding duplicate watchers", async () => {
    fake.getItem.mockRejectedValueOnce(new Error("temporary-read-failure"));
    const preferences = await import("../lib/preferences.ts");
    await preferences.initializePreferences();
    expect(preferences.getPreferences().unavailable).toBe(true);
    fake.values.set("local:enarro:language", "es");
    await preferences.initializePreferences();
    expect(preferences.getPreferences().unavailable).toBe(false);
    expect(preferences.getPreferences().language).toBe("es");
    for (const watchers of fake.watchers.values()) expect(watchers.size).toBe(1);
  });

  it("saves the choices of one change in one storage operation", async () => {
    const preferences = await import("../lib/preferences.ts");
    await preferences.initializePreferences();
    await preferences.savePreferences({ language: "es", formatLocale: "es-MX", timeZone: "UTC" });
    expect(fake.setItems).toHaveBeenCalledTimes(1);
    expect(fake.setItems.mock.calls[0]?.[0]).toHaveLength(3);
    expect(preferences.getPreferences().language).toBe("es");
  });

  it("rejects invalid saves and leaves previous settings intact if a write fails", async () => {
    const preferences = await import("../lib/preferences.ts");
    await preferences.initializePreferences();
    await expect(preferences.savePreferences({ timeZone: "-03:00" })).rejects.toThrow();
    expect(fake.setItems).not.toHaveBeenCalled();
    fake.setItems.mockRejectedValue(new Error("storage-failed"));
    await expect(preferences.savePreferences({ language: "en" })).rejects.toThrow("storage-failed");
    expect(preferences.getPreferences().preferences.language).toBeNull();
  });
});
