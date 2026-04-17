import type { SandboxProvider } from "@mastra/core/editor";

import { OpenSandboxSandbox } from "./sandbox";
import type { OpenSandboxProviderConfig } from "./types";

export const openSandboxProvider: SandboxProvider<OpenSandboxProviderConfig> = {
  id: "opensandbox",
  name: "OpenSandbox",
  description: "OpenSandbox remote execution environment",
  configSchema: {
    type: "object",
    properties: {
      id: {
        type: "string",
        description: "Logical Mastra sandbox ID used for reconnecting via metadata"
      },
      sandboxId: {
        type: "string",
        description: "Explicit OpenSandbox remote sandbox ID to reconnect to"
      },
      domain: {
        type: "string",
        description: "OpenSandbox lifecycle API host[:port]"
      },
      apiKey: {
        type: "string",
        description: "OpenSandbox API key"
      },
      protocol: {
        type: "string",
        enum: ["http", "https"],
        description: "Connection protocol"
      },
      requestTimeoutSeconds: {
        type: "number",
        description: "HTTP request timeout in seconds"
      },
      useServerProxy: {
        type: "boolean",
        description: "Use OpenSandbox server as proxy for execd and endpoint access"
      },
      image: {
        type: "string",
        description: "Sandbox image"
      },
      entrypoint: {
        type: "array",
        items: { type: "string" },
        description: "Container entrypoint"
      },
      env: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Environment variables"
      },
      metadata: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "Sandbox metadata"
      },
      timeoutSeconds: {
        anyOf: [{ type: "number" }, { type: "null" }],
        description: "Sandbox TTL in seconds; null disables auto-expiry"
      },
      workingDirectory: {
        type: "string",
        description: "Default command working directory"
      },
      resource: {
        type: "object",
        additionalProperties: { type: "string" },
        description: "OpenSandbox resource limits"
      },
      skipHealthCheck: {
        type: "boolean",
        description: "Skip readiness checks during connect/create"
      },
      readyTimeoutSeconds: {
        type: "number",
        description: "Readiness timeout in seconds"
      },
      healthCheckPollingInterval: {
        type: "number",
        description: "Readiness polling interval in milliseconds"
      }
    }
  },
  createSandbox(config) {
    return new OpenSandboxSandbox(config);
  }
};
