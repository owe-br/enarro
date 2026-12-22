// Manual cold-start check of the built bundle, without a fake or real browser peer.
import assert from "node:assert/strict";
import { createWriteStream, existsSync } from "node:fs";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

async function checkPackage(): Promise<void> {
  const base = join(homedir(), ".cache/enarro/release");
  await mkdir(base, { recursive: true });
  const cache = await mkdtemp(join(base, "mcp-package-"));
  await chmod(cache, 0o700);
  const entry = join(cache, "enarro-mcp.js");
  const stateDir = join(cache, "state");
  await copyFile(new URL("../dist/enarro-mcp.js", import.meta.url), entry);
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("probe") });
  const port = probe.port;
  assert(port);
  await probe.stop(true);
  const log = createWriteStream(join(cache, "stdio.log"), { flags: "wx", mode: 0o600 });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry, "--port", String(port), "--state-dir", stateDir],
    env: { ...process.env, ENARRO_MCP_IDLE_MS: "500" },
    cwd: cache,
    stderr: "pipe",
  });
  transport.stderr?.pipe(log);
  const client = new Client({ name: "enarro-package-check", version: "0.1.2" });
  const metaPath = join(stateDir, `broker-${port}.json`);
  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "get_status",
      "health",
      "request_recording",
      "save_recording",
      "stop",
    ]);
    for (const tool of tools.tools) {
      assert(tool.title, `Tool ${tool.name} is missing title`);
      assert(tool.annotations?.title, `Tool ${tool.name} is missing annotations.title`);
    }
    const raw: unknown = JSON.parse(await readFile(metaPath, "utf8"));
    assert(raw && typeof raw === "object" && "token" in raw && typeof raw.token === "string");
    assert(raw.token.length >= 32);
    assert(
      !JSON.stringify(tools).includes(raw.token),
      "Broker token must not reach MCP tool listings",
    );
    const health = await client.callTool({ name: "health", arguments: {} });
    assert.notEqual(health.isError, true);
    assert(
      !JSON.stringify(health).includes(raw.token),
      "Broker token must not reach health output",
    );
    assert.equal((await lstat(stateDir)).mode & 0o777, 0o700);
    assert.equal((await lstat(metaPath)).mode & 0o777, 0o600);
    await client.close();
    await transport.close();
    const deadline = Date.now() + 5_000;
    while (existsSync(metaPath) && Date.now() < deadline) await Bun.sleep(25);
    assert(!existsSync(metaPath), "Idle broker left its metadata file behind");
    console.log(
      JSON.stringify({
        passed: true,
        copiedBundleOutsideWorkspace: true,
        tools: names,
        privateStatePermissions: true,
        idleShutdownCleanedMetadata: true,
        browserPeer: false,
        modelCalls: 0,
        evidence: cache,
      }),
    );
  } finally {
    await client.close().catch(() => undefined);
    await transport.close().catch(() => undefined);
    log.end();
  }
}

if (import.meta.main)
  await checkPackage().catch((error: unknown) => {
    console.error(
      `MCP package check failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  });
