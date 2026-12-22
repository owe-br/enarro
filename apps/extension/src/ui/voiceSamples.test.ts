import { afterEach, describe, expect, it, vi } from "vitest";
import { keepTestedVoiceSample, selectSampleScope, testedVoiceSample } from "./voiceSamples.ts";

const blob = new Blob(["audio fixture"]);

afterEach(() => {
  selectSampleScope(null);
  vi.restoreAllMocks();
});

describe("free replay in one library tab", () => {
  it("returns only the tested voice in that language on that connection", () => {
    selectSampleScope("first");
    const kore = keepTestedVoiceSample("first", "Kore", "en", blob, 1200);
    const puck = keepTestedVoiceSample("first", "Puck", "en", blob, 1300);
    expect(kore?.url).toMatch(/^blob:/);
    expect(testedVoiceSample("first", "Puck", "en")).toBe(puck);
    expect(testedVoiceSample("first", "Kore", "en")).toBe(kore);
    expect(testedVoiceSample("first", "Kore", "es")).toBeUndefined();
    expect(testedVoiceSample("first", "kore", "en")).toBeUndefined();
    expect(testedVoiceSample("second", "Kore", "en")).toBeUndefined();
  });

  it("releases evicted audio and rejects a late test after a change or removal", () => {
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    selectSampleScope("first");
    const samples = ["Kore", "Puck", "Fenrir", "Leda"].map((voice) =>
      keepTestedVoiceSample("first", voice, "pt-BR", blob, 1200),
    );
    expect(revoke).toHaveBeenCalledWith(samples[0]?.url);
    expect(testedVoiceSample("first", "Kore", "pt-BR")).toBeUndefined();
    selectSampleScope("second");
    expect(revoke).toHaveBeenCalledTimes(4);
    expect(keepTestedVoiceSample("first", "Puck", "pt-BR", blob, 1200)).toBeUndefined();
    const last = keepTestedVoiceSample("second", "Puck", "pt-BR", blob, 1200);
    selectSampleScope(null);
    expect(revoke).toHaveBeenCalledWith(last?.url);
    expect(keepTestedVoiceSample("second", "Puck", "pt-BR", blob, 1200)).toBeUndefined();
  });
});
