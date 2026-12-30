// What the Chief of Staff runner does differently on Windows (issue 1430). Plain functions on Windows paths, so they can be tested anywhere.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { win32 } from "node:path";
import { newestFirst } from "../hooks/update-plan.mjs";

/**
 * The sh to start a check with. Git's installer puts git on the PATH but not sh, and only a command that Claude ran in Git Bash has sh there. So: "sh"
 * when the PATH has one, else the one in Git's own bin folder, which sets up the PATH that the check's other commands need. With none it is "sh" too:
 * that fails to start, and a check that can't start refuses the run.
 */
export function findSh(env = process.env, exists = existsSync) {
  const dirs = String(env.PATH || "").split(";").filter((d) => win32.isAbsolute(d));
  if (dirs.some((d) => exists(win32.join(d, "sh.exe")))) return "sh";
  const bins = [];
  if (env.CLAUDE_CODE_GIT_BASH_PATH) bins.push(win32.dirname(env.CLAUDE_CODE_GIT_BASH_PATH));
  for (const d of dirs) if (exists(win32.join(d, "git.exe"))) bins.push(win32.join(d, "..", "bin"));
  if (env.ProgramFiles) bins.push(win32.join(env.ProgramFiles, "Git", "bin"));
  if (env.LOCALAPPDATA) bins.push(win32.join(env.LOCALAPPDATA, "Programs", "Git", "bin"));
  for (const b of bins) if (win32.isAbsolute(b) && exists(win32.join(b, "sh.exe"))) return win32.join(b, "sh.exe");
  return "sh";
}

/** Whether findSh would really find an sh.exe: its plain "sh" also stands for "there is none" (issue 2154). */
export function shThere(env = process.env, exists = existsSync) {
  const dirs = String(env.PATH || "").split(";").filter((d) => win32.isAbsolute(d));
  return dirs.some((d) => exists(win32.join(d, "sh.exe"))) || findSh(env, exists) !== "sh";
}

/** Where the Claude desktop app keeps its own copies, see windowsDesktopCopies: its data folder, which the Microsoft Store package has elsewhere (issue 616). */
export function windowsDesktopRoots(env = process.env) {
  const roots = [];
  if (env.APPDATA) roots.push(`${env.APPDATA}/Claude/claude-code`);
  if (env.LOCALAPPDATA) roots.push(`${env.LOCALAPPDATA}/Packages/Claude_pzs8sxrjxfjjc/LocalCache/Roaming/Claude/claude-code`);
  return roots.map((r) => r.replace(/\\/g, "/"));
}

/** What is in those folders, as claudeCandidates takes it. The app puts claude.exe in <version>/<build>, and before October 2026 straight in <version>. */
export function windowsDesktopCopies(env = process.env) {
  const namesIn = (dir) => {
    try {
      return readdirSync(dir);
    } catch {
      return null;
    }
  };
  return windowsDesktopRoots(env).flatMap((root) => {
    const versions = namesIn(root);
    return versions ? [{ root, versions, builds: Object.fromEntries(newestFirst(versions).map((v) => [v, namesIn(`${root}/${v}`) ?? []])) }] : [];
  });
}

/** What Node can start for this claude: a .cmd needs a shell, so the program npm put beside it. Null when there is none. */
export function startable(file, exists = existsSync) {
  if (!/\.cmd$/i.test(file)) return file;
  const exe = win32.join(win32.dirname(file), "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe");
  return exists(exe) ? exe : null;
}

/**
 * Stops a child and everything it started. Windows has no process groups to signal and no gentle signal, so this is always the hard stop. A child that
 * ended is left alone: Windows may have given its number to another program.
 */
export function killTree(child, run = spawnSync, env = process.env) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  try {
    run(win32.join(env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/pid", String(child.pid), "/t", "/f"], { stdio: "ignore", windowsHide: true, timeout: 3000 });
  } catch {
    // the process itself is stopped below
  }
  child.kill("SIGKILL");
}
