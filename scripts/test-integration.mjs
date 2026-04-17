import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";

import { ConnectionConfig, SandboxManager } from "@alibaba-group/opensandbox";
import { LocalFilesystem } from "@mastra/core/workspace";

import { OpenSandboxSandbox } from "../dist/index.js";

const suiteId = `integration-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const uvxBin = process.platform === "win32" ? "uvx.exe" : "uvx";
const dockerBin = process.platform === "win32" ? "docker.exe" : "docker";
const killBin = process.platform === "win32" ? "taskkill" : null;
const testImage = process.env.OPEN_SANDBOX_TEST_IMAGE ?? "alpine:3.20";

let serverProcess = null;
let tempRoot = "";
let serverPort = 0;
let stdoutLogPath = "";
let stderrLogPath = "";

await main();

async function main() {
  try {
    await assertPrerequisites();
    await setupServer();

    await runCase("create + startup mount + /workspace", testCreateAndMount);
    await runCase("connect by sandboxId", testConnectBySandboxId);
    await runCase("resume paused sandbox + destroy cleanup", testResumeAndDestroy);

    console.log(`integration suite passed (${suiteId})`);
  } catch (error) {
    console.error(`integration suite failed (${suiteId})`);
    console.error(error instanceof Error ? error.stack ?? error.message : String(error));
    process.exitCode = 1;
  } finally {
    await cleanupSuiteSandboxes().catch(() => undefined);
    await stopProcess(serverProcess).catch(() => undefined);

    if (tempRoot) {
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function testCreateAndMount() {
  const mountRoot = await fs.mkdtemp(path.join(tempRoot, "mount-"));
  const mountedFile = path.join(mountRoot, "hello.txt");
  await fs.writeFile(mountedFile, "mounted-from-test\n", "utf8");

  const sandbox = new OpenSandboxSandbox(
    sandboxConfig({
      id: `${suiteId}-mount`
    })
  );

  sandbox.mounts.add({
    "/mnt/test": new LocalFilesystem({
      basePath: mountRoot
    })
  });

  try {
    const echoResult = await sandbox.executeCommand("sh", ["-lc", "pwd"]);
    assert.equal(echoResult.success, true);
    assert.equal(echoResult.stdout.trim(), "/workspace");

    const mountResult = await sandbox.executeCommand("sh", ["-lc", "cat /mnt/test/hello.txt"]);
    assert.equal(mountResult.success, true);
    assert.equal(mountResult.stdout.trim(), "mounted-from-test");

    const info = await sandbox.getInfo();
    assert.ok(info.mounts?.some(mount => mount.path === "/mnt/test"));
    assert.equal(info.metadata?.logicalId, `${suiteId}-mount`);
  } finally {
    await sandbox.destroy().catch(() => undefined);
    await fs.rm(mountRoot, { recursive: true, force: true });
  }
}

async function testConnectBySandboxId() {
  const owner = new OpenSandboxSandbox(
    sandboxConfig({
      id: `${suiteId}-connect-owner`
    })
  );

  try {
    const firstRun = await owner.executeCommand("echo", ["owner-ready"]);
    assert.equal(firstRun.success, true);

    const ownerInfo = await owner.getInfo();
    const remoteSandboxId = String(ownerInfo.metadata?.sandboxId ?? "");
    assert.ok(remoteSandboxId);

    const follower = new OpenSandboxSandbox(
      sandboxConfig({
        id: `${suiteId}-connect-follower`,
        sandboxId: remoteSandboxId
      })
    );

    try {
      const secondRun = await follower.executeCommand("echo", ["connected"]);
      assert.equal(secondRun.success, true);
      assert.equal(secondRun.stdout.trim(), "connected");
    } finally {
      await follower.destroy().catch(() => undefined);
    }
  } finally {
    await owner.destroy().catch(() => undefined);
  }
}

async function testResumeAndDestroy() {
  const logicalId = `${suiteId}-resume`;
  const first = new OpenSandboxSandbox(sandboxConfig({ id: logicalId }));
  let firstRemoteId = "";

  try {
    const firstRun = await first.executeCommand("echo", ["before-pause"]);
    assert.equal(firstRun.success, true);

    const firstInfo = await first.getInfo();
    firstRemoteId = String(firstInfo.metadata?.sandboxId ?? "");
    assert.ok(firstRemoteId);

    await first.stop();

    const resumed = new OpenSandboxSandbox(sandboxConfig({ id: logicalId }));
    try {
      const resumedRun = await resumed.executeCommand("echo", ["after-resume"]);
      assert.equal(resumedRun.success, true);

      const resumedInfo = await resumed.getInfo();
      assert.equal(resumedInfo.metadata?.sandboxId, firstRemoteId);

      await resumed.destroy();
    } finally {
      await resumed.destroy().catch(() => undefined);
    }
  } finally {
    await first.destroy().catch(() => undefined);
  }

  const manager = createManager();
  try {
    const listed = await manager.listSandboxInfos({
      metadata: {
        "mastra-sandbox-id": logicalId,
        "mastra-test-suite-id": suiteId
      },
      pageSize: 20
    });
    const remaining = listed.items.filter(item => !["Deleted", "Deleting"].includes(item.status.state));
    assert.equal(remaining.length, 0);
  } finally {
    await manager.close();
  }
}

function sandboxConfig(overrides = {}) {
  return {
    domain: `127.0.0.1:${serverPort}`,
    protocol: "http",
    image: testImage,
    timeoutSeconds: 300,
    requestTimeoutSeconds: 180,
    readyTimeoutSeconds: 180,
    workingDirectory: "/workspace",
    metadata: {
      "mastra-test-suite-id": suiteId
    },
    ...overrides,
    metadata: {
      "mastra-test-suite-id": suiteId,
      ...(overrides.metadata ?? {})
    }
  };
}

function createManager() {
  return SandboxManager.create({
    connectionConfig: new ConnectionConfig({
      domain: `127.0.0.1:${serverPort}`,
      protocol: "http",
      requestTimeoutSeconds: 180
    })
  });
}

async function assertPrerequisites() {
  if (!(await commandExists(uvxBin, ["--version"]))) {
    throw new Error(`missing prerequisite: ${uvxBin}`);
  }

  if (!(await commandExists(dockerBin, ["version", "--format", "{{.Server.Version}}"]))) {
    throw new Error(`missing prerequisite: ${dockerBin}`);
  }
}

async function setupServer() {
  tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mastra-opensandbox-test-"));
  stdoutLogPath = path.join(tempRoot, "server.stdout.log");
  stderrLogPath = path.join(tempRoot, "server.stderr.log");
  serverPort = await getFreePort();

  await ensureDockerImage(testImage);
  await writeServerConfig(path.join(tempRoot, "opensandbox.toml"), serverPort);

  serverProcess = startServer(path.join(tempRoot, "opensandbox.toml"));
  await waitForServer(serverPort, serverProcess, stdoutLogPath, stderrLogPath);
}

async function runCase(label, fn) {
  process.stdout.write(`- ${label} ... `);
  await fn();
  console.log("ok");
}

async function cleanupSuiteSandboxes() {
  if (!serverPort) {
    return;
  }

  const manager = createManager();

  try {
    const listed = await manager.listSandboxInfos({
      metadata: {
        "mastra-test-suite-id": suiteId
      },
      pageSize: 100
    });

    await Promise.allSettled(
      listed.items
        .filter(item => !["Deleted", "Deleting"].includes(item.status.state))
        .map(item => manager.killSandbox(item.id))
    );
  } finally {
    await manager.close();
  }
}

async function commandExists(command, args) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      stdio: "ignore",
      windowsHide: true
    });

    child.once("error", () => resolve(false));
    child.once("exit", code => resolve(code === 0));
  });
}

async function ensureDockerImage(image) {
  const inspectExitCode = await runCommand(dockerBin, ["image", "inspect", image], {
    ignoreFailure: true,
    stdio: "ignore"
  });
  if (inspectExitCode === 0) {
    return;
  }

  const pullExitCode = await runCommand(dockerBin, ["pull", image]);
  assert.equal(pullExitCode, 0, `failed to pull Docker image ${image}`);
}

async function runCommand(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      stdio: options.stdio ?? "inherit",
      windowsHide: true
    });

    child.once("error", reject);
    child.once("exit", code => {
      if (code === 0 || options.ignoreFailure) {
        resolve(code ?? 1);
        return;
      }

      reject(new Error(`${command} ${args.join(" ")} exited with code ${code ?? "unknown"}`));
    });
  });
}

async function writeServerConfig(configPath, port) {
  const config = await fs.readFile(new URL("../examples/opensandbox-server.dev.toml", import.meta.url), "utf8");
  await fs.writeFile(configPath, config.replace("port = 8080", `port = ${port}`), "utf8");
}

function startServer(configPath) {
  return spawn(uvxBin, ["--from", "opensandbox-server", "opensandbox-server", "--config", configPath], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true
  });
}

async function waitForServer(port, child, stdoutPath, stderrPath) {
  const stdout = [];
  const stderr = [];

  child.stdout?.on("data", chunk => {
    const text = chunk.toString();
    stdout.push(text);
    void fs.appendFile(stdoutPath, text);
  });

  child.stderr?.on("data", chunk => {
    const text = chunk.toString();
    stderr.push(text);
    void fs.appendFile(stderrPath, text);
  });

  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(
        `OpenSandbox test server exited early with code ${child.exitCode}\nSTDOUT:\n${stdout.join("")}\nSTDERR:\n${stderr.join("")}`
      );
    }

    try {
      const response = await fetch(`http://127.0.0.1:${port}/openapi.json`);
      if (response.ok) {
        return;
      }
    } catch {
      // server not ready yet
    }

    await sleep(1_000);
  }

  throw new Error(`Timed out waiting for OpenSandbox test server on port ${port}`);
}

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("failed to allocate a test port"));
        return;
      }

      server.close(error => {
        if (error) {
          reject(error);
          return;
        }

        resolve(address.port);
      });
    });
  });
}

async function stopProcess(child) {
  if (!child || child.exitCode !== null) {
    return;
  }

  if (process.platform === "win32") {
    await runCommand(killBin, ["/pid", String(child.pid), "/t", "/f"], {
      ignoreFailure: true,
      stdio: "ignore"
    });
    return;
  }

  child.kill("SIGTERM");
  await new Promise(resolve => child.once("exit", resolve));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}
