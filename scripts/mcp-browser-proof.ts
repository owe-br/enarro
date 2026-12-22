import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream, existsSync } from "node:fs";
import { lstat, readFile, readdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { finished } from "node:stream/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { EXTENSION_ID, MCP_DEFAULT_PORT } from "@enarro/shared";
import type { Page } from "puppeteer-core";
import { z } from "zod";
import { BrokerMetadataSchema, metadataPath, privateDirectory } from "../apps/mcp/src/runtime.ts";

const ArtifactSchema = z.object({
  path: z.string(),
  bytes: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mimeType: z.enum(["video/mp4", "video/webm"]),
});
const ToolBodySchema = z
  .object({
    state: z.string(),
    requestId: z.uuid().optional(),
    runId: z.uuid().optional(),
    recordingId: z.uuid().optional(),
    exportAllowed: z.boolean().optional(),
    exportState: z.string().optional(),
    artifact: ArtifactSchema.optional(),
  })
  .loose();
const HealthSchema = z
  .object({
    connected: z.boolean(),
    port: z.number().int(),
    extension: z.object({ id: z.string(), version: z.string() }).nullable(),
    expectedExtensionId: z.string(),
  })
  .loose();

/** Real stdio proxy, shared local broker and native browser bridge. No fake extension. */
export async function startMcpBrowserProof(cache: string) {
  await privateDirectory(cache);
  const stateDir = resolve(cache, "mcp");
  const outputDirectory = resolve(stateDir, "recordings");
  const probe = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("port probe"),
  });
  const port = probe.port;
  await probe.stop(true);
  assert(port && port !== MCP_DEFAULT_PORT);
  const metaFile = metadataPath({ stateDir, port });
  const logPath = resolve(cache, "mcp-stdio.log");
  const log = createWriteStream(logPath, { flags: "wx", mode: 0o600 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [
      resolve(import.meta.dirname, "../apps/mcp/src/index.ts"),
      "--extension-id",
      EXTENSION_ID,
      "--port",
      String(port),
      "--state-dir",
      stateDir,
    ],
    env: { ...process.env, ENARRO_MCP_IDLE_MS: "500" },
    cwd: resolve(import.meta.dirname, "../apps/mcp"),
    stderr: "pipe",
  });
  transport.stderr?.pipe(log, { end: false });
  const client = new Client({ name: "enarro-controlled-browser-proof", version: "0.1.2" });
  const outputs: { name: string; result: unknown }[] = [];
  let brokerToken = "";
  let closed = false;
  /** Every video saved so far: the folder holds these and nothing else. */
  const saved = new Set<string>();

  function assertNoSecrets(value: unknown): void {
    assert(brokerToken, "Read the private broker metadata before checking payloads");
    assert(
      !JSON.stringify(value).includes(brokerToken),
      "The MCP broker token escaped private state",
    );
  }
  async function close(): Promise<void> {
    if (closed) return;
    closed = true;
    try {
      await client.close();
    } finally {
      try {
        await transport.close();
      } finally {
        log.end();
        await finished(log);
      }
    }
    if (brokerToken) {
      assertNoSecrets(await readFile(logPath, "utf8"));
      assertNoSecrets(outputs);
    }
    await writeFile(resolve(cache, "mcp-tools.json"), JSON.stringify(outputs, null, 2), {
      mode: 0o600,
    });
    const deadline = Date.now() + 5_000;
    while (existsSync(metaFile) && Date.now() < deadline) await Bun.sleep(25);
    assert(!existsSync(metaFile), "The MCP broker left its metadata file behind");
  }
  try {
    await client.connect(transport);
    // The proxy answers initialize before it has found or started the bridge. Listing the tools
    // waits for that, so the bridge's private files exist after it.
    const tools = await client.listTools();
    assert.equal((await lstat(metaFile)).mode & 0o777, 0o600);
    assert.equal((await lstat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await lstat(outputDirectory)).mode & 0o777, 0o700);
    const meta = BrokerMetadataSchema.parse(JSON.parse(await readFile(metaFile, "utf8")));
    brokerToken = meta.token;
    assert.equal(meta.port, port);
    assert.equal(meta.extensionId, EXTENSION_ID);
    assertNoSecrets(tools);
    assert.deepEqual(tools.tools.map((tool) => tool.name).sort(), [
      "get_status",
      "health",
      "request_recording",
      "save_recording",
      "stop",
      "video_template",
    ]);
    outputs.push({ name: "listTools", result: tools });

    async function call(name: string, args: Record<string, unknown>) {
      const result = await client.callTool({ name, arguments: args });
      assertNoSecrets(result);
      outputs.push({ name, result });
      assert.notEqual(result.isError, true, `MCP ${name} returned an error`);
      return ToolBodySchema.parse(result.structuredContent);
    }
    async function health() {
      const result = await client.callTool({ name: "health", arguments: {} });
      assertNoSecrets(result);
      outputs.push({ name: "health", result });
      assert.notEqual(result.isError, true, "MCP health returned an error");
      return HealthSchema.parse(result.structuredContent);
    }
    async function status(requestId: string) {
      return call("get_status", { requestId });
    }
    async function waitFor(
      requestId: string,
      predicate: (body: z.infer<typeof ToolBodySchema>) => boolean,
    ) {
      const deadline = Date.now() + 60_000;
      let body = await status(requestId);
      while (!predicate(body)) {
        assert(
          Date.now() < deadline,
          `MCP status did not settle: ${body.state}/${body.exportState ?? "none"}`,
        );
        assert.notEqual(body.state, "failed", "The MCP-owned request failed");
        assert.notEqual(body.exportState, "failed", "The MCP video export failed");
        body = await call("get_status", { requestId, waitSeconds: 0.25 });
      }
      return body;
    }
    return {
      stateDir,
      outputDirectory,
      logPath,
      call,
      health,
      status,
      waitFor,
      assertNoSecrets,
      close,
      async pair(page: Page): Promise<void> {
        await page.bringToFront();
        await page.waitForSelector("#mcp-enabled:not(:disabled)");
        // Configure the private test port before the first connection. Enabling on the default
        // port first would try to pair with the live bridge on the host machine.
        const config: unknown = await page.evaluate(
          (port) =>
            chrome.runtime.sendMessage({
              target: "mcp",
              type: "set-config",
              enabled: false,
              port,
              autonomous: true,
            }),
          port,
        );
        assert(z.object({ ok: z.literal(true) }).safeParse(config).success);
        await page.reload();
        await page.waitForSelector("#mcp-enabled:not(:checked):not(:disabled)");
        await page.click("#mcp-enabled");
        await page.waitForSelector(".mcp-advanced summary");
        await page.waitForSelector('[data-connection="connected"]');
        const report = await health();
        assert.equal(report.connected, true);
        assert.equal(report.extension?.id, EXTENSION_ID);
      },
      async assertNothingExported(): Promise<void> {
        assert.deepEqual(await readdir(outputDirectory), []);
      },
      async verifyArtifact(
        requestId: string,
        source: { bytes: number; sha256: string; mimeType: string },
      ) {
        const body = await waitFor(requestId, (value) => value.exportState === "saved");
        const artifact = ArtifactSchema.parse(body.artifact);
        assert.equal(resolve(artifact.path, ".."), outputDirectory);
        const stat = await lstat(artifact.path);
        assert(stat.isFile() && !stat.isSymbolicLink());
        assert.equal(stat.mode & 0o777, 0o600);
        const bytes = await readFile(artifact.path);
        assert.equal(bytes.length, artifact.bytes);
        assert.equal(artifact.bytes, source.bytes);
        assert.equal(artifact.sha256, createHash("sha256").update(bytes).digest("hex"));
        assert.equal(artifact.sha256, source.sha256);
        assert.equal(artifact.mimeType, source.mimeType.split(";")[0]);
        if (artifact.mimeType === "video/mp4") {
          assert(artifact.path.endsWith(".mp4"));
          assert.equal(bytes.subarray(4, 8).toString("ascii"), "ftyp");
          assert(bytes.readUInt32BE(0) >= 16 && bytes.readUInt32BE(0) <= bytes.length);
        } else {
          assert(artifact.path.endsWith(".webm"));
          assert.equal(bytes.subarray(0, 4).toString("hex"), "1a45dfa3");
          assert(bytes.subarray(0, 4096).includes(Buffer.from("webm")));
        }
        saved.add(artifact.path.split("/").at(-1) ?? "");
        assert.deepEqual((await readdir(outputDirectory)).sort(), [...saved].sort());
        const repeat = await call("save_recording", { requestId });
        assert.deepEqual(repeat.artifact, artifact);
        return artifact;
      },
    };
  } catch (error) {
    // Closing can fail too. Report both, the original first.
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError(
        [error, closeError],
        "The MCP proof failed to start, and closing it failed too.",
      );
    }
    throw error;
  }
}
