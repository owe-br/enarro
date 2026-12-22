import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  EXTENSION_ID,
  MCP_MAX_CHUNK_BYTES,
  MCP_PROTOCOL_VERSION,
  McpBrokerInfoSchema,
  McpBrowserMessageSchema,
  McpGetStatusInputSchema,
  McpRecordingInputSchema,
  McpRecordingRequestSchema,
  McpServerMessageSchema,
  decodeMcpChunk,
  encodeMcpChunk,
  requestView,
} from "@enarro/shared";
import { RecordingBridge, versionAtLeast } from "./bridge.ts";
import {
  discoverBroker,
  metadataPath,
  privateDirectory,
  publishBrokerMetadata,
  readBrokerMetadata,
  readConfig,
  removeBrokerMetadata,
  type BrokerMetadata,
} from "./runtime.ts";

const extensionId = "abcdefghijklmnopabcdefghijklmnop";
const root = join(homedir(), ".cache", "enarro", "mcp-check");
const folder = () => join(root, `check-${crypto.randomUUID()}`);

function makeMetadata(port: number, token = randomBytes(32).toString("hex")): BrokerMetadata {
  return {
    kind: "enarro-mcp-broker",
    version: "0.1.2",
    protocolVersion: MCP_PROTOCOL_VERSION,
    port,
    extensionId,
    maxRecordingBytes: 1024,
    url: `http://127.0.0.1:45555/mcp`,
    token,
    pid: process.pid,
  };
}

describe("local MCP bridge", () => {
  it("defaults to the permanent extension ID and parses env vars and CLI flags strictly", () => {
    expect(readConfig([], {}).extensionId).toBe(EXTENSION_ID);
    expect(readConfig([], { ENARRO_EXTENSION_ID: "" }).extensionId).toBe(EXTENSION_ID);
    expect(readConfig([], { ENARRO_EXTENSION_ID: " " }).extensionId).toBe(EXTENSION_ID);
    expect(readConfig([], { ENARRO_EXTENSION_ID: extensionId }).extensionId).toBe(extensionId);
    expect(readConfig([], { ENARRO_MCP_PORT: "44123" }).port).toBe(44123);
    expect(readConfig(["--port", "44124"], { ENARRO_MCP_PORT: "44123" }).port).toBe(44124);
    expect(readConfig(["--extension-id", extensionId]).port).toBe(43129);
    expect(readConfig([], { ENARRO_MCP_MAX_RECORDING_BYTES: "2048" }).maxRecordingBytes).toBe(2048);
    expect(() => readConfig(["--extension-id", ""], {})).toThrow("--extension-id");
    expect(() => readConfig(["--extension-id", "z".repeat(32)])).toThrow("--extension-id");
    expect(() => readConfig(["--port", "80"], {})).toThrow("--port");
    expect(() =>
      readConfig(["--extension-id", extensionId, "--max-recording-bytes", "536870913"]),
    ).toThrow();
    expect(() => readConfig(["--extension-id", extensionId, "--host", "0.0.0.0"])).toThrow();
  });

  it("enforces strict tool inputs and v2 protocol schemas", () => {
    expect(
      McpRecordingInputSchema.safeParse({ goal: "Record a page", language: "en" }).success,
    ).toBe(false);
    expect(
      McpRecordingInputSchema.safeParse({
        goal: "Record a page",
        site: "https://user:password@example.test",
      }).success,
    ).toBe(false);
    expect(
      McpRecordingInputSchema.safeParse({ goal: "Record a page", site: "javascript:alert(1)" })
        .success,
    ).toBe(false);
    expect(
      McpRecordingInputSchema.safeParse({ goal: "Record a page", site: "not a URL" }).success,
    ).toBe(false);
    expect(
      McpGetStatusInputSchema.safeParse({ requestId: crypto.randomUUID(), waitSeconds: 56 })
        .success,
    ).toBe(false);
    expect(
      McpGetStatusInputSchema.safeParse({ requestId: crypto.randomUUID(), password: "not allowed" })
        .success,
    ).toBe(false);
    expect(
      McpBrowserMessageSchema.safeParse({
        type: "hello",
        protocolVersion: MCP_PROTOCOL_VERSION,
        extensionId,
        version: "0.1.2",
        secret: "a".repeat(64),
      }).success,
    ).toBe(false);
    expect(
      McpBrokerInfoSchema.safeParse({
        protocolVersion: 1,
        brokerId: crypto.randomUUID(),
        port: 43129,
        extensionId,
        maxChunkBytes: MCP_MAX_CHUNK_BYTES,
        maxRecordingBytes: 1024,
        outputDirectory: "/private/local/recordings",
      }).success,
    ).toBe(false);
    expect(
      McpBrokerInfoSchema.safeParse({
        protocolVersion: MCP_PROTOCOL_VERSION,
        brokerId: crypto.randomUUID(),
        port: 43129,
        extensionId,
        maxChunkBytes: MCP_MAX_CHUNK_BYTES,
        maxRecordingBytes: 1024,
        outputDirectory: "x".repeat(4097),
      }).success,
    ).toBe(false);
  });

  it("takes a caller's own plan only within the plan schema's limits", () => {
    const plan = {
      goal: "Show how to invite a teammate",
      site: "https://app.example.test/team",
      title: "Invite a teammate",
      steps: ["Open Team", "Click Invite", "Type the email and send"],
      sites: ["accounts.example.test", "https://mail.example.test"],
      capture: "tab",
    };
    expect(McpRecordingInputSchema.parse(plan)).toEqual(plan);
    const issues = (input: Record<string, unknown>) =>
      McpRecordingInputSchema.safeParse({ ...plan, ...input }).error?.issues.map(
        (issue) => issue.message,
      );
    // A title alone is not a plan.
    expect(issues({ steps: undefined })).toEqual(["Send title with steps."]);
    expect(issues({ steps: [] })?.length).toBeGreaterThan(0);
    expect(
      issues({ steps: Array.from({ length: 31 }, (_, index) => `Step ${index}`) })?.length,
    ).toBe(1);
    expect(issues({ steps: ["x".repeat(1001)] })?.length).toBe(1);
    expect(issues({ sites: ["not a site"] })).toEqual([
      "Use a website address such as example.com.",
    ]);
    expect(issues({ sites: ["javascript:alert(1)"] })).toEqual([
      "Use a website address such as example.com.",
    ]);
    // The start page and 11 more: the 12 sites a run may use.
    expect(
      issues({ sites: Array.from({ length: 11 }, (_, index) => `site${index}.example.test`) }),
    ).toBeUndefined();
    expect(
      issues({ sites: Array.from({ length: 12 }, (_, index) => `site${index}.example.test`) })
        ?.length,
    ).toBe(1);
    expect(issues({ capture: "window" })?.length).toBe(1);
    expect(issues({ password: "never" })?.length).toBe(1);
    // The steps that act for the user point at steps the caller sent.
    expect(issues({ consequentialSteps: [3] })).toBeUndefined();
    expect(issues({ consequentialSteps: [4] })).toEqual([
      "There is no step 4. Number your steps from 1.",
    ]);
    expect(issues({ consequentialSteps: [0] })?.length).toBe(1);
    expect(issues({ title: undefined, steps: undefined, consequentialSteps: [1] })).toEqual([
      "Send consequentialSteps with steps.",
    ]);
  });

  it("takes setupSteps only with steps, and at most 30 steps in all", () => {
    const plan = {
      goal: "Show the Instagram login for App Review",
      site: "https://app.example.test/",
      title: "Instagram login",
      setupSteps: ["Sign in to the app", "Sign in to Instagram"],
      steps: ["Open Settings", "Click Connect Instagram"],
    };
    expect(McpRecordingInputSchema.parse(plan)).toEqual(plan);
    const issues = (input: Record<string, unknown>) =>
      McpRecordingInputSchema.safeParse({ ...plan, ...input }).error?.issues.map(
        (issue) => issue.message,
      );
    expect(issues({ title: undefined, steps: undefined })).toEqual(["Send setupSteps with steps."]);
    const steps = (count: number) => Array.from({ length: count }, (_, index) => `Step ${index}`);
    expect(issues({ setupSteps: steps(2), steps: steps(28) })).toBeUndefined();
    expect(issues({ setupSteps: steps(3), steps: steps(28) })).toEqual([
      "setupSteps and steps together hold at most 30.",
    ]);
  });

  it("takes captions only with steps, one per step and short", () => {
    const plan = {
      goal: "Show the Instagram login for App Review",
      title: "Instagram login",
      steps: ["Open Settings", "Click Connect Instagram"],
      captions: ["", "instagram_business_basic: reads the account's username."],
    };
    expect(McpRecordingInputSchema.parse(plan)).toEqual(plan);
    const issues = (input: Record<string, unknown>) =>
      McpRecordingInputSchema.safeParse({ ...plan, ...input }).error?.issues.map(
        (issue) => issue.message,
      );
    expect(issues({ title: undefined, steps: undefined })).toEqual(["Send captions with steps."]);
    expect(issues({ captions: ["Only one"] })).toEqual([
      'Send one caption per step: 2 steps need 2 captions, not 1. Use "" for a step without one.',
    ]);
    expect(issues({ captions: ["", "x".repeat(161)] })?.length).toBe(1);
    expect(issues({ captions: ["", "x".repeat(160)] })).toBeUndefined();
  });

  it("takes demo sign-ins only for the plan's sites, one per site, and shows pages no password", () => {
    const plan = {
      goal: "Sign in to the demo and show the dashboard",
      site: "https://app.example.com/login",
      sites: ["auth.example.com"],
      logins: [
        { site: "app.example.com", username: "demo@example.com", password: "demo-secret" },
        { site: "https://auth.example.com", username: "", password: "other-secret" },
      ],
    };
    expect(McpRecordingInputSchema.parse(plan)).toEqual(plan);
    const [first] = plan.logins;
    const issues = (logins: unknown) =>
      McpRecordingInputSchema.safeParse({ ...plan, logins }).error?.issues.map(
        (issue) => issue.message,
      );
    expect(issues([first, { ...first, password: "again" }])).toEqual([
      "Send one sign-in per site.",
    ]);
    expect(issues([{ ...first, site: "elsewhere.example.com" }])).toEqual([
      "Add this site to site or sites too.",
    ]);
    expect(issues([{ ...first, password: "" }])?.length).toBe(1);
    expect(issues([{ ...first, note: "extra" }])?.length).toBe(1);
    const request = McpRecordingRequestSchema.parse({ ...plan, requestId: crypto.randomUUID() });
    expect(requestView(request).logins).toEqual([
      { site: "app.example.com", username: "demo@example.com" },
      { site: "https://auth.example.com", username: "" },
    ]);
    expect(JSON.stringify(requestView(request))).not.toContain("secret");
  });

  it("sends demo sign-ins only to Enarro 0.3.21 or newer", async () => {
    const bridge = new RecordingBridge(readConfig([], {}));
    const sent: string[] = [];
    const requests = () =>
      sent.flatMap((raw) => {
        const message = McpServerMessageSchema.parse(JSON.parse(raw));
        return message.type === "request" ? [message.request] : [];
      });
    // The extension's socket, stood in: it keeps what the broker sends, then reports it lost.
    Reflect.set(bridge, "socket", {
      data: { authenticated: true },
      send: (raw: string) => {
        sent.push(raw);
        return 0;
      },
    });
    const input = {
      goal: "Show the demo",
      site: "https://app.example.com",
      logins: [{ site: "app.example.com", username: "demo", password: "demo-secret" }],
    };
    bridge.extension = { id: extensionId, version: "0.3.20" };
    const refused: unknown = await bridge
      .createClient(crypto.randomUUID())
      .requestRecording(input)
      .catch((error: unknown) => error);
    expect(refused).toMatchObject({ code: "update-needed" });
    expect(String(refused)).not.toContain("demo-secret");
    expect(requests()).toEqual([]);
    bridge.extension = { id: extensionId, version: "0.3.21" };
    await bridge
      .createClient(crypto.randomUUID())
      .requestRecording(input)
      .catch(() => undefined);
    expect(requests()[0]?.logins).toEqual(input.logins);
  });

  it("reads an extension version as numbers, and one it cannot read as too old", () => {
    const since = [0, 1, 9];
    expect(versionAtLeast("0.1.9", since)).toBe(true);
    expect(versionAtLeast("0.1.10", since)).toBe(true);
    expect(versionAtLeast("0.2", since)).toBe(true);
    expect(versionAtLeast("1.0.0.1", since)).toBe(true);
    expect(versionAtLeast("0.1.8", since)).toBe(false);
    expect(versionAtLeast("0.0.0", since)).toBe(false);
    for (const unknown of ["", "dev", "0.1.9-beta", "v0.1.9", "0.1.9.0.1"])
      expect(versionAtLeast(unknown, since)).toBe(false);
  });

  it("shares bounded binary framing without copying decoded video bytes", () => {
    const commandId = crypto.randomUUID();
    const frame = encodeMcpChunk(commandId, 0xffffffff, Uint8Array.of(1, 2, 3));
    const storage = new Uint8Array(frame.length + 7);
    storage.set(frame, 7);
    const decoded = decodeMcpChunk(storage.subarray(7));
    expect(decoded?.commandId).toBe(commandId);
    expect(decoded?.sequence).toBe(0xffffffff);
    expect(decoded?.payload).toEqual(Uint8Array.of(1, 2, 3));
    expect(decoded?.payload.buffer).toBe(storage.buffer);
    expect(decodeMcpChunk(new Uint8Array(40))).toBeNull();
    expect(decodeMcpChunk(new Uint8Array(MCP_MAX_CHUNK_BYTES + 41))).toBeNull();
    expect(() => encodeMcpChunk(commandId, 0, new Uint8Array(MCP_MAX_CHUNK_BYTES + 1))).toThrow();
    expect(() => encodeMcpChunk(commandId, -1, Uint8Array.of(1))).toThrow();
    expect(() => encodeMcpChunk("not a UUID", 0, Uint8Array.of(1))).toThrow();
  });

  it("does not alter foreign runtime files, symlinks, remote URLs or unsafe folders", async () => {
    const dir = folder();
    await privateDirectory(dir);
    const target = metadataPath({ stateDir: dir, port: 43129 });
    await writeFile(target, "keep this file", { mode: 0o600, flag: "wx" });
    await expect(
      publishBrokerMetadata({ stateDir: dir, port: 43129 }, makeMetadata(43129)),
    ).rejects.toThrow("not valid JSON");
    expect(await readFile(target, "utf8")).toBe("keep this file");

    const linkedDir = folder();
    await privateDirectory(linkedDir);
    await symlink(target, metadataPath({ stateDir: linkedDir, port: 43129 }));
    await expect(readBrokerMetadata({ stateDir: linkedDir, port: 43129 })).rejects.toThrow(
      "cannot be opened safely",
    );

    const remoteDir = folder();
    await privateDirectory(remoteDir);
    await writeFile(
      metadataPath({ stateDir: remoteDir, port: 43129 }),
      JSON.stringify({ ...makeMetadata(43129), url: "http://example.com:45555/mcp" }),
      { mode: 0o600, flag: "wx" },
    );
    await expect(readBrokerMetadata({ stateDir: remoteDir, port: 43129 })).rejects.toThrow(
      "outside this local bridge",
    );

    const unsafe = folder();
    await mkdir(unsafe, { mode: 0o755 });
    await expect(privateDirectory(unsafe)).rejects.toThrow("mode 700");
    expect((await lstat(unsafe)).mode & 0o777).toBe(0o755);

    const linkedFolder = folder();
    await symlink(dir, linkedFolder);
    await expect(privateDirectory(linkedFolder)).rejects.toThrow("symbolic link");
  });

  it("removes only the metadata file matching its own bearer token", async () => {
    const dir = folder();
    await privateDirectory(dir);
    const mine = makeMetadata(43129);
    await publishBrokerMetadata({ stateDir: dir, port: 43129 }, mine);
    await removeBrokerMetadata({ stateDir: dir, port: 43129 }, randomBytes(32).toString("hex"));
    expect((await readBrokerMetadata({ stateDir: dir, port: 43129 }))?.token).toBe(mine.token);
    await removeBrokerMetadata({ stateDir: dir, port: 43129 }, mine.token);
    await expect(lstat(metadataPath({ stateDir: dir, port: 43129 }))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("uses a running bridge from another release on the same protocol, and names another protocol", async () => {
    const config = readConfig([
      "--state-dir",
      folder(),
      "--port",
      "43130",
      "--extension-id",
      extensionId,
    ]);
    await privateDirectory(config.stateDir);
    let answer: BrokerMetadata | null = null;
    const server = createServer((_request, response) => {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify(answer));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No test port");
    try {
      const older = {
        ...makeMetadata(config.port),
        version: "0.0.1",
        maxRecordingBytes: config.maxRecordingBytes,
        url: `http://127.0.0.1:${address.port}/mcp`,
      };
      answer = older;
      await publishBrokerMetadata(config, older);
      await expect(discoverBroker(config, [])).resolves.toEqual(older);

      const other = { ...older, protocolVersion: MCP_PROTOCOL_VERSION + 1 };
      answer = other;
      await removeBrokerMetadata(config, older.token);
      await publishBrokerMetadata(config, other);
      await expect(discoverBroker(config, [])).rejects.toThrow(/speaks another protocol/);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it("passes the real HTTP, WebSocket and multi-client stdio SDK smoke", () => {
    const output = execFileSync("bun", ["run", "smoke.ts"], {
      cwd: resolve(import.meta.dirname, ".."),
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(output).toContain("HTTP, WebSocket and multi-client MCP stdio smoke passed");
  }, 35_000);
});
