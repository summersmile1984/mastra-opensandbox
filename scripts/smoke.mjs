import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { LocalFilesystem } from "@mastra/core/workspace";

import { OpenSandboxSandbox } from "../dist/index.js";

const domain = process.env.OPEN_SANDBOX_DOMAIN ?? "127.0.0.1:8080";
const protocol = process.env.OPEN_SANDBOX_PROTOCOL ?? "http";

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mastra-opensandbox-"));
const mountDir = path.join(tempDir, "mounted");
const mountedFile = path.join(mountDir, "hello.txt");

await fs.mkdir(mountDir, { recursive: true });
await fs.writeFile(mountedFile, "mounted-from-host\n", "utf8");

const sandbox = new OpenSandboxSandbox({
  id: `smoke-${Date.now()}`,
  domain,
  protocol,
  image: "alpine:3.20",
  timeoutSeconds: 300,
  requestTimeoutSeconds: 180,
  readyTimeoutSeconds: 180,
  workingDirectory: "/workspace"
});

sandbox.mounts?.add({
  "/mnt/host": new LocalFilesystem({
    basePath: mountDir
  })
});

try {
  const echoResult = await sandbox.executeCommand("sh", ["-lc", "echo hello-from-opensandbox"]);
  if (!echoResult.success) {
    throw new Error(`echo smoke failed: ${echoResult.stderr || echoResult.stdout}`);
  }

  const mountResult = await sandbox.executeCommand("sh", ["-lc", "cat /mnt/host/hello.txt"]);
  if (!mountResult.success) {
    throw new Error(`mount smoke failed: ${mountResult.stderr || mountResult.stdout}`);
  }

  console.log("command stdout:", echoResult.stdout.trim());
  console.log("mount stdout:", mountResult.stdout.trim());
  console.log("sandbox id:", sandbox.opensandbox.id);
} finally {
  await sandbox.destroy().catch(() => undefined);
  await fs.rm(tempDir, { recursive: true, force: true });
}
