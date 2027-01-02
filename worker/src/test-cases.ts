/** What a source file says of the tests in it, read without running it. */
export interface TestCases {
  /** The name of every test that runs, as often as it is there. */
  names: string[];
  /** How many times something in it keeps a test from running. */
  turnedOff: number;
}

interface Language {
  files: RegExp;
  code: (text: string) => string;
  names: RegExp[];
  turnedOff: RegExp[];
  /** The same, where it stands in a comment. */
  turnedOffByComment?: RegExp[];
}

const UNNAMED = "a test named by an expression";

/** Without comments. Strings stay, since a test is named by one. */
function withoutSlashComments(text: string): string {
  let code = "";
  let quote = "";
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    if (quote) {
      code += char;
      if (char === "\\") code += text[(at += 1)] ?? "";
      else if (char === quote || (char === "\n" && quote !== "`")) quote = "";
      continue;
    }
    const next = text[at + 1];
    if (char === "/" && (next === "/" || next === "*")) {
      const end = next === "/" ? text.indexOf("\n", at) : text.indexOf("*/", at + 2);
      if (end === -1) break;
      code += next === "/" ? "" : " ";
      at = next === "/" ? end - 1 : end + 1;
      continue;
    }
    if (char === '"' || char === "'" || char === "`") quote = char;
    code += char;
  }
  return code;
}

const withoutHashComments = (text: string): string => text.replace(/("""|''')[\s\S]*?\1/g, '""').replace(/^[ \t]*#(?!\[).*$/gm, "");

const TITLE = `(?:"((?:\\\\.|[^"\\\\\\n])*)"|'((?:\\\\.|[^'\\\\\\n])*)'|\`((?:\\\\.|[^\`\\\\])*)\`)`;
const GROUP = "(?<![\\w$.])(?:it|test|describe|suite|context|specify)(?:\\.\\w+)*";
const CALL = "(?<![\\w$.])(?:it|test|specify)(?!(?:\\.\\w+)*\\.(?:skip|todo|fixme)\\b)";

const LANGUAGES: Language[] = [
  {
    files: /\.[cm]?[jt]sx?$/,
    code: withoutSlashComments,
    names: [
      new RegExp(`(?:${CALL}(?:\\.\\w+)*(?:<[^()\\n]{0,200}>)?|(?<![\\w$.])t\\.test)\\s*\\(\\s*${TITLE}`, "g"),
      new RegExp(`${CALL}(?:\\.\\w+)*\\.(?:each|for)\\b[^;]{0,20000}?[)\`]\\s*\\(\\s*${TITLE}`, "g"),
      new RegExp(`(?<![\\w$.])(?:it|test|specify)\\s*\\(\\s*(?=[\\w$])()`, "g"),
      new RegExp(`${CALL}(?:\\.\\w+)*\\.(?:each|for)\\b()`, "g"),
    ],
    turnedOff: [
      /(?<![\w$.])context\.(?:skip|only)\s*\(\s*["'`]/g,
      new RegExp(`(?<![\\w$.])(?:it|test|describe|suite|specify)(?:\\.\\w+)*\\.(?:skip|skipIf|runIf|todo|fixme|only|fails|failing)\\b`, "g"),
      new RegExp(`${GROUP}\\.(?:each|for)\\s*\\(\\s*\\[\\s*\\]\\s*\\)`, "g"),
      new RegExp(`${GROUP}\\s*\\(\\s*${TITLE}\\s*,\\s*\\{[^{}]{0,500}?\\b(?:skip|todo|only|fails|failing):\\s*(?:true\\b|!|["'\`])`, "g"),
      new RegExp(`${GROUP}\\s*\\(\\s*${TITLE}\\s*,\\s*(?:async\\s*)?\\(\\s*\\{[^{}]{0,200}?\\bskip\\b`, "g"),
      /(?<![\w$.])(?:xit|xtest|xdescribe|xcontext|xspecify|fit|fdescribe)(?:\.\w+)*\s*(?:\.(?:each|for)\b|\(\s*["'`A-Z])/g,
      /(?<![\w$.])(?:(?:t|ctx)\.skip\s*\(|(?:t|ctx|context|this)\.(?:skip|todo)\s*\(\s*(?:\)|["'`]))/g,
    ],
  },
  {
    files: /\.py$/,
    code: withoutHashComments,
    names: [/^[ \t]*(?:async[ \t]+)?def[ \t]+(test\w*)[ \t]*\(/gm],
    turnedOff: [/(?<![\w.])(?:pytest\.mark|unittest|mark)\.(?:skip|xfail|expectedFailure)\w*|\bpytest\.(?:skip|xfail|importorskip)\(|\bself\.skipTest\(|^[ \t]*__test__\s*=\s*False/gm],
  },
  {
    files: /\.go$/,
    code: withoutSlashComments,
    names: [/^func[ \t]+((?:Test|Benchmark|Fuzz|Example)\w*)[ \t]*\(/gm, /\bt\.Run\(\s*"((?:\\.|[^"\\\n])*)"/g],
    turnedOff: [/\b[tbf]\.(?:Skip|Skipf|SkipNow)\(/g],
    turnedOffByComment: [/^\/\/(?:go:build| ?\+build)[ \t]/gm],
  },
  {
    files: /\.rs$/,
    code: withoutSlashComments,
    names: [/#\[(?:\w+::)*test(?:\([^)]{0,500}\))?\][\s\S]{0,2000}?\bfn\s+(\w+)/g],
    turnedOff: [/#\[ignore\b/g],
  },
  {
    files: /\.(?:java|kt|groovy|scala)$/,
    code: withoutSlashComments,
    names: [
      /@(?:Test|ParameterizedTest|RepeatedTest|TestFactory|Property)\b[\s\S]{0,2000}?\b(?:void|fun|def)\s+(`[^`\n]+`|\w+)\s*\(/g,
      /(?<![\w$.])(?:it|test)\s*\(\s*"((?:\\.|[^"\\\n])*)"/g,
    ],
    turnedOff: [/@(?:Disabled\w*|Ignore)\b|@Test\s*\([^)]{0,500}?\benabled\s*=\s*false\b|(?<![\w$.])ignore\s*\(\s*"/g],
  },
  {
    files: /\.cs$/,
    code: withoutSlashComments,
    names: [/\[(?:Fact|Theory|Test|TestCase|TestMethod|DataTestMethod)\b[\s\S]{0,2000}?\b(?:void|Task|ValueTask)\s+(\w+)\s*\(/g],
    turnedOff: [/\[(?:Fact|Theory)\b[^\]]{0,500}?\bSkip\s*=|\[(?:Ignore|Explicit)\b/g],
  },
  {
    files: /\.rb$/,
    code: withoutHashComments,
    names: [/^[ \t]*(?:it|test|specify|scenario|example)[ \t(]+["'](.{1,1000}?)["']/gm, /^[ \t]*def[ \t]+(test_\w+)/gm],
    turnedOff: [/^[ \t]*(?:(?:xit|xdescribe|xcontext|xspecify|fit|fdescribe)[ \t(]+["'A-Z]|(?:skip|pending)(?:[ \t]*$|[ \t(]+["'])|(?:it|specify|scenario|example|describe|context)\b.*,[ \t]*skip:[ \t]*(?:true\b|["']))/gm],
  },
  {
    files: /\.php$/,
    code: withoutSlashComments,
    names: [/\bfunction\s+(test\w+)\s*\(/g, /#\[Test\][\s\S]{0,2000}?\bfunction\s+(?!test)(\w+)\s*\(/g, /(?<![\w$>])(?:it|test)\s*\(\s*["'](.{1,1000}?)["']\s*,/g],
    turnedOff: [/\bmarkTest(?:Skipped|Incomplete)\(|->skip\(\s*(?:\)|["'])/g],
  },
  {
    files: /\.swift$/,
    code: withoutSlashComments,
    names: [/\bfunc\s+(test\w*)\s*\(/g, /@Test\b[\s\S]{0,2000}?\bfunc\s+(?!test)(`[^`\n]+`|\w+)\s*\(/g],
    turnedOff: [/\bXCTSkip(?:If|Unless)?\b|@(?:Test|Suite)\b[^\n]{0,500}?\.disabled\(/g],
  },
  {
    files: /\.exs$/,
    code: withoutHashComments,
    names: [/^[ \t]*(?:test|property)[ \t(]+"((?:\\.|[^"\\\n])*)"/gm],
    turnedOff: [/@(?:module|describe)?tag\s+:?skip\b/g],
  },
  {
    files: /\.dart$/,
    code: withoutSlashComments,
    names: [/(?<![\w$.])(?:test|testWidgets)\s*\(\s*["'](.{1,1000}?)["']/g],
    turnedOff: [/\}\s*,\s*skip:\s*(?:true\b|["'])|@Skip\b/g],
  },
  {
    files: /\.(?:cc|cpp)$/,
    code: withoutSlashComments,
    names: [/\bTEST(?:_F|_P)?\(\s*(?:\w+)\s*,\s*(?!DISABLED_)(\w+)/g, /\bTEST_CASE\(\s*"((?:\\.|[^"\\\n])*)"/g],
    turnedOff: [/\bGTEST_SKIP\(|\bDISABLED_\w/g],
  },
];

/** Null for a language this does not read. */
export function testCasesIn(path: string, text: string): TestCases | null {
  const language = LANGUAGES.find(({ files }) => files.test(path));
  if (!language) return null;
  const code = language.code(text);
  const names = language.names.flatMap((pattern) =>
    [...code.matchAll(pattern)].map(([, ...titles]) => titles.find((title) => title) ?? UNNAMED),
  );
  const count = (within: string, patterns: RegExp[]) => patterns.reduce((found, pattern) => found + (within.match(pattern)?.length ?? 0), 0);
  return { names, turnedOff: count(code, language.turnedOff) + count(text, language.turnedOffByComment ?? []) };
}
