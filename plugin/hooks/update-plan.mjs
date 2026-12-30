// Pure planning for the hourly plugin auto-update. No I/O: plugin-update.mjs
// reads the disk and passes what it found in, this file only builds strings.

const VERSION = /^\d+(\.\d+)*$/;

const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// A Windows path gets forward slashes: Git Bash may read a doubled backslash (\\\\server) as one.
const shPath = (p) => (typeof p !== "string" ? "" : /^([A-Za-z]:|\\)/.test(p) ? p.replace(/\\/g, "/") : p);

function compareVersionsDesc(a, b) {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const diff = (pb[i] || 0) - (pa[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

// Dotted numeric version names only, newest first.
export function newestFirst(names) {
  return names.filter((n) => VERSION.test(n)).sort(compareVersionsDesc);
}

const buildsOf = (builds, version) => ((builds || {})[version] || []).filter((b) => !b.startsWith(".")).sort();

// Where to look for `claude` after PATH, in order. On a Mac the Claude Desktop app
// keeps its own copy under Application Support, at
// <version>/<build>/claude.app/Contents/MacOS/claude, and older ones at <version>/claude.
// On Windows it's <version>/<build>/claude.exe since October 2026, and <version>/claude.exe before.
export function claudeCandidates({ home, platform, desktopVersions, desktopBuilds, desktop }) {
  const list = [];
  const h = home ? String(home) : "";
  if (platform === "win32") {
    if (h) list.push(`${h}/.local/bin/claude.exe`, `${h}/.local/bin/claude`);
    for (const { root, versions, builds } of desktop || []) {
      for (const v of newestFirst(versions)) list.push(...buildsOf(builds, v).map((b) => `${root}/${v}/${b}/claude.exe`), `${root}/${v}/claude.exe`);
    }
  } else {
    if (h) list.push(`${h}/.local/bin/claude`);
    list.push("/opt/homebrew/bin/claude", "/usr/local/bin/claude");
  }
  if (platform === "darwin" && h) {
    const root = `${h}/Library/Application Support/Claude/claude-code`;
    for (const v of newestFirst(desktopVersions || [])) {
      for (const b of buildsOf(desktopBuilds, v)) list.push(`${root}/${v}/${b}/claude.app/Contents/MacOS/claude`);
      list.push(`${root}/${v}/claude`);
    }
  }
  return [...new Set(list)];
}

// What the update asks claude, in order, for updateCommand() below and for update-run.mjs (no sh).
// `has`: the steps run only when `plugin list` shows one of these, so a plugin is updated, never added.
export const STEPS = [
  { run: "plugin marketplace update buildpartner" },
  { run: "plugin update buildpartner@buildpartner" },
  { has: ["buildpartner-team@buildpartner"], steps: [{ run: "plugin update buildpartner-team@buildpartner" }] },
  {
    has: ["bp-dev@bp-dev", "bp-dev-team@bp-dev"],
    steps: [
      { run: "plugin marketplace update bp-dev" },
      { has: ["bp-dev@bp-dev"], steps: [{ run: "plugin update bp-dev@bp-dev" }] },
      { has: ["bp-dev-team@bp-dev"], steps: [{ run: "plugin update bp-dev-team@bp-dev" }] },
    ],
  },
];

// The sh text the hook runs. Every step is independent (`;`), so one failing
// marketplace or plugin never skips the next. It never runs a nameless
// `plugin marketplace update`, `plugin install` or `marketplace add`.
// When throttleFile is given, the sh text records the check right after a
// claude has been found, so without one the next session start looks again.
// When lockFile is given, the sh text removes it on every way out and before the
// first real command. `command -p` finds rm even when PATH doesn't lead to it,
// and a system that keeps rm elsewhere has it on PATH.
export function updateCommand(candidates, throttleFile, lockFile) {
  const quoted = candidates.map(quote).join(" ");
  const lock = shPath(lockFile);
  const unlock = lock ? `command -p rm -f ${quote(lock)} 2>/dev/null || rm -f ${quote(lock)} 2>/dev/null;` : "";
  const stop = unlock ? `{ ${unlock} exit 0; };` : "exit 0;";
  const resolve =
    'c=$(command -v claude 2>/dev/null); ' +
    `[ -n "$c" ] || for p in ${quoted}; do [ -x "$p" ] && { c="$p"; break; }; done; ` +
    `[ -n "$c" ] || ${stop}`;
  const file = shPath(throttleFile);
  const stamp = file ? ` printf 1 > ${quote(file)} 2>/dev/null || ${stop}` : "";
  const has = (id) => `"$c" plugin list 2>/dev/null | grep -q '${id}'`;
  const line = (step) =>
    step.run ? `"$c" ${step.run} 2>/dev/null;` : `if ${step.has.map(has).join(" || ")}; then ${step.steps.map(line).join(" ")} fi;`;
  const steps = STEPS.map(line);
  return `${resolve}${stamp}${unlock && ` ${unlock}`} ${steps.join(" ")}`;
}
