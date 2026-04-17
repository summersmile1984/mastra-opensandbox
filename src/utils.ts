import type { CommandResult } from "@mastra/core/workspace";
import { OpenSandboxProviderError } from "./errors";

const SAFE_ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function shellQuote(value: string): string {
  if (value.length === 0) {
    return "''";
  }

  return `'${value.replace(/'/g, `'\"'\"'`)}'`;
}

export function assembleCommand(command: string, args?: string[]): string {
  if (!args || args.length === 0) {
    return command;
  }

  return `${command} ${args.map(shellQuote).join(" ")}`;
}

export function collectOutput(messages: Array<{ text: string }>): string {
  return messages.map(message => message.text).join("");
}

export function buildEnvPrelude(env: Record<string, string | undefined>): string {
  const lines: string[] = [];

  for (const [name, value] of Object.entries(env)) {
    if (value === undefined) {
      continue;
    }

    if (!SAFE_ENV_NAME.test(name)) {
      throw new OpenSandboxProviderError(`Invalid environment variable name: ${name}`);
    }

    lines.push(`export ${name}=${shellQuote(value)}`);
  }

  return lines.join("\n");
}

export function timeoutResult(
  command: string,
  stdout: string,
  stderr: string,
  timeoutMs: number
): CommandResult {
  return {
    success: false,
    exitCode: 124,
    stdout,
    stderr,
    executionTimeMs: timeoutMs,
    timedOut: true,
    command
  };
}
