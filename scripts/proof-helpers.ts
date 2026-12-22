import assert from "node:assert/strict";
import type { Page } from "puppeteer-core";
import { z } from "zod";
import en from "../apps/extension/src/i18n/locales/en.json";

export const HttpRequestSchema = z
  .object({ url: z.url(), method: z.enum(["GET", "POST"]), body: z.string().optional() })
  .strict();

/** An English string with its {{values}} filled in, the way the panel shows it. */
export function filled(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key: string) => String(values[key]));
}

/** One logged step as the chat shows it. */
export interface TrailRowView {
  label: string;
  note: string | null;
  outcome: string;
  time: string;
}

/** Save the language and formats the way Settings does. Leave one out to keep it as it is. */
export async function savePreferences(
  page: Page,
  preferences: { language?: string; formatLocale?: string | null },
): Promise<void> {
  await page.evaluate(({ language, formatLocale }) => {
    const items: Record<string, unknown> = {};
    if (language !== undefined) items["enarro:language"] = language;
    if (formatLocale !== undefined) items["enarro:format-locale"] = formatLocale;
    return chrome.storage.local.set(items);
  }, preferences);
}

/** The pinned plan owns the steps. The start tray names the sites and asks for consent once. */
export async function approvalPlan(page: Page) {
  const review = await page.$eval('.start-panel[data-status="approval"] .plan-review', (panel) => ({
    heading: panel.querySelector("h3")?.textContent,
    consent: panel.querySelector(".hint")?.textContent,
    repeatedSteps: panel.querySelectorAll("li").length,
  }));
  assert.deepEqual(review, {
    heading: en.planReviewTitle,
    consent: en.planReviewConsent,
    repeatedSteps: 0,
  });
  assert.equal(
    await page.$$eval(
      ".composer .plan-steps li",
      (rows) =>
        rows.length > 0 && rows.every((row) => row.querySelector('input[type="checkbox"]:checked')),
    ),
    true,
    "Enarro takes every setup and video step by default",
  );
  return {
    ...(await page.$eval('.composer article.run-plan[data-status="approval"]', (card) => {
      const items = [
        ...card.querySelectorAll(
          '.plan-tracker[data-phase="review"] [data-part="plan"][open] .plan-steps li',
        ),
      ];
      return {
        title: card.querySelector("h2")?.textContent,
        goal: card.querySelector(".plan-goal .goal-text")?.textContent,
        steps: items.map((item) => item.querySelector("span[lang]")?.textContent),
        onYourBehalf: items.flatMap((item, index) =>
          item.querySelector(".behalf-tag") ? [index + 1] : [],
        ),
        captions: items.map((item) => item.querySelector(".step-caption")?.textContent ?? ""),
      };
    })),
    sites: await page.$$eval(
      '.start-panel[data-status="approval"] .chip-list .site-chip',
      (chips) => chips.map((item) => item.textContent),
    ),
  };
}

/** A finished run keeps its plan in Plan and history, folded and distinct from earlier proposals. */
export async function assertFinishedPlan(
  page: Page,
  title: string,
  goal: string,
  steps: readonly string[],
  completed: readonly number[],
) {
  assert.equal(
    await page.$('.chat .earlier-plan, .chat .now-tag, .run-plan [aria-current="step"]'),
    null,
  );
  const result = await page.$eval('.run-history .run-plan[data-status="complete"]', (card) => {
    const part = card.querySelector('.plan-tracker[data-phase="ended"] [data-part="plan"]');
    return {
      title: card.querySelector("h2")?.textContent,
      goal: card.querySelector(".plan-goal .goal-text")?.textContent,
      open: part?.hasAttribute("open"),
      state: part?.getAttribute("data-state"),
      count: part?.querySelector(".plan-phase-count")?.textContent,
      labels: [...card.querySelectorAll('[data-part="plan"] .plan-step-check')].map((check) =>
        check.getAttribute("aria-label"),
      ),
    };
  });
  assert.deepEqual(result, {
    title,
    goal,
    open: false,
    state: completed.length === steps.length ? "completed" : "partial",
    count: filled(en.planStepsMarked, { done: completed.length, total: steps.length }),
    labels: steps.map((_, index) =>
      completed.includes(index + 1) ? en.planStepDone : en.planStepUnconfirmed,
    ),
  });
}
