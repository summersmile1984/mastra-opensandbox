import path from "node:path";

import {
  ConnectionConfig,
  Sandbox,
  SandboxManager,
  type ConnectionConfigOptions,
  type SandboxInfo as OpenSandboxInfo,
  type Volume
} from "@alibaba-group/opensandbox";
import {
  MastraSandbox,
  type MountManager,
  type MountResult,
  SandboxNotReadyError,
  SandboxTimeoutError,
  type CommandResult,
  type ExecuteCommandOptions,
  type FilesystemMountConfig,
  type ProviderStatus,
  type SandboxInfo,
  type WorkspaceFilesystem
} from "@mastra/core/workspace";

import { OpenSandboxConnectionError, OpenSandboxProviderError } from "./errors";
import { OpenSandboxProcessManager } from "./process-manager";
import type { OpenSandboxConfig } from "./types";
import { assembleCommand, collectOutput, shellQuote } from "./utils";

const DEFAULT_DOMAIN = "127.0.0.1:8080";
const DEFAULT_IMAGE = "ubuntu";
const DEFAULT_WORKING_DIR = "/workspace";
const DEFAULT_TIMEOUT_SECONDS = 600;
const MASTRA_SANDBOX_ID_LABEL = "mastra-sandbox-id";
const DEAD_STATES = new Set(["Deleting", "Deleted", "Error"]);

type FindExistingResult = {
  id: string;
  info: OpenSandboxInfo;
} | null;

type LocalMountConfig = FilesystemMountConfig & {
  type: "local";
  basePath: string;
};

type PreparedMount = {
  volume: Volume;
  filesystem: WorkspaceFilesystem;
  mountPath: string;
  sourcePath: string;
};

export class OpenSandboxSandbox extends MastraSandbox {
  readonly id: string;
  readonly name = "OpenSandboxSandbox";
  readonly provider = "opensandbox";
  status: ProviderStatus = "pending";
  declare readonly mounts: MountManager;

  private sandbox: Sandbox | null = null;
  private connection: ConnectionConfig | null = null;
  private readonly config: OpenSandboxConfig;
  private remoteSandboxId: string | undefined;
  private createdAt: Date = new Date();
  private readonly creationTimeMounts = new Map<string, PreparedMount>();

  constructor(config: OpenSandboxConfig = {}) {
    super({
      name: "OpenSandboxSandbox",
      processes: new OpenSandboxProcessManager()
    });

    this.config = config;
    this.id = config.id ?? `opensandbox-${crypto.randomUUID()}`;
  }

  get opensandbox(): Sandbox {
    if (!this.sandbox) {
      throw new SandboxNotReadyError(this.id);
    }

    return this.sandbox;
  }

  /** @deprecated Prefer `opensandbox` for provider-specific access. */
  get instance(): Sandbox {
    return this.opensandbox;
  }

  get connectionConfig(): ConnectionConfig {
    if (!this.connection) {
      this.connection = this.createConnectionConfig();
    }

    return this.connection;
  }

  get workingDirectory(): string {
    return this.config.workingDirectory ?? DEFAULT_WORKING_DIR;
  }

  async start(): Promise<void> {
    if (this.sandbox) {
      return;
    }

    const connection = this.connectionConfig;
    this.refreshCreationTimeMounts();

    try {
      if (this.config.sandboxId) {
        this.sandbox = await this.connectExistingSandbox(this.config.sandboxId);
      } else {
        const existing = await this.findExistingSandbox();
        this.sandbox = existing
          ? await this.connectExistingSandbox(existing.id, existing.info)
          : await this.createSandbox();
      }
    } catch (error) {
      throw new OpenSandboxConnectionError(
        `Failed to start OpenSandbox sandbox ${this.id}: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }

    this.remoteSandboxId = this.sandbox.id;
    await this.ensureWorkingDirectoryExists();
    this.createdAt = (await this.sandbox.getInfo()).createdAt;

    // Keep an explicit reference to the base connection configuration that created the sandbox.
    this.connection = connection;
  }

  async stop(): Promise<void> {
    if (!this.sandbox) {
      return;
    }

    const sandbox = this.sandbox;
    this.sandbox = null;

    await sandbox.pause();
    await sandbox.close();
  }

  async destroy(): Promise<void> {
    const current = this.sandbox;
    const targetId = current?.id ?? this.remoteSandboxId ?? this.config.sandboxId;

    this.sandbox = null;
    this.remoteSandboxId = undefined;

    if (current) {
      try {
        await current.kill();
      } finally {
        await current.close();
      }
      return;
    }

    if (!targetId) {
      return;
    }

    const manager = SandboxManager.create({ connectionConfig: this.connectionConfig });
    try {
      await manager.killSandbox(targetId);
    } catch {
      // Ignore not-found / already-deleted cases.
    } finally {
      await manager.close();
    }
  }

  async executeCommand(
    command: string,
    args?: string[],
    options?: ExecuteCommandOptions
  ): Promise<CommandResult> {
    await this.ensureRunning();

    const fullCommand = assembleCommand(command, args);
    const startTime = Date.now();
    let timeoutId: NodeJS.Timeout | undefined;
    let abortController: AbortController | undefined;

    if (options?.timeout) {
      abortController = new AbortController();
      timeoutId = setTimeout(() => abortController?.abort(), options.timeout);
    }

    try {
      const execution = await this.opensandbox.commands.run(
        fullCommand,
        {
          workingDirectory: options?.cwd ?? this.workingDirectory,
          envs: options?.env as Record<string, string> | undefined,
          timeoutSeconds: options?.timeout ? Math.max(1, Math.ceil(options.timeout / 1000)) : undefined
        },
        {
          onStdout: message => options?.onStdout?.(message.text),
          onStderr: message => options?.onStderr?.(message.text)
        },
        abortController?.signal
      );

      const stdout = collectOutput(execution.logs.stdout);
      const stderr = collectOutput(execution.logs.stderr);
      const exitCode = execution.exitCode ?? (execution.error ? 1 : 0);

      return {
        success: exitCode === 0,
        exitCode,
        stdout,
        stderr,
        executionTimeMs: execution.complete?.executionTimeMs ?? Date.now() - startTime,
        command: fullCommand,
        args
      };
    } catch (error) {
      if (abortController?.signal.aborted && options?.timeout) {
        throw new SandboxTimeoutError(options.timeout, "command");
      }

      throw error;
    } finally {
      if (timeoutId) {
        clearTimeout(timeoutId);
      }
    }
  }

  async getInfo(): Promise<SandboxInfo> {
    if (!this.sandbox) {
      return {
        id: this.id,
        name: this.name,
        provider: this.provider,
        status: this.status,
        createdAt: this.createdAt,
        metadata: this.remoteSandboxId ? { sandboxId: this.remoteSandboxId } : undefined
      };
    }

    const info = await this.opensandbox.getInfo();
    let resources: SandboxInfo["resources"] | undefined;

    try {
      const metrics = await this.opensandbox.getMetrics();
      resources = {
        cpuCores: metrics.cpuCount,
        cpuPercent: metrics.cpuUsedPercentage,
        memoryMB: metrics.memoryTotalMiB,
        memoryUsedMB: metrics.memoryUsedMiB
      };
    } catch {
      // Metrics are best-effort.
    }

    return {
      id: this.id,
      name: this.name,
      provider: this.provider,
      status: this.status,
      createdAt: info.createdAt,
      timeoutAt: info.expiresAt ?? undefined,
      mounts: this.listMounts(),
      resources,
      metadata: {
        sandboxId: info.id,
        image: info.image.uri,
        state: info.status.state,
        logicalId: this.id
      }
    };
  }

  getInstructions(): string {
    if (this.config.instructions) {
      return this.config.instructions;
    }

    const parts = [
      "OpenSandbox remote execution environment.",
      "Commands run inside an isolated Linux container managed by OpenSandbox.",
      `Default working directory: ${this.workingDirectory}.`
    ];

    if (this.config.networkPolicy?.defaultAction === "deny") {
      parts.push("Outbound network access is restricted by default.");
    }

    const attachedVolumes = (this.config.volumes?.length ?? 0) + this.creationTimeMounts.size;
    if (attachedVolumes > 0) {
      parts.push(`${attachedVolumes} OpenSandbox volume(s) are attached at sandbox creation time.`);
    }

    parts.push("Mastra local filesystem mounts are translated into host volumes during sandbox creation.");
    parts.push("Interactive stdin is not available for background processes in the current OpenSandbox JS SDK.");

    return parts.join(" ");
  }

  async mount(filesystem: WorkspaceFilesystem, mountPath: string): Promise<MountResult> {
    const normalizedMountPath = normalizeMountPath(mountPath);
    const existing = this.creationTimeMounts.get(normalizedMountPath);

    if (existing?.filesystem.id === filesystem.id) {
      return {
        success: true,
        mountPath: normalizedMountPath
      };
    }

    if (toLocalMountConfig(filesystem.getMountConfig?.())) {
      return {
        success: false,
        mountPath: normalizedMountPath,
        error:
          "OpenSandbox only supports LocalFilesystem mounts at sandbox creation time. Add mounts before start() or workspace init."
      };
    }

    return {
      success: false,
      mountPath: normalizedMountPath,
      error: `Unsupported mount type for OpenSandbox: ${filesystem.getMountConfig?.()?.type ?? filesystem.provider}`
    };
  }

  async unmount(mountPath: string): Promise<void> {
    const normalizedMountPath = normalizeMountPath(mountPath);

    if (!this.creationTimeMounts.has(normalizedMountPath)) {
      return;
    }

    throw new OpenSandboxProviderError(
      `OpenSandbox cannot dynamically unmount ${normalizedMountPath}. Destroy and recreate the sandbox without that mount instead.`
    );
  }

  async getEgressPolicy() {
    await this.ensureRunning();
    return this.opensandbox.getEgressPolicy();
  }

  async patchEgressRules(rules: Parameters<Sandbox["patchEgressRules"]>[0]): Promise<void> {
    await this.ensureRunning();
    await this.opensandbox.patchEgressRules(rules);
  }

  private createConnectionConfig(): ConnectionConfig {
    const connectionOptions: ConnectionConfigOptions = {
      domain: this.config.domain ?? process.env.OPEN_SANDBOX_DOMAIN ?? DEFAULT_DOMAIN,
      protocol: this.config.protocol ?? "http",
      apiKey: this.config.apiKey ?? process.env.OPEN_SANDBOX_API_KEY,
      headers: this.config.headers,
      requestTimeoutSeconds: this.config.requestTimeoutSeconds,
      debug: this.config.debug,
      useServerProxy: this.config.useServerProxy
    };

    return new ConnectionConfig(connectionOptions);
  }

  private async createSandbox(): Promise<Sandbox> {
    const startupVolumes = Array.from(this.creationTimeMounts.values(), mount => mount.volume);
    const configuredMountPaths = new Set((this.config.volumes ?? []).map(volume => normalizeMountPath(volume.mountPath)));

    for (const mount of this.creationTimeMounts.values()) {
      if (configuredMountPaths.has(mount.mountPath)) {
        throw new OpenSandboxProviderError(
          `Mount path conflict at ${mount.mountPath}. Remove the duplicate path from config.volumes or workspace mounts.`
        );
      }
    }

    return Sandbox.create({
      connectionConfig: this.connectionConfig,
      image: this.config.image ?? DEFAULT_IMAGE,
      entrypoint: this.config.entrypoint,
      env: this.config.env,
      metadata: {
        ...this.config.metadata,
        [MASTRA_SANDBOX_ID_LABEL]: this.id
      },
      networkPolicy: this.config.networkPolicy,
      timeoutSeconds:
        this.config.timeoutSeconds === undefined
          ? DEFAULT_TIMEOUT_SECONDS
          : this.config.timeoutSeconds,
      resource: this.config.resource,
      volumes: [...(this.config.volumes ?? []), ...startupVolumes],
      extensions: this.config.extensions,
      skipHealthCheck: this.config.skipHealthCheck,
      readyTimeoutSeconds: this.config.readyTimeoutSeconds,
      healthCheckPollingInterval: this.config.healthCheckPollingInterval,
      healthCheck: this.config.healthCheck
    });
  }

  private async connectExistingSandbox(sandboxId: string, info?: OpenSandboxInfo): Promise<Sandbox> {
    if (info?.status.state === "Paused") {
      return Sandbox.resume({
        connectionConfig: this.connectionConfig,
        sandboxId,
        skipHealthCheck: this.config.skipHealthCheck,
        readyTimeoutSeconds: this.config.readyTimeoutSeconds,
        healthCheckPollingInterval: this.config.healthCheckPollingInterval
      });
    }

    return Sandbox.connect({
      connectionConfig: this.connectionConfig,
      sandboxId,
      skipHealthCheck: this.config.skipHealthCheck,
      readyTimeoutSeconds: this.config.readyTimeoutSeconds,
      healthCheckPollingInterval: this.config.healthCheckPollingInterval,
      healthCheck: this.config.healthCheck
    });
  }

  private async findExistingSandbox(): Promise<FindExistingResult> {
    const manager = SandboxManager.create({ connectionConfig: this.connectionConfig });

    try {
      const result = await manager.listSandboxInfos({
        metadata: { [MASTRA_SANDBOX_ID_LABEL]: this.id },
        pageSize: 20
      });

      const candidates = result.items
        .filter(item => !DEAD_STATES.has(item.status.state))
        .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime());

      const info = candidates[0];
      return info ? { id: info.id, info } : null;
    } finally {
      await manager.close();
    }
  }

  private refreshCreationTimeMounts(): void {
    this.creationTimeMounts.clear();

    for (const [mountPath, entry] of this.mounts?.entries ?? []) {
      const mount = this.prepareLocalMount(entry.filesystem, mountPath);
      if (mount) {
        this.creationTimeMounts.set(mount.mountPath, mount);
      }
    }
  }

  private prepareLocalMount(filesystem: WorkspaceFilesystem, mountPath: string): PreparedMount | null {
    const config = toLocalMountConfig(filesystem.getMountConfig?.());
    if (!config) {
      return null;
    }

    const normalizedMountPath = normalizeMountPath(mountPath);
    const sourcePath = path.resolve(config.basePath);

    return {
      mountPath: normalizedMountPath,
      sourcePath,
      filesystem,
      volume: {
        name: toVolumeName(filesystem.id, normalizedMountPath),
        host: {
          path: sourcePath
        },
        mountPath: normalizedMountPath,
        readOnly: filesystem.readOnly ?? false
      }
    };
  }

  private listMounts(): Array<{ path: string; filesystem: string }> | undefined {
    const mounts = Array.from(this.creationTimeMounts.values(), mount => ({
      path: mount.mountPath,
      filesystem: mount.filesystem.name
    }));

    return mounts.length > 0 ? mounts : undefined;
  }

  private async ensureWorkingDirectoryExists(): Promise<void> {
    if (!this.sandbox || this.workingDirectory === "/") {
      return;
    }

    const execution = await this.sandbox.commands.run(`mkdir -p ${shellQuote(this.workingDirectory)}`, {
      workingDirectory: "/",
      timeoutSeconds: 30
    });
    const exitCode = execution.exitCode ?? (execution.error ? 1 : 0);

    if (exitCode !== 0) {
      throw new OpenSandboxProviderError(
        `Failed to prepare working directory ${this.workingDirectory}: ${collectOutput(execution.logs.stderr) || "mkdir exited with a non-zero status"}`
      );
    }
  }
}

function toLocalMountConfig(config: FilesystemMountConfig | undefined): LocalMountConfig | undefined {
  if (config?.type !== "local" || typeof (config as LocalMountConfig).basePath !== "string") {
    return undefined;
  }

  return config as LocalMountConfig;
}

function normalizeMountPath(mountPath: string): string {
  const normalized = path.posix.normalize(mountPath.startsWith("/") ? mountPath : `/${mountPath}`);
  return normalized === "." ? "/" : normalized;
}

function toVolumeName(filesystemId: string, mountPath: string): string {
  const filesystemSlug = filesystemId.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 20);
  const mountSlug = mountPath.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
  return `mastra-${filesystemSlug || "fs"}-${mountSlug || "mount"}`;
}
