import { describe, it, expect } from "vitest";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const DRAWS_ITS_OWN_SVG: Record<string, string> = {
  "app/(app)/projects/[projectId]/dashboard/page.tsx": "the status donut",
  "components/insights/InsightsCharts.tsx": "the Insights charts",
  "components/sprints/VelocityChart.tsx": "the velocity bars",
  "components/shell/SetupGuide.tsx": "the progress ring",
  "components/ui/BrandIcon.tsx": "brand logos from simple-icons, and the Slack and webhook marks",
  "components/tasks/PullRequestBadge.tsx": "GitHub's pull request mark",
};

const SRC = join(__dirname, "..", "..");

const sources = (dir: string): string[] =>
  readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) ? [path] : [];
  });

const drawsSvg = (path: string) => /<svg[\s>]/.test(readFileSync(path, "utf8"));

describe("no file hand-draws an icon", () => {
  it("finds an inline <svg> only in the chart, brand and mark files", () => {
    const offenders = sources(SRC)
      .filter(drawsSvg)
      .map((path) => relative(SRC, path))
      .filter((path) => !(path in DRAWS_ITS_OWN_SVG));
    expect(offenders).toEqual([]);
  });

  it("lists no file that has stopped drawing one", () => {
    const stale = Object.keys(DRAWS_ITS_OWN_SVG).filter((path) => !drawsSvg(join(SRC, path)));
    expect(stale).toEqual([]);
  });
});
