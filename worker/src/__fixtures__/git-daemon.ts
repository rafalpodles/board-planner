import { ChildProcess, execFileSync, spawn } from "node:child_process";
import { AddressInfo, createServer } from "node:net";

const freePort = (): Promise<number> =>
  new Promise((resolve) => {
    const probe = createServer();
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

/** Serves every repository under `dir` for push, because delivery refuses a local transport. */
export async function serveRepositories(dir: string, known: string): Promise<{ url: (name: string) => string; stop: () => void }> {
  const port = await freePort();
  const url = (name: string) => `git://127.0.0.1:${port}/${name}`;
  const daemon: ChildProcess = spawn(
    "git",
    ["daemon", "--export-all", "--enable=receive-pack", `--base-path=${dir}`, `--port=${port}`, "--listen=127.0.0.1", dir],
    { stdio: "ignore" },
  );
  for (let tries = 0; ; tries++) {
    try {
      execFileSync("git", ["ls-remote", url(known)], { stdio: "pipe" });
      return { url, stop: () => void daemon.kill() };
    } catch (error) {
      if (tries >= 50) {
        daemon.kill();
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
}
