// The landing film. Every CSS animation inside the frame is paused, and one playhead sets their
// currentTime, so play, pause, the scrubber and the chapter buttons all show the exact frame.
// Without this script the stage rests on its last frame and the chapters read as a list.

const film = document.querySelector<HTMLElement>("[data-film]");
if (film) start(film);

function start(film: HTMLElement): void {
  // The frame holds the stage and the tint layers behind it, which are seeked with it.
  const frame = film.querySelector<HTMLElement>(".film-frame");
  const stage = film.querySelector<HTMLElement>(".stage");
  const dock = stage?.querySelector<HTMLElement>(".dock") ?? stage;
  const controls = film.querySelector<HTMLElement>(".film-controls");
  const toggle = film.querySelector<HTMLButtonElement>(".film-toggle");
  const toggleLabel = film.querySelector<HTMLElement>(".film-toggle-label");
  const scrubber = film.querySelector<HTMLInputElement>(".film-scrubber");
  const chapters = [...film.querySelectorAll<HTMLElement>(".chapter")];
  if (
    !frame ||
    !stage ||
    !dock ||
    !controls ||
    !toggle ||
    !toggleLabel ||
    !scrubber ||
    !chapters.length
  )
    return;

  const total = Number(film.dataset.duration);
  const starts = chapters.map((chapter) => Number(chapter.dataset.start));
  const stills = chapters.map((chapter) => chapter.dataset.still);
  const titles = chapters.map(
    (chapter) => chapter.querySelector("h3 > span:last-child")?.textContent ?? "",
  );
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  // The reduced-motion slideshow shows each chapter's finished frame for this long.
  const slideMs = 3500;
  const chapterAt = (time: number) => starts.findLastIndex((start) => time >= start);
  // A chapter's finished frame is its data-still, or its last millisecond.
  const finished = (index: number) => Number(stills[index] ?? (starts[index + 1] ?? total) - 1);

  // Reading the list forces a style pass, so it is read once and again only when media rules
  // may swap an animation (resize, reduced motion). An animation that has finished and has no
  // fill is left out of the list, so every one goes back to 0 before it is read again.
  let animations = frame.getAnimations({ subtree: true });
  const refresh = () => {
    for (const animation of animations) animation.currentTime = 0;
    animations = frame.getAnimations({ subtree: true });
    paint();
  };
  let time = reduced.matches ? finished(0) : 0;
  let wanted = !reduced.matches;
  let visible = false;
  let frameId = 0;
  let last = 0;
  let held = 0;
  const running = () => wanted && visible && !document.hidden;

  const buttons = chapters.map((chapter, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "chapter-button";
    const title = chapter.querySelector("h3");
    if (title) {
      button.append(...title.childNodes);
      title.append(button);
    }
    button.addEventListener("click", () => {
      jump(index);
      history.replaceState(null, "", `#${chapter.id}`);
      if (!visible) showPanel(index);
    });
    return button;
  });

  const paint = (): void => {
    // Reduced motion shows only finished chapter frames, whether it plays, a button jumps or the
    // scrubber is dragged, so no frame is caught halfway through a move.
    const shown = reduced.matches ? finished(chapterAt(time)) : time;
    for (const animation of animations) animation.currentTime = shown;
    const index = chapterAt(time);
    const ended = time >= total;
    film.dataset.state = ended ? "ended" : wanted ? "playing" : "paused";
    toggleLabel.textContent =
      (ended ? toggle.dataset.again : wanted ? toggle.dataset.pause : toggle.dataset.play) ?? "";
    scrubber.value = String(Math.round(time));
    scrubber.setAttribute(
      "aria-valuetext",
      (scrubber.dataset.valueText ?? "")
        .replace("{n}", String(index + 1))
        .replace("{title}", titles[index] ?? ""),
    );
    chapters.forEach((chapter, i) => chapter.classList.toggle("is-current", i === index));
    buttons.forEach((button, i) => {
      if (i === index) button.setAttribute("aria-current", "step");
      else button.removeAttribute("aria-current");
    });
  };

  const tick = (now: number): void => {
    frameId = 0;
    if (!running()) return;
    if (last) {
      // A stalled page (a busy laptop, a long script) resumes where it was instead of skipping
      // ahead by the whole stall, so no chapter is lost and the film does not end early.
      const elapsed = Math.min(now - last, 100);
      if (!reduced.matches) time = Math.min(total, time + elapsed);
      else {
        // One finished chapter frame every slideMs, whatever the chapter's own length.
        held += elapsed;
        if (held >= slideMs) {
          held = 0;
          const next = chapterAt(time) + 1;
          time = next < starts.length ? finished(next) : total;
        }
      }
    }
    last = now;
    if (time >= total) wanted = false;
    paint();
    if (running()) frameId = requestAnimationFrame(tick);
  };

  const update = (): void => {
    if (!running()) last = 0;
    else if (!frameId) frameId = requestAnimationFrame(tick);
    paint();
  };

  const jump = (index: number): void => {
    time = reduced.matches ? finished(index) : (starts[index] ?? 0);
    wanted = !reduced.matches;
    held = 0;
    update();
  };

  // Bring the picture back into view. The film waits for its panel to be on screen, so a button
  // that starts or moves it while the picture is off screen (a phone, with the controls under a
  // stage taller than the screen) would change the label and nothing else. Where the stage is
  // taller than the screen, the panel's bottom edge goes to the bottom of the screen: the story is
  // told there. The sign-in chapter is the page at the top of the stage instead.
  const showPanel = (index: number, behavior?: ScrollBehavior): void => {
    const how = behavior ?? (reduced.matches ? "instant" : "smooth");
    if (stage.offsetHeight > innerHeight && chapters[index]?.id !== "take-over")
      dock.scrollIntoView({ block: "end", behavior: how });
    else stage.scrollIntoView({ block: "start", behavior: how });
  };

  const followHash = (behavior: ScrollBehavior): void => {
    const index = chapters.findIndex((chapter) => `#${chapter.id}` === location.hash);
    if (index < 0) return;
    jump(index);
    showPanel(index, behavior);
  };

  const togglePlay = (): void => {
    if (time >= total) {
      time = reduced.matches ? finished(0) : 0;
      wanted = true;
    } else wanted = !wanted;
    held = 0;
    update();
    if (wanted && !visible) showPanel(chapterAt(time));
  };

  toggle.addEventListener("click", togglePlay);
  // A tap on the picture plays and pauses too. The button stays the accessible control, and a
  // click that ends a text selection is not a tap.
  stage.addEventListener("click", () => {
    if (getSelection()?.isCollapsed === false) return;
    togglePlay();
  });
  scrubber.addEventListener("input", () => {
    time = Number(scrubber.value);
    held = 0;
    update();
  });
  // When the thumb is let go, show the frame it chose. Not while it moves: the page would scroll
  // under the finger.
  scrubber.addEventListener("change", () => {
    if (!visible) showPanel(chapterAt(time));
  });
  reduced.addEventListener("change", () => {
    if (reduced.matches) wanted = false;
    refresh();
    update();
  });
  document.addEventListener("visibilitychange", update);
  addEventListener("hashchange", () => followHash("smooth"));
  addEventListener("resize", refresh);
  // The panel carries the story: the prompt, the question and the plan are typed there. So the film
  // starts only when the whole panel is on screen (the composer is its lowest part, on a phone it
  // scrolls in last), and keeps playing until half of it has gone. A panel taller than the screen
  // (a phone held sideways) plays while half the screen shows it. The 21 steps include 0.5 and 0.95.
  new IntersectionObserver(
    ([entry]) => {
      if (!entry) return;
      visible =
        entry.boundingClientRect.height > innerHeight
          ? entry.intersectionRect.height >= innerHeight / 2
          : entry.intersectionRatio >= (visible ? 0.5 : 0.95);
      update();
    },
    { threshold: Array.from({ length: 21 }, (_, step) => step / 20) },
  ).observe(dock);

  film.classList.add("is-film");
  controls.hidden = false;
  followHash("instant");
  paint();
}
