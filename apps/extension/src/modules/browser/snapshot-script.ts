import { z } from "zod";
import type { PageSnapshot } from "@enarro/shared";

export const PointSchema = z
  .object({
    kind: z.literal("point"),
    x: z.number().nonnegative(),
    y: z.number().nonnegative(),
  })
  .strict();

type Control = PageSnapshot["controls"][number];

type PageRequest =
  | { kind: "snapshot"; origin: string; checkPress?: string; run?: string }
  | {
      kind: "point";
      origin: string;
      ref: string;
      allowedOrigins: readonly string[];
      consume: boolean;
      watchMove?: true;
      at?: { x: number; y: number };
      /** One read for a press and release sent together, as TabRunner clicks. */
      direct?: true;
    }
  | { kind: "text"; origin: string; ref: string; text: string }
  | { kind: "password"; origin: string; ref: string; secret: string; account?: string }
  // Whether the field holds a password, such as one the browser filled from its own saved ones.
  // Only yes or no: never the value.
  | { kind: "password-filled"; origin: string; ref: string }
  | { kind: "scroll"; origin: string; direction: "up" | "down" };

type PageResult =
  | PageSnapshot
  | z.infer<typeof PointSchema>
  | { kind: "filled" }
  | { kind: "empty" }
  | { kind: "scrolled" | "scroll-end" }
  | { kind: "blocked" }
  | { kind: "stale" | "covered" | "moved" | "no-move" | "no-press" };

interface RegisteredControl {
  element: WeakRef<HTMLElement>;
  summary: Control;
  href: string | null;
  target: string;
}

declare global {
  interface Window {
    __enarroPressedControls?: { run: string; elements: WeakSet<HTMLElement> };
    /** The password fields Enarro filled, apart from ones the browser filled. */
    __enarroPasswords?: WeakSet<HTMLInputElement>;
    /** The control a careful click pressed, until the next read. */
    __enarroPress?: { control: RegisteredControl };
    __enarroRefs?: {
      url: string;
      controls: Map<string, RegisteredControl>;
      move?: { seen: boolean; listener: AbortController };
    };
  }
}

// Self-contained for executeScript. Its registry exists only in the isolated world.
export function browserPage(request: PageRequest): PageResult {
  if (location.origin !== request.origin) return { kind: "blocked" };

  const hidden = '#enarro-overlay,[hidden],[aria-hidden="true"],[inert]';
  function visible(element: Element): boolean {
    if (!element.isConnected || element.closest(hidden)) return false;
    if (element.matches(':disabled,[aria-disabled="true"]')) return false;
    for (let parent: Element | null = element; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        (style.opacity === "0" && !animating(parent) && !(parent === element && restyled(element)))
      )
        return false;
    }
    const rect = element.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  /**
   * A menu or dialog that just opened fades in from opacity 0. The read right after the click
   * lands in that first frame, and would show a page with nothing on it.
   */
  function animating(element: Element): boolean {
    return element.getAnimations().some((animation) => animation.playState === "running");
  }

  /** A checkbox or radio the site draws itself keeps the real one on top, at opacity 0. */
  function restyled(element: Element): boolean {
    return element.matches('input[type="checkbox"],input[type="radio"]');
  }

  function safeText(value: string): string {
    return value
      .replace(/https?:\/\/\S+/gi, (raw) => {
        try {
          const url = new URL(raw);
          return `${url.origin}${url.pathname}`;
        } catch {
          return "[URL]";
        }
      })
      .replace(/\s+/g, " ")
      .trim();
  }

  function pageText(element: Element, maxLength: number, maxNodes: number, viewport = false) {
    const excluded = "input,textarea,select,option,script,style,noscript,template";
    let result = "";
    let visited = 0;
    let clipped = false;
    // A long list can precede the open thread. Prune rows outside the view before they
    // spend the text budget. Control names still use text alone, independent of scrolling.
    const walker = document.createTreeWalker(
      element,
      viewport ? NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT : NodeFilter.SHOW_TEXT,
      (node) => {
        // Return to the loop at the limit, even if every node was skipped.
        if (++visited > maxNodes || !(node instanceof Element)) return NodeFilter.FILTER_ACCEPT;
        if (
          node.matches(`${hidden},${excluded},[role="textbox"]`) ||
          (node instanceof HTMLElement && node.isContentEditable) ||
          getComputedStyle(node).display === "none"
        )
          return NodeFilter.FILTER_REJECT;
        const rect = node.getBoundingClientRect();
        if (
          rect.width > 0 &&
          rect.height > 0 &&
          (rect.bottom <= 0 ||
            rect.top >= innerHeight ||
            rect.right <= 0 ||
            rect.left >= innerWidth)
        ) {
          clipped = true;
          return NodeFilter.FILTER_REJECT;
        }
        return node.matches("[aria-label],img[alt],[title]")
          ? NodeFilter.FILTER_ACCEPT
          : NodeFilter.FILTER_SKIP;
      },
    );
    let node = walker.nextNode();
    for (; node && result.length < maxLength && visited <= maxNodes; node = walker.nextNode()) {
      const badge = node instanceof Element ? node : null;
      const parent = badge ?? node.parentElement;
      if (
        !parent ||
        (parent instanceof HTMLElement && parent.isContentEditable) ||
        parent.closest(excluded) ||
        !visible(parent)
      )
        continue;
      const remaining = maxLength - result.length;
      const raw = badge
        ? badge.getAttribute("aria-label") ||
          (badge.tagName === "IMG" && badge.getAttribute("alt")) ||
          badge.getAttribute("title")
        : node.textContent;
      if (!raw || (badge && (raw.length > 80 || /[<>]/.test(raw)))) continue;
      const value = safeText(raw);
      if (!value) continue;
      const part = result ? ` ${value}` : value;
      clipped ||= part.length > remaining;
      result += part.slice(0, remaining);
    }
    return { text: safeText(result).slice(0, maxLength), truncated: clipped || node !== null };
  }

  function name(element: HTMLElement): string {
    const labelledBy = element.getAttribute("aria-labelledby");
    if (labelledBy) {
      const label = labelledBy
        .split(/\s+/)
        .slice(0, 32)
        .map((id) => document.getElementById(id))
        .map((item) => (item ? pageText(item, 160, 256).text : ""))
        .join(" ")
        .trim();
      if (label) return safeText(label).slice(0, 160);
    }
    const ariaLabel = element.getAttribute("aria-label")?.trim();
    if (ariaLabel) return safeText(ariaLabel).slice(0, 160);
    if (isEditor(element))
      return safeText(
        element.getAttribute("aria-placeholder") ??
          element.getAttribute("data-placeholder") ??
          element.getAttribute("title") ??
          "",
      ).slice(0, 160);
    if (
      element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement
    ) {
      const label = [...(element.labels ?? [])]
        .slice(0, 32)
        .map((item) => pageText(item, 160, 256).text)
        .join(" ")
        .trim();
      // A button input's value is its label. A field's value is what the person typed: never read.
      const caption =
        element instanceof HTMLInputElement && ["submit", "button", "reset"].includes(element.type)
          ? element.value
          : "";
      return safeText(
        label ||
          element.getAttribute("title") ||
          element.getAttribute("placeholder") ||
          caption ||
          "",
      ).slice(0, 160);
    }
    const text = pageText(element, 160, 256).text || element.getAttribute("title")?.trim();
    if (text) return safeText(text).slice(0, 160);
    // Navigation bars often put the accessible name on the icon, not on the link.
    const icon = element.querySelector('svg[aria-label],img[alt],[role="img"][aria-label]');
    if (!icon || icon.closest(interactive) !== element || !visible(icon)) return "";
    return safeText(icon.getAttribute("aria-label") || icon.getAttribute("alt") || "").slice(
      0,
      160,
    );
  }

  function destination(element: HTMLElement) {
    const anchor = element.closest("a[href]");
    const defaultTarget = document.querySelector("base")?.target || "";
    if (anchor instanceof HTMLAnchorElement)
      return { href: anchor.href, target: anchor.target || defaultTarget };
    const submitter =
      (element instanceof HTMLButtonElement && element.type === "submit") ||
      (element instanceof HTMLInputElement && ["submit", "image"].includes(element.type))
        ? element
        : undefined;
    const form = submitter?.form;
    if (submitter && form && form.method.toLowerCase() !== "dialog")
      return {
        href: submitter.hasAttribute("formaction") ? submitter.formAction : form.action,
        target: submitter.formTarget || form.target || defaultTarget,
      };
    return { href: null, target: "" };
  }

  function safeHref(href: string | null): string | null {
    if (href === null) return null;
    try {
      const url = new URL(href);
      if (url.protocol !== "http:" && url.protocol !== "https:") return null;
      url.username = "";
      url.password = "";
      url.search = "";
      url.hash = "";
      return url.href.length <= 2048 ? url.href : null;
    } catch {
      return null;
    }
  }

  /**
   * The root of a rich-text editor: a message box or a post composer (Lexical, Slate, Draft,
   * ProseMirror, Quill). Its words are the person's draft, so they are never read as its name.
   */
  function isEditor(element: HTMLElement): boolean {
    const editable =
      element.isContentEditable ||
      ["", "true", "plaintext-only"].includes(element.getAttribute("contenteditable") ?? "false");
    return (
      editable &&
      !element.parentElement?.isContentEditable &&
      element.getAttribute("aria-readonly") !== "true"
    );
  }

  function isList(element: HTMLElement): element is HTMLSelectElement {
    return element instanceof HTMLSelectElement && !element.multiple;
  }

  function isTextField(element: HTMLElement): element is HTMLInputElement | HTMLTextAreaElement {
    if (
      !(
        element instanceof HTMLTextAreaElement ||
        (element instanceof HTMLInputElement &&
          ["text", "email", "search", "tel", "url", "number"].includes(element.type))
      ) ||
      element.readOnly
    )
      return false;
    return !element.autocomplete
      .toLowerCase()
      .split(/\s+/)
      .some(
        (token) =>
          token === "one-time-code" ||
          token === "current-password" ||
          token === "new-password" ||
          token.startsWith("cc"),
      );
  }

  function describe(element: HTMLElement, ref: string): Control {
    const isInput = element instanceof HTMLInputElement;
    let role = element.getAttribute("role");
    if (!role) {
      role = "control";
      if (element.tagName === "A") role = "link";
      else if (
        element.tagName === "BUTTON" ||
        element.tagName === "SUMMARY" ||
        (isInput && ["submit", "button", "reset", "image"].includes(element.type))
      )
        role = "button";
      else if (isInput && ["checkbox", "radio"].includes(element.type)) role = element.type;
      else if (element instanceof HTMLSelectElement) role = "combobox";
      else if (isInput || element instanceof HTMLTextAreaElement || isEditor(element))
        role = "textbox";
    }
    let kind: Control["kind"] = "other";
    if (isInput && element.type === "password" && !element.readOnly) kind = "password";
    // A list takes the text of the option to choose.
    else if (isTextField(element) || isEditor(element) || isList(element)) kind = "text";
    else if (CLICK_ROLES.includes(role)) kind = "click";
    return Object.freeze({
      ref,
      role: safeText(role).slice(0, 80),
      name: name(element),
      kind,
      href: safeHref(destination(element).href),
    });
  }

  function sameControl(element: HTMLElement, registered: RegisteredControl): boolean {
    const current = destination(element);
    return (
      current.href === registered.href &&
      current.target === registered.target &&
      JSON.stringify(describe(element, registered.summary.ref)) ===
        JSON.stringify(registered.summary)
    );
  }

  const CLICK_ROLES = [
    "button",
    "link",
    "checkbox",
    "radio",
    "switch",
    "tab",
    "menuitem",
    "menuitemcheckbox",
    "menuitemradio",
    "option",
    "treeitem",
    "combobox",
  ];
  // TabRunner's reach: every role a person can press or type in, and old onclick handlers.
  const interactive = `a[href],button,input,select,textarea,summary,[onclick],${[
    ...CLICK_ROLES,
    "searchbox",
    "textbox",
    "slider",
    "spinbutton",
  ]
    .map((role) => `[role="${role}"]`)
    .join(",")}`;
  function ownsPoint(element: HTMLElement, hit: EventTarget | null): boolean {
    if (!(hit instanceof Element) || !element.contains(hit)) return false;
    const nested = hit.closest(interactive);
    return !nested || nested === element || !element.contains(nested);
  }

  if (request.kind === "snapshot") {
    if (request.run && window.__enarroPressedControls?.run !== request.run)
      delete window.__enarroPressedControls;
    const press = window.__enarroPress;
    if (press && press.control.summary.ref === request.checkPress) {
      const original = press.control.element.deref();
      // A relabeled button is still the same element. Leave its text visible, but
      // never mint another actionable ref for that node during this run.
      if (original && request.run) {
        window.__enarroPressedControls ??= { run: request.run, elements: new WeakSet() };
        window.__enarroPressedControls.elements.add(original);
      }
    } else delete window.__enarroPress;
    window.__enarroRefs?.move?.listener.abort();
    const registry = { url: location.href, controls: new Map<string, RegisteredControl>() };
    window.__enarroRefs = registry;
    // ponytail: only the top document. The agent reaches frames and shadow roots with a script.
    const candidates = document.querySelectorAll<HTMLElement>(
      `${interactive},[tabindex],[contenteditable]:not([contenteditable="false"])`,
    );
    const found: { element: HTMLElement; onScreen: boolean }[] = [];
    let truncated = candidates.length > 4096;
    for (const element of [...candidates].slice(0, 4096)) {
      if (!(element instanceof HTMLElement) || !visible(element)) continue;
      if (request.run && window.__enarroPressedControls?.elements.has(element)) continue;
      if (element instanceof HTMLInputElement && element.type === "hidden") continue;
      const rect = element.getBoundingClientRect();
      const onScreen =
        rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth;
      found.push({ element, onScreen });
    }
    // What is on screen comes first, so a long feed never pushes the visible controls out.
    const kept = new Set(
      [...found.filter((item) => item.onScreen), ...found.filter((item) => !item.onScreen)]
        .slice(0, 256)
        .map((item) => item.element),
    );
    if (kept.size < found.length) truncated = true;
    const controls: Control[] = [];
    for (const { element } of found) {
      if (!kept.has(element)) continue;
      const ref = crypto.randomUUID();
      const summary = describe(element, ref);
      registry.controls.set(ref, {
        element: new WeakRef(element),
        summary,
        ...destination(element),
      });
      controls.push(summary);
    }
    const url = new URL(location.href);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    const text = pageText(document.documentElement, 8000, 10_000, true);
    return {
      kind: "snapshot",
      url: url.href,
      controls,
      truncated,
      text: text.text,
      textTruncated: text.truncated,
    };
  }

  if (request.kind === "scroll") {
    window.__enarroRefs?.move?.listener.abort();
    delete window.__enarroRefs;
    const sign = request.direction === "up" ? -1 : 1;
    function moves(target: Element): boolean {
      const before = target.scrollTop;
      target.scrollBy({
        top: Math.max(1, Math.floor(target.clientHeight * 0.8)) * sign,
        behavior: "instant",
      });
      return target.scrollTop !== before;
    }
    // Nothing covers it, so a list behind an open dialog stays where it is.
    function onTop(element: Element): boolean {
      const rect = element.getBoundingClientRect();
      const x = (Math.max(0, rect.left) + Math.min(innerWidth, rect.right)) / 2;
      const y = (Math.max(0, rect.top) + Math.min(innerHeight, rect.bottom)) / 2;
      return element.contains(document.elementFromPoint(x, y));
    }
    const root = document.scrollingElement ?? document.documentElement;
    if (moves(root)) return { kind: "scrolled" };
    // Chat and mail apps keep the page still and scroll a column inside it. Take the largest one
    // that can still go this way: down reaches the list when the open chat is at its last message.
    // ponytail: size picks the column. If the agent needs a smaller one, let scroll take a ref in it.
    const columns = [...document.querySelectorAll("*")]
      .filter(
        (element) =>
          element !== root &&
          element.clientHeight >= 120 &&
          element.scrollHeight > element.clientHeight &&
          !element.matches("input,textarea,select") &&
          ["auto", "scroll"].includes(getComputedStyle(element).overflowY) &&
          visible(element) &&
          onTop(element),
      )
      .toSorted((a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight);
    return { kind: columns.some(moves) ? "scrolled" : "scroll-end" };
  }

  const ref = request.ref;
  const registry = window.__enarroRefs;
  const registered = registry?.controls.get(ref);
  if (request.kind !== "point" || request.consume) {
    registry?.move?.listener.abort();
    delete window.__enarroRefs;
  }
  const element = registered?.element.deref();
  const direct = request.kind === "point" && request.direct === true;
  // Sites rewrite the query or hash as you scroll. A direct click only needs the same page.
  const samePage =
    registry?.url === location.href ||
    (direct && registry !== undefined && new URL(registry.url).pathname === location.pathname);
  if (!registered || !element || !samePage || !visible(element)) return { kind: "stale" };

  function unchanged(): boolean {
    if (
      !registered ||
      !element ||
      !visible(element) ||
      location.origin !== request.origin ||
      registry?.url !== location.href
    )
      return false;
    return sameControl(element, registered);
  }

  // Centering a visible button can rerender a feed. Never scroll between move, press and release.
  if (request.kind !== "point" || request.watchMove || direct) {
    const rect = element.getBoundingClientRect();
    const x = Math.floor((rect.left + rect.right) / 2);
    const y = Math.floor((rect.top + rect.bottom) / 2);
    if (request.kind !== "point" || !element.contains(document.elementFromPoint(x, y)))
      element.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
  }
  // A hover can relabel a control (Following, Unfollow). A direct click needs the same element only.
  if (!(direct ? visible(element) : unchanged())) return { kind: "stale" };

  // Any listed control takes a click: a message box to focus it, a row with only a tabindex.
  if (request.kind === "point") {
    if (registered.href !== null) {
      try {
        const url = new URL(registered.href);
        if (
          (url.protocol !== "http:" && url.protocol !== "https:") ||
          !request.allowedOrigins.includes(url.origin) ||
          url.username ||
          url.password ||
          // A new tab on an approved site is followed by the executor. Named frames are not.
          !["", "_self", "_blank"].includes(registered.target.toLowerCase())
        )
          return { kind: "blocked" };
      } catch {
        return { kind: "blocked" };
      }
    }
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(innerWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(innerHeight, rect.bottom);
    if (right <= left || bottom <= top) return { kind: "blocked" };
    if (direct) {
      // TabRunner's click: a spot the control owns, so a button nested in a card is not pressed
      // instead, else its center anyway.
      const at = (across: number, down: number) => ({
        x: Math.floor(left + (right - left) * across),
        y: Math.floor(top + (bottom - top) * down),
      });
      const center = at(0.5, 0.5);
      const spots = [center, at(0.25, 0.5), at(0.75, 0.5), at(0.5, 0.25), at(0.5, 0.75)];
      const spot =
        spots.find(({ x, y }) => ownsPoint(element, document.elementFromPoint(x, y))) ?? center;
      return { kind: "point", ...spot };
    }
    // Hover and :active can move the center. Test where the pointer IS, not a new center.
    const x = request.at?.x ?? Math.floor((left + right) / 2);
    const y = request.at?.y ?? Math.floor((top + bottom) / 2);
    if (x < left || x >= right || y < top || y >= bottom) return { kind: "moved" };
    if (!ownsPoint(element, document.elementFromPoint(x, y))) return { kind: "covered" };
    if (!unchanged()) return { kind: "stale" };
    if (request.consume && request.at && window.__enarroPress?.control !== registered)
      return { kind: "no-press" };
    const previous = registry.move;
    if (previous && !previous.seen) return { kind: "no-move" };
    if (previous && !request.consume && request.at) {
      window.addEventListener(
        "pointerdown",
        (event) => {
          if (
            event.isTrusted &&
            event.button === 0 &&
            event.clientX === x &&
            event.clientY === y &&
            ownsPoint(element, event.target)
          ) {
            window.__enarroPress = { control: registered };
          }
        },
        { capture: true, once: true, signal: previous.listener.signal },
      );
    }
    if (request.watchMove) {
      previous?.listener.abort();
      delete window.__enarroPress;
      const move = { seen: false, listener: new AbortController() };
      registry.move = move;
      // Check delivery before pressing. The page can still stop a trusted event from reaching us.
      window.addEventListener(
        "pointermove",
        (event) => {
          if (event.isTrusted && event.buttons === 0 && event.clientX === x && event.clientY === y)
            move.seen = true;
        },
        { capture: true, signal: move.listener.signal },
      );
    }
    return { kind: "point", x, y };
  }

  /** Sets a field's value the way typing does, so the page's own listeners see it. */
  function write(field: HTMLInputElement | HTMLTextAreaElement, value: string): boolean {
    const prototype =
      field instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (!descriptor?.set) return false;
    descriptor.set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
    field.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  /** The password fields of a field's form, or of the page when the field has no form. */
  /**
   * Types into a rich-text editor the way its own code expects: select what it holds, then insert
   * the text as one edit. Setting textContent bypasses the editor's model, which then undoes the
   * change or sends nothing. Lexical draws the new text a moment later, so the answer is the
   * browser's own: whether the insert was taken. The draft never leaves the page.
   */
  function replaceText(editor: HTMLElement, text: string): boolean {
    const selection = window.getSelection();
    if (!selection) return false;
    const range = document.createRange();
    range.selectNodeContents(editor);
    selection.removeAllRanges();
    selection.addRange(range);
    // Deprecated, but still the one insertion Lexical, Slate, Draft and Quill treat as typing.
    // oxlint-disable-next-line typescript/no-deprecated -- no standard API replaces it for editors.
    return document.execCommand("insertText", false, text);
  }

  function passwordsBeside(field: HTMLInputElement | HTMLTextAreaElement): HTMLInputElement[] {
    return [...(field.form ?? document).querySelectorAll("input")].filter(
      (input) => input.type === "password",
    );
  }

  /** Where a sign-in form takes the account: the field marked for it, else the last one before. */
  function accountField(password: HTMLInputElement): HTMLInputElement | null {
    const fields = [...(password.form ?? document).querySelectorAll("input")].filter(
      (input) =>
        ["text", "email", "tel"].includes(input.type) &&
        !input.readOnly &&
        !input.disabled &&
        visible(input),
    );
    return (
      fields.find(
        (input) => input.type === "email" || /\b(username|email)\b/.test(input.autocomplete),
      ) ??
      fields
        .filter(
          (input) => input.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING,
        )
        .at(-1) ??
      null
    );
  }

  const password =
    registered.summary.kind === "password" &&
    element instanceof HTMLInputElement &&
    element.type === "password" &&
    !element.readOnly
      ? element
      : null;
  if (request.kind === "password-filled") {
    if (!password) return { kind: "blocked" };
    return { kind: password.value ? "filled" : "empty" };
  }
  const plainText =
    request.kind === "text" && registered.summary.kind === "text" && isTextField(element)
      ? element
      : null;
  const editor =
    request.kind === "text" && registered.summary.kind === "text" && isEditor(element)
      ? element
      : null;
  if (request.kind === "text" && registered.summary.kind === "text" && isList(element)) {
    // TabRunner's choice: the option whose label or value is the text, then the events a
    // person's choice fires.
    const { text } = request;
    element.focus();
    if (!unchanged()) return { kind: "stale" };
    const wanted = text.trim().toLowerCase();
    const option = [...element.options].find(
      (item) =>
        !item.disabled && (item.value === text || item.label.trim().toLowerCase() === wanted),
    );
    if (!option) return { kind: "blocked" };
    element.value = option.value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    return { kind: "filled" };
  }
  const field = request.kind === "password" ? password : plainText;
  const target = field ?? editor;
  if (!target) return { kind: "blocked" };
  target.focus();
  if (!unchanged()) return { kind: "stale" };
  const value = request.kind === "password" ? request.secret : request.text;
  if (typeof value !== "string" || value.length > 10_000) return { kind: "blocked" };
  if (editor) return replaceText(editor, value) ? { kind: "filled" } : { kind: "blocked" };
  if (!field) return { kind: "blocked" };
  if (request.kind === "password" && password) {
    const account = request.account ? accountField(password) : null;
    if (account && request.account && account.value !== request.account)
      write(account, request.account);
    if (!write(password, value)) return { kind: "blocked" };
    (window.__enarroPasswords ??= new WeakSet()).add(password);
    return { kind: "filled" };
  }
  // A password the browser filled belongs to the account it filled. Typing another account must
  // not send it, so it is cleared; the same account keeps it. One Enarro filled stays. Only a field
  // beside such a password is compared: ordinary text is never read.
  const browserFilled = passwordsBeside(field).filter(
    (other) => other.value && !window.__enarroPasswords?.has(other),
  );
  if (browserFilled.length && field.value !== value)
    for (const other of browserFilled) write(other, "");
  return write(field, value) ? { kind: "filled" } : { kind: "blocked" };
}
