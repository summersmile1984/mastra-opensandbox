import type {
  ConnectionConfigOptions,
  NetworkPolicy,
  Sandbox,
  Volume
} from "@alibaba-group/opensandbox";

export interface OpenSandboxConfig
  extends Pick<
    ConnectionConfigOptions,
    | "domain"
    | "protocol"
    | "apiKey"
    | "headers"
    | "requestTimeoutSeconds"
    | "debug"
    | "useServerProxy"
  > {
  id?: string;
  sandboxId?: string;
  image?: string | { uri: string; auth?: { username: string; password: string } };
  entrypoint?: string[];
  env?: Record<string, string>;
  metadata?: Record<string, string>;
  networkPolicy?: NetworkPolicy;
  timeoutSeconds?: number | null;
  workingDirectory?: string;
  resource?: Record<string, string>;
  volumes?: Volume[];
  extensions?: Record<string, string>;
  skipHealthCheck?: boolean;
  readyTimeoutSeconds?: number;
  healthCheckPollingInterval?: number;
  healthCheck?: (sandbox: Sandbox) => boolean | Promise<boolean>;
  instructions?: string;
}

export interface OpenSandboxProviderConfig {
  id?: string;
  sandboxId?: string;
  domain?: string;
  apiKey?: string;
  protocol?: "http" | "https";
  requestTimeoutSeconds?: number;
  useServerProxy?: boolean;
  image?: string;
  entrypoint?: string[];
  env?: Record<string, string>;
  metadata?: Record<string, string>;
  timeoutSeconds?: number | null;
  workingDirectory?: string;
  resource?: Record<string, string>;
  skipHealthCheck?: boolean;
  readyTimeoutSeconds?: number;
  healthCheckPollingInterval?: number;
}
