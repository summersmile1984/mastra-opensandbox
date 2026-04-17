import type {
  CommandExecution,
  ExecutionHandlers,
  Sandbox
} from "@alibaba-group/opensandbox";
import {
  ProcessHandle,
  SandboxProcessManager,
  type CommandResult,
  type ProcessInfo,
  type SpawnProcessOptions
} from "@mastra/core/workspace";

import { buildEnvPrelude, timeoutResult } from "./utils";
import type { OpenSandboxSandbox } from "./sandbox";

type WaitOptions = {
  onStdout?: (data: string) => void;
  onStderr?: (data: string) => void;
};

class OpenSandboxProcessHandle extends ProcessHandle {
  readonly pid: string;

  private _exitCode: number | undefined;
  private readonly sandbox: Sandbox;
  private readonly sessionId: string;
  private waitPromise: Promise<CommandResult> | null = null;
  private resolveWait: ((result: CommandResult) => void) | null = null;

  constructor(
    pid: string,
    sandbox: Sandbox,
    sessionId: string,
    options?: Pick<SpawnProcessOptions, "onStdout" | "onStderr">
  ) {
    super(options);
    this.pid = pid;
    this.sandbox = sandbox;
    this.sessionId = sessionId;
  }

  get exitCode(): number | undefined {
    return this._exitCode;
  }

  async kill(): Promise<boolean> {
    try {
      await this.sandbox.commands.interrupt(this.sessionId);
    } catch {
      // Ignore interrupt failures; deleteSession is the stronger cleanup path.
    }

    try {
      await this.sandbox.commands.deleteSession(this.sessionId);
      this._exitCode = 137;

      if (this.resolveWait) {
        this.resolveWait({
          success: false,
          exitCode: 137,
          stdout: this.stdout,
          stderr: this.stderr,
          executionTimeMs: 0,
          killed: true,
          command: this.command
        });
        this.resolveWait = null;
      }

      return true;
    } catch {
      return false;
    }
  }

  async sendStdin(_data: string): Promise<void> {
    throw new Error("OpenSandbox sessions do not expose interactive stdin in the current JS SDK");
  }

  async wait(_options?: WaitOptions): Promise<CommandResult> {
    if (this.waitPromise) {
      return this.waitPromise;
    }

    return {
      success: false,
      exitCode: 1,
      stdout: this.stdout,
      stderr: this.stderr || "Process was not started",
      executionTimeMs: 0,
      command: this.command
    };
  }

  startExecution(command: string, options?: SpawnProcessOptions, inheritedEnv?: Record<string, string | undefined>): void {
    const envPrelude = buildEnvPrelude({ ...inheritedEnv, ...options?.env });
    const fullCommand = envPrelude ? `${envPrelude}\n${command}` : command;
    const timeoutMs = options?.timeout;

    const handlers: ExecutionHandlers = {
      onStdout: message => {
        this.emitStdout(message.text);
      },
      onStderr: message => {
        this.emitStderr(message.text);
      }
    };

    this.waitPromise = new Promise(resolve => {
      this.resolveWait = resolve;

      this.sandbox.commands
        .runInSession(
          this.sessionId,
          fullCommand,
          {
            timeoutSeconds: timeoutMs ? Math.max(1, Math.ceil(timeoutMs / 1000)) : undefined
          },
          handlers
        )
        .then((execution: CommandExecution) => {
          this._exitCode = execution.exitCode ?? (execution.error ? 1 : 0);
          resolve({
            success: this._exitCode === 0,
            exitCode: this._exitCode,
            stdout: this.stdout,
            stderr: this.stderr,
            executionTimeMs: execution.complete?.executionTimeMs ?? 0,
            command
          });
          this.resolveWait = null;
        })
        .catch(error => {
          const message = error instanceof Error ? error.message : String(error);
          this.emitStderr(message);
          this._exitCode = timeoutMs ? 124 : 1;
          resolve(
            timeoutMs
              ? timeoutResult(command, this.stdout, this.stderr, timeoutMs)
              : {
                  success: false,
                  exitCode: 1,
                  stdout: this.stdout,
                  stderr: this.stderr,
                  executionTimeMs: 0,
                  command
                }
          );
          this.resolveWait = null;
        });
    });
  }
}

export class OpenSandboxProcessManager extends SandboxProcessManager<OpenSandboxSandbox> {
  async spawn(command: string, options?: SpawnProcessOptions): Promise<ProcessHandle> {
    await this.sandbox.ensureRunning();

    const sandbox = this.sandbox.opensandbox;
    const sessionId = await sandbox.commands.createSession({
      workingDirectory: options?.cwd ?? this.sandbox.workingDirectory
    });

    const handle = new OpenSandboxProcessHandle(sessionId, sandbox, sessionId, {
      onStdout: options?.onStdout,
      onStderr: options?.onStderr
    });

    handle.command = command;
    handle.startExecution(command, options, this.env);
    this._tracked.set(sessionId, handle);

    return handle;
  }

  async list(): Promise<ProcessInfo[]> {
    const processes: ProcessInfo[] = [];

    for (const [pid, handle] of this._tracked.entries()) {
      processes.push({
        pid,
        command: handle.command,
        running: handle.exitCode === undefined,
        exitCode: handle.exitCode
      });
    }

    return processes;
  }
}
