/**
 * Bundles the MCP daemon into one self-contained Bun file for GitHub Releases:
 * `dist/enarro-<version>-mcp.js`. The published npm package (`enarro-mcp`) builds
 * the same entrypoint in `apps/mcp`'s own `prepack` script.
 *
 *   bun run bridge:bundle
 */
import { fileURLToPath } from "node:url";
import { $ } from "bun";
import { z } from "zod";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));

const pkgRaw: unknown = await Bun.file("apps/extension/package.json").json();
const pkg = z.object({ version: z.string() }).parse(pkgRaw);
const out = `dist/enarro-${pkg.version}-mcp.js`;
await $`${process.execPath} build --target=bun apps/mcp/src/index.ts --outfile ${out}`;
console.log(`Built ${out}`);
