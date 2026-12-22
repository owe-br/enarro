import { describe, expect, it } from "vitest";
import { recordingFragment, recordingId } from "./navigation.ts";

const id = "11111111-1111-4111-8111-111111111111";
describe("recording fragments", () => {
  it("keeps a readable title and the complete stable key", () => {
    const fragment = recordingFragment({ id, title: "Gravação: configurações / Español" });
    expect(fragment).toBe(`#recording/gravacao-configuracoes-espanol~${id}`);
    expect(recordingId(fragment)).toBe(id);
    expect(recordingId(fragment.replace("#recording/", "#result/"))).toBe(id);
  });
  it("opens the voice editor only on the selected recording", () => {
    const fragment = recordingFragment({ id, title: "Demo" }, "voice");
    expect(fragment).toBe(`#recording/demo~${id}/voice`);
    expect(recordingId(fragment)).toBe(id);
    expect(recordingId(`${fragment}/more`)).toBeNull();
    expect(recordingId(`#recording/demo~${id}/other`)).toBeNull();
  });
  it("uses a safe fallback and rejects incomplete or unrelated routes", () => {
    expect(recordingFragment({ id, title: "🎬 /" })).toBe(`#recording/recording~${id}`);
    expect(recordingId("#recording/title~11111111")).toBeNull();
    expect(recordingId(`#settings/title~${id}`)).toBeNull();
    expect(recordingId(`#recording/title/extra~${id}`)).toBeNull();
  });
});
