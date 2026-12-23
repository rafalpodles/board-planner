// Whether a change can affect the two macOS jobs, the worker package's tests and the smoke that runs the real
// worker against the app's API (BP-1214). They are skipped only when every changed file is UI the worker never
// reaches: the worker calls /api/* alone, and nothing under src/app/api, src/lib or src/models imports a
// component. The smoke's server readiness probe does render `/`; that a page or layout still renders in a
// production build is left to e2e_production_csp, which renders pages from one on every push and must stay
// ungated (a test in affected-worker.test.ts holds it). Anything else, an empty list included, runs them.

const UI_ONLY: readonly RegExp[] = [
  /^src\/components\//,
  /^src\/app\/(?!api\/)(?:.+\/)?(?:page|layout)\.tsx$/,
  /^src\/app\/(?!api\/).+\.test\.tsx?$/,
  /^\.claude\//,
  /\.css$/,
  /\.md$/,
];

const isUiOnly = (file: string) => !file.startsWith("worker/") && UI_ONLY.some((pattern) => pattern.test(file));

export function workerAffected(changedFiles: readonly string[]): boolean {
  return changedFiles.length === 0 || !changedFiles.every(isUiOnly);
}
