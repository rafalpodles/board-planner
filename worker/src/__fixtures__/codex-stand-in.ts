import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { AddressInfo } from "node:net";
import { delimiter, join } from "node:path";
import { SANDBOX_COMMAND } from "../sandbox.js";

export const CODEX = (process.env.PATH ?? "").split(delimiter).map((dir) => join(dir, "codex")).find((path) => existsSync(path));

const PROFILE = `(version 1)(allow default)
(deny process-exec (literal "/usr/bin/security"))
(deny file-read* file-write* (regex #"/Library/Keychains/") (regex #"^/Users/[^/]+/\\.(codex|agents)(/|$)"))
(deny mach-lookup (global-name "com.apple.SecurityServer"))
(deny network-outbound (remote ip))
(allow network-outbound (remote ip "localhost:*"))`;

/**
 * What the installed Codex sends its API when it is started with these arguments. The API is a stand-in
 * here, and the profile keeps the CLI off the network, the Keychain and the operator's own home.
 */
export async function promptFromCodex(args: string[], options: { cwd: string; home: string; tmp: string; codexHome: string }): Promise<string> {
  const asked: string[] = [];
  const api = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (request.url === "/v1/responses") asked.push(Buffer.concat(chunks).toString());
      response.writeHead(400, { "content-type": "application/json" });
      response.end('{"error":{"message":"stand-in","type":"invalid_request_error"}}');
    });
  });
  await new Promise<void>((ready) => api.listen(0, "127.0.0.1", ready));
  const url = `http://127.0.0.1:${(api.address() as AddressInfo).port}/v1`;
  const provider = ["-c", `model_providers.standin={name="standin",base_url="${url}",wire_api="responses"}`, "-c", 'model_provider="standin"'];
  try {
    const child = spawn(SANDBOX_COMMAND, ["-p", PROFILE, CODEX!, ...provider, ...args], {
      cwd: options.cwd,
      stdio: "ignore",
      timeout: 45_000,
      env: { PATH: "/usr/bin:/bin", HOME: options.home, TMPDIR: options.tmp, CODEX_HOME: options.codexHome },
    });
    await new Promise((ended) => child.on("close", ended));
  } finally {
    api.close();
  }
  if (asked.length === 0) throw new Error("codex asked its API nothing");
  return asked.join("\n");
}
