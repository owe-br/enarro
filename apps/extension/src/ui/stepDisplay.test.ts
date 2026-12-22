import { describe, expect, it } from "vitest";
import { stepDisplay } from "./stepDisplay.ts";

describe("stepDisplay", () => {
  it("shows the title once and keeps instructions, URLs and punctuation intact", () => {
    const detail = "Open https://app.example.org:8443/sign-in. Choose Account: Work.";
    expect(stepDisplay(`Sign in: ${detail}`)).toEqual({ title: "Sign in", detail });
    expect(stepDisplay("Show the result")).toEqual({ title: "Show the result", detail: "" });
  });

  it("ends an older long instruction at the site, keeping the exact step available", () => {
    const detail =
      "Abra outra aba em https://www.instagram.com/ na janela do Enarro. Confira se a conta está ativa. Se necessário, use Trocar de conta para selecioná-la.";
    expect(stepDisplay(detail)).toEqual({ title: "Abra outra aba em instagram.com", detail });
    const local = "Abre http://localhost:43127/start?tab=2 y espera. Comprueba el título.";
    expect(stepDisplay(local)).toEqual({ title: "Abre localhost:43127 y espera", detail: local });
  });

  it("keeps a ten-word title but shortens longer steps and unbroken text", () => {
    const title = "Show the list of people who can edit this page";
    expect(stepDisplay(`${title}: Open Settings.`)).toEqual({ title, detail: "Open Settings." });
    const detail = "Check the details of the latest order before moving to the next page";
    expect(stepDisplay(detail)).toEqual({
      title: "Check the details of the latest order…",
      detail,
    });
    const pasted = "á".repeat(500);
    expect(stepDisplay(pasted)).toEqual({ title: `${"á".repeat(71)}…`, detail: pasted });
  });
});
