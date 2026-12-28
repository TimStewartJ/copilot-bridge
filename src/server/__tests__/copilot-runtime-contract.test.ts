import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { isTransientBackendError } from "../backend-availability.js";
import { COMPUTER_USE_PLUGIN_NAME, resolveComputerUsePlugin } from "../computer-use-plugin.js";
import { isStaleAgentSessionError } from "../session-runner.js";

const require = createRequire(import.meta.url);

// Launching the pinned CLI lives in copilot-cli-launch.native.test.ts.
describe("installed Copilot package contract", () => {
  const sdkPackageJsonPath = fileURLToPath(new URL("../package.json", import.meta.resolve("@microsoft/copilot-sdk")));
  const cliPackageJsonPath = join(dirname(require.resolve("@github/copilot/npm-loader.js")), "package.json");

  it("pins a stable or preview SDK and the CLI it declares", () => {
    expect(sdkPackageJsonPath, "No installed @microsoft/copilot-sdk package.json found.").toBeTruthy();
    expect(cliPackageJsonPath, "No installed @github/copilot package.json found.").toBeTruthy();
    const packageJson = JSON.parse(readFileSync(sdkPackageJsonPath!, "utf-8")) as {
      version?: string;
      copilotCliVersion?: string;
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    const cliPackageJson = JSON.parse(readFileSync(cliPackageJsonPath!, "utf-8")) as {
      version?: string;
    };
    expect(packageJson.version).toMatch(/^\d+\.\d+\.\d+(-preview\.\d+)?$/);
    expect(packageJson.copilotCliVersion).toBe(cliPackageJson.version);
    expect(packageJson.dependencies).not.toHaveProperty("@github/copilot");
    expect(packageJson.optionalDependencies).toMatchObject({
      "@microsoft/copilot-sdk-linux-x64": packageJson.version,
      "@microsoft/copilot-sdk-win32-x64": packageJson.version,
      "@microsoft/copilot-sdk-darwin-arm64": packageJson.version,
    });
  });

  // Fails when the SDK gets its own vscode-jsonrpc copy, breaking the Bridge's instanceof check.
  it("recognises a closed connection raised by the SDK's vscode-jsonrpc", () => {
    const sdkRequire = createRequire(sdkPackageJsonPath!);
    const { ConnectionError, ConnectionErrors } = sdkRequire("vscode-jsonrpc/node") as typeof import("vscode-jsonrpc/node");
    const closed = new ConnectionError(ConnectionErrors.Closed, "Connection is closed.");
    expect(isStaleAgentSessionError(closed)).toBe(true);
    expect(isTransientBackendError(closed)).toBe(true);
  });

  // Verified for win32-x64 only; the other platform packages have not been inspected.
  it.runIf(process.platform === "win32")("ships the Computer Use plugin the Bridge loads per session", () => {
    const status = resolveComputerUsePlugin();
    expect(status.reason).toBeUndefined();
    expect(status.available).toBe(true);

    const pluginDirectory = status.pluginDirectory!;
    expect(existsSync(join(pluginDirectory, "plugin.json")), "plugin.json is missing from the plugin root").toBe(true);
    const mcpConfig = JSON.parse(readFileSync(join(pluginDirectory, "mcp.json"), "utf-8")) as {
      mcpServers?: Record<string, { type?: string; command?: string; cwd?: string }>;
    };
    const server = mcpConfig.mcpServers?.[COMPUTER_USE_PLUGIN_NAME];
    expect(server?.type).toBe("stdio");
    const cwd = (server!.cwd ?? "${PLUGIN_ROOT}").replace("${PLUGIN_ROOT}", pluginDirectory);
    const command = resolve(cwd, server!.command!.replace("${PLUGIN_ROOT}", pluginDirectory));
    expect(existsSync(command), `${command} is missing`).toBe(true);
  });
});
