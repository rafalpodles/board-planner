import { spawn, spawnSync } from "node:child_process";
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * @param {string} dockerfile
 * @returns {Record<string, string>}
 */
export function runnerEnvironment(dockerfile) {
  const lines = dockerfile.split("\n");
  const lastStage = lines.findLastIndex((line) => /^FROM\s/i.test(line));
  const env = {};
  for (const line of lines.slice(lastStage + 1)) {
    const match = /^ENV\s+([A-Za-z_][A-Za-z0-9_]*)=(\S*)\s*$/.exec(line.trim());
    if (match && !match[2].includes("$")) env[match[1]] = match[2];
  }
  return env;
}

const root = join(fileURLToPath(import.meta.url), "..", "..");
const distDir = process.env.NEXT_DIST_DIR || ".next";
const standalone = join(root, distDir, "standalone");

function build() {
  const built = spawnSync("npm", ["run", "build"], {
    cwd: root,
    stdio: "inherit",
    env: { ...process.env, BUILD_STANDALONE: "1" },
  });
  if (built.status !== 0) process.exit(built.status ?? 1);

  cpSync(join(root, "public"), join(standalone, "public"), { recursive: true });
  cpSync(join(root, distDir, "static"), join(standalone, distDir, "static"), { recursive: true });
}

function start() {
  const image = runnerEnvironment(readFileSync(join(root, "Dockerfile"), "utf8"));
  const child = spawn(process.execPath, [join(standalone, "server.js")], {
    cwd: standalone,
    stdio: "inherit",
    env: { ...process.env, ...image, PORT: process.env.PORT ?? image.PORT },
  });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("exit", (code) => process.exit(code ?? 1));
}

// Without arguments it builds and starts; `--build` stops after the build, `--start` runs one already built
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv[2] !== "--start") build();
  if (process.argv[2] !== "--build") start();
}
