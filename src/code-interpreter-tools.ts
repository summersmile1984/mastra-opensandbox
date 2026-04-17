import { CodeInterpreter, SupportedLanguages, type SupportedLanguage } from "@alibaba-group/opensandbox-code-interpreter";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import type { OpenSandboxSandbox } from "./sandbox";
import { collectOutput } from "./utils";

const LANGUAGE_MAP: Record<string, SupportedLanguage> = {
  python: SupportedLanguages.PYTHON,
  javascript: SupportedLanguages.JAVASCRIPT,
  typescript: SupportedLanguages.TYPESCRIPT,
  java: SupportedLanguages.JAVA,
  go: SupportedLanguages.GO,
  bash: SupportedLanguages.BASH
};

export function createCodeInterpreterTools(sandbox: OpenSandboxSandbox) {
  let interpreter: CodeInterpreter | null = null;

  async function getInterpreter(): Promise<CodeInterpreter> {
    await sandbox.ensureRunning();

    if (!interpreter) {
      interpreter = await CodeInterpreter.create(sandbox.opensandbox);
    }

    return interpreter;
  }

  const runCode = createTool({
    id: "opensandbox_run_code",
    description:
      "Execute code in the OpenSandbox code interpreter. Supports Python, JavaScript, TypeScript, Java, Go, and Bash.",
    inputSchema: z.object({
      code: z.string().describe("Source code to execute"),
      language: z
        .enum(["python", "javascript", "typescript", "java", "go", "bash"])
        .default("python")
        .describe("Programming language"),
      sessionId: z.string().optional().describe("Existing code-interpreter context ID")
    }),
    outputSchema: z.object({
      result: z.string().nullable(),
      stdout: z.string(),
      stderr: z.string(),
      sessionId: z.string(),
      executionTimeMs: z.number().optional()
    }),
    execute: async ({ code, language, sessionId }) => {
      const ci = await getInterpreter();
      const targetLanguage = LANGUAGE_MAP[language ?? "python"];

      if (!targetLanguage) {
        throw new Error(`Unsupported language: ${language}`);
      }

      const context = sessionId
        ? await ci.codes.getContext(sessionId)
        : await ci.codes.createContext(targetLanguage);
      const execution = await ci.codes.run(code, {
        context,
        language: targetLanguage
      });

      return {
        result:
          execution.result.length > 0
            ? execution.result.map(item => item.text ?? "").join("")
            : null,
        stdout: collectOutput(execution.logs.stdout),
        stderr: collectOutput(execution.logs.stderr),
        sessionId: context.id ?? "",
        executionTimeMs: execution.complete?.executionTimeMs
      };
    }
  });

  const writeFile = createTool({
    id: "opensandbox_write_file",
    description: "Write a file inside the OpenSandbox container.",
    inputSchema: z.object({
      path: z.string().describe("Absolute file path inside the sandbox"),
      content: z.string().describe("File content")
    }),
    outputSchema: z.object({
      success: z.boolean(),
      path: z.string()
    }),
    execute: async ({ path, content }) => {
      await sandbox.ensureRunning();
      await sandbox.opensandbox.files.writeFiles([{ path, data: content }]);
      return { success: true, path };
    }
  });

  const readFile = createTool({
    id: "opensandbox_read_file",
    description: "Read a file inside the OpenSandbox container.",
    inputSchema: z.object({
      path: z.string().describe("Absolute file path inside the sandbox")
    }),
    outputSchema: z.object({
      path: z.string(),
      content: z.string()
    }),
    execute: async ({ path }) => {
      await sandbox.ensureRunning();
      const content = await sandbox.opensandbox.files.readFile(path);
      return { path, content };
    }
  });

  return { runCode, writeFile, readFile };
}
