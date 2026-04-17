import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Agent } from "@mastra/core/agent";
import { LocalFilesystem, Workspace, WORKSPACE_TOOLS } from "@mastra/core/workspace";

import { OpenSandboxSandbox } from "../dist/index.js";

const uvxBin = process.platform === "win32" ? "uvx.exe" : "uvx";
const dockerBin = process.platform === "win32" ? "docker.exe" : "docker";
const killBin = process.platform === "win32" ? "taskkill" : null;
const testImage = process.env.OPEN_SANDBOX_TEST_IMAGE ?? "alpine:3.20";
const model = resolveTestModel();
const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const workspaceRoot = path.join(scriptDir, "agent-test-workspace");
const helloHostPath = path.join(workspaceRoot, "hello.txt");
const proofHostPath = path.join(workspaceRoot, "agent-proof.txt");
const maxModelAttempts = Number(process.env.MASTRA_TEST_MODEL_RETRIES ?? "4");

let serverProcess = null;
let localServerRoot = "";

await main();

async function main() {
  try {
    const connection = await resolveOpenSandboxConnection();
    await fs.mkdir(workspaceRoot, { recursive: true });
    await fs.writeFile(helloHostPath, "mounted-from-agent-test\n", "utf8");
    await fs.rm(proofHostPath, { force: true }).catch(() => undefined);

    const sandbox = new OpenSandboxSandbox({
      id: `agent-test-${Date.now()}`,
      domain: connection.domain,
      protocol: connection.protocol,
      image: testImage,
      timeoutSeconds: 300,
      requestTimeoutSeconds: 180,
      readyTimeoutSeconds: 180,
      workingDirectory: "/workspace",
      metadata: {
        "mastra-test-kind": "agent"
      }
    });

    const workspace = new Workspace({
      name: "OpenSandbox Agent Test Workspace",
      sandbox,
      mounts: {
        "/workspace": new LocalFilesystem({
          basePath: workspaceRoot
        })
      }
    });

    try {
      await workspace.init();

      const agent = new Agent({
        id: "opensandbox-agent-test",
        name: "OpenSandbox Agent Test",
        instructions: [
          "You are validating an OpenSandbox-backed Mastra workspace.",
          `You MUST use the ${WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND} tool.`,
          "Run these shell checks in order and do not answer from assumption:",
          "1. pwd",
          "2. cat /workspace/hello.txt",
          "3. printf 'VERIFIED\\n' > /workspace/agent-proof.txt",
          "4. cat /workspace/agent-proof.txt",
          "Return exactly three lines:",
          "PWD: <value>",
          "MOUNT: <value>",
          "PROOF: <value>"
        ].join("\n"),
        model,
        workspace
      });

      const result = await generateWithRetries(agent);

      const toolCalls = Array.isArray(result.toolCalls) ? result.toolCalls : [];
      const toolNames = toolCalls.map(call => call.payload.toolName);
      assert.ok(
        toolNames.includes(WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND),
        `agent did not call ${WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND}`
      );
      assert.match(result.text, /^PWD:\s+.+/m, "agent output did not include a PWD line");
      assert.match(result.text, /^MOUNT:\s+mounted-from-agent-test$/m, "agent output did not include the mounted file content");
      assert.match(result.text, /^PROOF:\s+VERIFIED$/m, "agent output did not include the proof file content");

      const proof = await sandbox.executeCommand("sh", ["-lc", "cat /workspace/agent-proof.txt"]);
      assert.equal(proof.success, true, "agent proof file was not readable from sandbox");
      assert.equal(proof.stdout.trim(), "VERIFIED", "agent proof file content mismatch");
      const hostProof = await fs.readFile(proofHostPath, "utf8");
      assert.equal(hostProof.trim(), "VERIFIED", "host proof file content mismatch");

      console.log(`model: ${describeModel(model)}`);
      console.log(`sandbox: ${connection.protocol}://${connection.domain}`);
      console.log(`host workspace: ${workspaceRoot}`);
      console.log(`tool calls: ${toolNames.join(", ")}`);
      console.log("agent output:");
      console.log(result.text.trim());
      console.log("proof file:");
      console.log(proof.stdout.trim());
      console.log(`host proof file: ${proofHostPath}`);
    } finally {
      await workspace.destroy().catch(() => undefined);
    }
  } finally {
    if (localServerRoot) {
      await fs.rm(localServerRoot, { recursive: true, force: true }).catch(() => undefined);
    }

    await stopProcess(serverProcess).catch(() => undefined);
  }
}

async function resolveOpenSandboxConnection() {
  const domain = process.env.OPEN_SANDBOX_DOMAIN;
  if (domain) {
    return {
      domain,
      protocol: process.env.OPEN_SANDBOX_PROTOCOL ?? "http"
    };
  }

  await assertLocalServerPrerequisites();

  localServerRoot = await fs.mkdtemp(path.join(os.tmpdir(), "mastra-opensandbox-server-"));
  const port = await getFreePort();
  const configPath = path.join(localServerRoot, "opensandbox.toml");

  await ensureDockerImage(testImage);
  await writeServerConfig(configPath, port);

  serverProcess = startServer(configPath);
  await waitForServer(port, serverProcess);

  return {
    domain: `127.0.0.1:${port}`,
    protocol: "http"
  };
}

function assertModelCredentials(selectedModel) {
  if (typeof selectedModel !== "string") {
    if (selectedModel.url && !selectedModel.apiKey) {
      throw new Error(
        `Missing API key for custom model ${describeModel(selectedModel)}. Set MASTRA_TEST_MODEL_API_KEY or CHUTES_API_KEY.`
      );
    }

    return;
  }

  const requirements = [
    { prefix: "openai/", envName: "OPENAI_API_KEY" },
    { prefix: "anthropic/", envName: "ANTHROPIC_API_KEY" },
    { prefix: "google/", envName: "GOOGLE_GENERATIVE_AI_API_KEY" },
    { prefix: "openrouter/", envName: "OPENROUTER_API_KEY" }
  ];

  const match = requirements.find(item => selectedModel.startsWith(item.prefix));
  if (!match) {
    return;
  }

  if (!process.env[match.envName]) {
    throw new Error(`Missing ${match.envName} for model ${selectedModel}. Set the key or override MASTRA_TEST_MODEL.`);
  }
}

function resolveTestModel() {
  const customUrl = process.env.MASTRA_TEST_MODEL_URL ?? process.env.CHUTES_BASE_URL;
  const customApiKey = process.env.MASTRA_TEST_MODEL_API_KEY ?? process.env.CHUTES_API_KEY;
  const customModelId = process.env.MASTRA_TEST_MODEL_ID ?? process.env.CHUTES_MODEL;
  const customProviderId = process.env.MASTRA_TEST_PROVIDER_ID ?? process.env.CHUTES_PROVIDER_ID ?? "chutes";

  if (customUrl || customApiKey || customModelId || process.env.MASTRA_TEST_PROVIDER_ID || process.env.CHUTES_PROVIDER_ID) {
    if (!customUrl) {
      throw new Error("Custom model testing requires MASTRA_TEST_MODEL_URL or CHUTES_BASE_URL.");
    }

    if (!customModelId) {
      throw new Error("Custom model testing requires MASTRA_TEST_MODEL_ID or CHUTES_MODEL.");
    }

    const selectedModel = {
      providerId: customProviderId,
      modelId: customModelId,
      url: customUrl,
      apiKey: customApiKey
    };

    assertModelCredentials(selectedModel);
    return selectedModel;
  }

  const selectedModel = process.env.MASTRA_TEST_MODEL ?? "openai/gpt-4.1-mini";
  assertModelCredentials(selectedModel);
  return selectedModel;
}

function describeModel(selectedModel) {
  if (typeof selectedModel === "string") {
    return selectedModel;
  }

  return `${selectedModel.providerId}/${selectedModel.modelId} @ ${selectedModel.url}`;
}

async function generateWithRetries(agent) {
  const prompt = "Validate the sandbox and produce the requested 3-line report using the execute-command tool only.";
  const options = {
    activeTools: [WORKSPACE_TOOLS.SANDBOX.EXECUTE_COMMAND],
    maxSteps: 8
  };

  for (let attempt = 1; attempt <= maxModelAttempts; attempt += 1) {
    try {
      return await agent.generate(prompt, options);
    } catch (error) {
      if (!isRetryableModelError(error) || attempt === maxModelAttempts) {
        throw error;
      }

      const delayMs = Math.min(30_000, 5_000 * 2 ** (attempt - 1));
      console.warn(
        `Model request failed with a retryable error on attempt ${attempt}/${maxModelAttempts}. Retrying in ${Math.round(delayMs / 1000)}s.`
      );
      await sleep(delayMs);
    }
  }

  throw new Error("agent generation exhausted all retries");
}

function isRetryableModelError(error) {
  if (!(error instanceof Error)) {
    return false;
  }

  const statusCode =
    typeof error === "object" && error !== null && "statusCode" in error ? error.statusCode : undefined;

  return statusCode === 429 || /maximum capacity|try again later|rate limit/i.test(error.message);
}

async function assertLocalServerPrerequisites() {
  if (!(await commandExists(uvxBin, ["--version"]))) {
    throw new Error(`OPEN_SANDBOX_DOMAIN is not set and ${uvxBin} is unavailable on PATH.`);
  }

  if (!(await commandExists(dockerBin, ["version", "--format", "{{.Server.Version}}"]))) {
    throw new Error(`OPEN_SANDBOX_DOMAIN is not set and ${dockerBin} is unavailable or Docker is not running.`);
  }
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

async function writeServerConfig(configPath, port) {
  const template = await fs.readFile(new URL("../examples/opensandbox-server.dev.toml", import.meta.url), "utf8");
  await fs.writeFile(configPath, template.replace("port = 8080", `port = ${port}`), "utf8");
}

function startServer(configPath) {
  return spawn(uvxBin, ["--from", "opensandbox-server", "opensandbox-server", "--config", configPath], {
    stdio: ["ignore", "ignore", "pipe"],
    windowsHide: true
  });
}

async function waitForServer(port, child) {
  let stderr = "";

  child.stderr?.on("data", chunk => {
    stderr += chunk.toString();
  });

  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`OpenSandbox local server exited early with code ${child.exitCode}\n${stderr}`);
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

  throw new Error(`Timed out waiting for local OpenSandbox server on port ${port}`);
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

async function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        reject(new Error("failed to allocate a local port"));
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
