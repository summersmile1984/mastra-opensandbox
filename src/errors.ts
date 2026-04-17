export class OpenSandboxProviderError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpenSandboxProviderError";
  }
}

export class OpenSandboxConnectionError extends OpenSandboxProviderError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "OpenSandboxConnectionError";
  }
}
