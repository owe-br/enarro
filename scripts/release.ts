/**
 * One-command release for the Chrome extension, MCP server and plugin:
 * gates -> version bump -> build artifacts -> commit -> tag.
 *
 *   bun run release patch   # 0.1.2 -> 0.1.3
 *   bun run release minor   # 0.1.2 -> 0.2.0
 *   bun run release major   # 0.1.2 -> 1.0.0
 *
 * `apps/extension/package.json` is the single source of truth: the git tag
 * (`ext-v<version>`), extension zip (`apps/extension/dist/enarro-<version>-chrome.zip`),
 * standalone MCP bundle (`dist/enarro-<version>-mcp.js`), npm package (`enarro-mcp`),
 * MCP Registry manifest and plugin launchers all move together. Never pushes: pushing stays
 * explicit. The pushed tag starts release-extension.yml, which publishes everything.
 * Run `bun run release --check` to verify the version helpers without changing files.
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { $ } from "bun";
import { z } from "zod";

const USAGE = "Usage: bun run release <patch|minor|major>";
const VERSION_FILE = "apps/extension/package.json";
const LOCKFILE = "bun.lock";

/** Files whose `"version"` field must stay in lockstep with the extension. */
const FOLLOWERS = [
  "apps/mcp/package.json",
  "apps/mcp/server.json",
  "plugin/.claude-plugin/plugin.json",
  "plugin/plugin.json",
] as const;

/** Plugin launchers pinning the exact `enarro-mcp@<version>` npm release. */
const PINNED = ["plugin/.mcp.json", "plugin/mcp.json"] as const;

/** All JSON files rewritten by a bump. */
const JSON_FILES = [VERSION_FILE, ...FOLLOWERS, ...PINNED] as const;

/** Every tracked file changed by a release commit. */
const BUMPED = [...JSON_FILES, LOCKFILE] as const;

type Bump = "patch" | "minor" | "major";

function nextVersion(version: string, bump: Bump): string {
  const parts = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.exec(version);
  if (!parts) throw new Error(`Version "${version}" is not x.y.z. Fix ${VERSION_FILE} by hand.`);
  const [major, minor, patch] = [Number(parts[1]), Number(parts[2]), Number(parts[3])];
  const next =
    bump === "major"
      ? [major + 1, 0, 0]
      : bump === "minor"
        ? [major, minor + 1, 0]
        : [major, minor, patch + 1];
  if ([major, minor, patch, ...next].some((part) => part > 65535))
    throw new Error("Chrome version parts cannot exceed 65535. Choose another bump level.");
  return next.join(".");
}

/** Replace every matching `"version": "<from>"` entry while keeping file formatting intact. */
function replaceVersionField(text: string, from: string, to: string): string {
  const target = `"version": "${from}"`;
  if (!text.includes(target)) throw new Error(`Expected ${target} to replace with ${to}.`);
  return text.replaceAll(target, `"version": "${to}"`);
}

/** Replace every pinned `enarro-mcp@<from>` launcher argument while keeping formatting intact. */
function replacePinnedLauncher(text: string, from: string, to: string): string {
  const target = `enarro-mcp@${from}`;
  if (!text.includes(target)) throw new Error(`Expected ${target} to replace with ${to}.`);
  return text.replaceAll(target, `enarro-mcp@${to}`);
}

function fail(...lines: string[]): never {
  for (const line of lines) console.error(line);
  process.exit(1);
}

async function main(): Promise<void> {
  const bump = process.argv[2];
  if (bump === "--check") {
    assert.equal(nextVersion("0.1.0", "patch"), "0.1.1");
    assert.equal(nextVersion("0.1.9", "minor"), "0.2.0");
    assert.equal(nextVersion("0.9.9", "major"), "1.0.0");
    assert.throws(() => nextVersion("01.2.3", "patch"));
    assert.throws(() => nextVersion("1.2.65535", "patch"));
    assert.equal(
      replaceVersionField(
        '{\n  "version": "0.1.2",\n  "packages": [{ "version": "0.1.2" }]\n}\n',
        "0.1.2",
        "0.1.3",
      ),
      '{\n  "version": "0.1.3",\n  "packages": [{ "version": "0.1.3" }]\n}\n',
    );
    assert.throws(() => replaceVersionField("{}", "0.1.2", "0.1.3"));
    assert.equal(
      replacePinnedLauncher('{ "args": ["enarro-mcp@0.1.2"] }\n', "0.1.2", "0.1.3"),
      '{ "args": ["enarro-mcp@0.1.3"] }\n',
    );
    assert.throws(() =>
      replacePinnedLauncher('{ "args": ["enarro-mcp@latest"] }', "0.1.2", "0.1.3"),
    );
    console.log("Release version checks passed. No files or Git refs changed.");
    return;
  }

  if ((bump !== "patch" && bump !== "minor" && bump !== "major") || process.argv.length !== 3)
    fail(
      bump
        ? `Unknown bump "${bump}". Expected patch, minor or major.`
        : "Missing bump level. Expected patch, minor or major.",
      USAGE,
    );

  process.chdir(fileURLToPath(new URL("..", import.meta.url)));
  const bun = process.execPath;

  const status = (await $`git status --porcelain`.quiet()).stdout.toString().trim();
  if (status)
    fail(
      "The working tree has changes. Commit your work before releasing:",
      status,
      `If only ${BUMPED.join(", ")} changed, unwind an interrupted release with:`,
      `  git restore --staged --worktree ${BUMPED.join(" ")}`,
    );

  await $`git fetch -q origin main --tags`;
  if ((await $`git merge-base --is-ancestor origin/main HEAD`.quiet().nothrow()).exitCode !== 0)
    fail("This branch is behind origin/main. Rebase or pull main, then release again.");

  const pkgRaw: unknown = await Bun.file(VERSION_FILE).json();
  const pkg = z.object({ version: z.string() }).parse(pkgRaw);
  const current = pkg.version;
  const next = nextVersion(current, bump);
  const tag = `ext-v${next}`;

  if ((await $`git rev-parse -q --verify ${`refs/tags/${tag}`}`.quiet().nothrow()).exitCode === 0)
    fail(
      `Tag ${tag} already exists. Nothing was changed.`,
      `If it is stale locally: git tag -d ${tag}, then re-run. Otherwise release a level up.`,
    );

  // Verify every follower and pinned launcher agrees with apps/extension/package.json before writing.
  const versionText = await Bun.file(VERSION_FILE).text();
  const followerEntries = await Promise.all(
    FOLLOWERS.map(async (file) => ({ file, text: await Bun.file(file).text() })),
  );
  const pinnedEntries = await Promise.all(
    PINNED.map(async (file) => ({ file, text: await Bun.file(file).text() })),
  );
  const versionNeedle = `"version": "${current}"`;
  const pinNeedle = `enarro-mcp@${current}`;
  const drifted = [
    ...followerEntries.filter(({ text }) => !text.includes(versionNeedle)),
    ...pinnedEntries.filter(({ text }) => !text.includes(pinNeedle)),
  ].map(({ file }) => file);
  if (drifted.length > 0)
    fail(
      `These files are not at ${current} like ${VERSION_FILE}: ${drifted.join(", ")}. Nothing was changed.`,
      "Align their versions by hand, commit, then re-run.",
    );

  // Explicit release gates for the extension, MCP package and tooling. Tests remain manual.
  const gates = [
    [
      bun,
      "x",
      "turbo",
      "run",
      "lint",
      "typecheck",
      "--filter=./apps/extension",
      "--filter=./apps/mcp",
    ],
    [bun, "run", "lint:tooling"],
    [bun, "run", "typecheck:tooling"],
    [bun, "run", "i18n:check"],
    [bun, "run", "icons:check"],
    [bun, "run", "check:contrast"],
    [bun, "x", "oxfmt", "--check", ...JSON_FILES],
  ];
  for (const gate of gates) {
    console.log(`Gate: ${gate.slice(1).join(" ")}`);
    if ((await $`${gate}`.nothrow()).exitCode !== 0)
      fail("A gate failed. Release aborted, nothing was changed.");
  }
  if ((await $`git status --porcelain`.quiet()).stdout.toString().trim())
    fail("The working tree changed during the gates. Commit that work, then release again.");

  // Write the version bump to all followers, pinned launchers and lockfile.
  await Bun.write(VERSION_FILE, replaceVersionField(versionText, current, next));
  for (const { file, text } of followerEntries)
    await Bun.write(file, replaceVersionField(text, current, next));
  for (const { file, text } of pinnedEntries)
    await Bun.write(file, replacePinnedLauncher(text, current, next));

  const archive = `apps/extension/dist/enarro-${next}-chrome.zip`;
  const daemonBundle = `dist/enarro-${next}-mcp.js`;

  try {
    await $`${bun} install --lockfile-only --ignore-scripts`.quiet();
    // Build artifacts before committing or tagging so a failed build never creates a tag.
    await $`${bun} run ext:pack`;
    const manifestRaw: unknown = await Bun.file(
      "apps/extension/dist/chrome-mv3/manifest.json",
    ).json();
    const manifest = z.object({ version: z.literal(next) }).safeParse(manifestRaw);
    if (!manifest.success) throw new Error("The built extension manifest has a different version.");
    if (!(await Bun.file(archive).exists())) throw new Error(`Missing archive ${archive}.`);

    await $`${bun} run bridge:bundle`;
    if (!(await Bun.file(daemonBundle).exists()))
      throw new Error(`Missing daemon bundle ${daemonBundle}.`);
  } catch (error) {
    fail(
      `Release ${next} could not be packaged: ${error instanceof Error ? error.message : String(error)}`,
      "No commit or tag was created. Fix the build and retry, or unwind the bump:",
      `  git restore --staged --worktree ${BUMPED.join(" ")}`,
    );
  }

  const allowed = new Set<string>(BUMPED);
  const changed = (await $`git diff --name-only HEAD`.quiet()).stdout
    .toString()
    .trim()
    .split("\n")
    .filter(Boolean);
  const unexpected = changed.filter((file) => !allowed.has(file));
  if (unexpected.length > 0)
    fail(
      `Unexpected files changed while packaging: ${unexpected.join(", ")}.`,
      "Nothing was committed or tagged. Review them before releasing.",
    );

  try {
    await $`git add -- ${BUMPED}`;
    await $`git commit -m ${`chore(extension): release ${next}`} -m ${"Keep the extension, MCP package and plugin on one version so every install path starts the matching daemon."}`;
  } catch {
    fail(
      `Commit failed. The ${next} bump is written to ${BUMPED.join(", ")} but not committed.`,
      `Unwind: git restore --staged --worktree ${BUMPED.join(" ")}`,
    );
  }

  try {
    await $`git tag -a ${tag} -m ${tag}`;
  } catch {
    fail(
      `Tag ${tag} failed, but its release commit exists. Do NOT re-run release: it bumps again.`,
      `Finish: git tag -a ${tag} -m ${tag}   or unwind: git reset --hard HEAD~1`,
    );
  }

  console.log(`\nReleased ${next}`);
  console.log(`  artifact  ${archive}`);
  console.log(`  artifact  ${daemonBundle}`);
  console.log(`  tag       ${tag}`);
  console.log(
    "  publish   git push --atomic --follow-tags origin main (GitHub publishes the release, npm, the MCP Registry and the plugin)",
  );
}

if (import.meta.main) await main();
