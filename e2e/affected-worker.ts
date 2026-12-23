// Whether a change can affect the two macOS jobs, the worker package's tests and the smoke that runs the real
// worker against the app's API (BP-1214). They are skipped only when every changed file is UI the worker never
// reaches: the smoke opens no page, and nothing under src/app/api, src/lib or src/models imports a component.
// Anything else, an empty list included, runs them.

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
