// Issue 1974: the places where a company can set Claude's rules on this computer, and which rules make Claude leave our safety check out. The runner
// asks before each run. Reads only. https://code.claude.com/docs/en/managed-settings lists the places. Claude Code uses the first one that has a rule.
// Here a rule in any of them counts, so a run may be refused that Claude would have started with the check. Not covered: Claude Code under WSL that was
// told to follow the Windows rules (wslInheritsWindowsSettings).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { userInfo } from "node:os";
import { dirname, join, normalize, win32 } from "node:path";

const TIMEOUT_MS = 2500;
const MAC_DOMAIN = "com.anthropic.claudecode.plist";
const POLICIES = "SOFTWARE\\Policies";

function object(text) {
  try {
    const v = JSON.parse(text);
    if (v !== null && typeof v === "object" && !Array.isArray(v)) return v;
  } catch {
    // not JSON
  }
  return new Error("not a JSON object");
}

function userName() {
  try {
    return userInfo().username;
  } catch {
    return "";
  }
}

/** What `read` gives, null when nothing is there, or an Error when something is there and can't be read. */
function ifThere(read) {
  try {
    return read();
  } catch (e) {
    return e && e.code === "ENOENT" ? null : new Error("unreadable");
  }
}

/** The Settings value of <root>\SOFTWARE\Policies\ClaudeCode. reg.exe says "not there" and "not allowed" in the PC's own language, so the parent's list tells them apart. */
function registry(root, run, env) {
  const query = (key) => {
    const r = run(win32.join(env.SystemRoot || "C:\\Windows", "System32", "reg.exe"), ["query", key], { encoding: "utf8", timeout: TIMEOUT_MS, windowsHide: true });
    if (typeof r.status !== "number") throw new Error("reg.exe didn't run");
    return r.status === 0 ? String(r.stdout) : null;
  };
  let out;
  try {
    out = query(`${root}\\${POLICIES}\\ClaudeCode`);
  } catch (e) {
    return e;
  }
  if (out === null) {
    const parent = ifThere(() => query(`${root}\\${POLICIES}`));
    // Not everyone has a key of their own there. Everyone has the computer's.
    if (parent === null && root === "HKCU") return null;
    return typeof parent === "string" && !/\\ClaudeCode\s*$/im.test(parent) ? null : new Error("unreadable");
  }
  const at = /^[ \t]+Settings[ \t]+(REG_\w+)[ \t]*/im.exec(out);
  if (!at) return null;
  if (!/^REG_(EXPAND_)?SZ$/i.test(at[1])) return new Error("not text");
  // The value can hold line breaks. It ends at the next value or key.
  return object(out.slice(at.index + at[0].length).split(/\r?\n(?:[ \t]+\S.*?[ \t]+REG_\w+|HKEY_)/)[0]);
}

/** { rules, unread }: each set of company rules on this computer, and whether one is there that can't be read. `file` is the managed settings file. */
export function companyRules({ file, configDir, user, platform = process.platform, env = process.env, run = spawnSync, exists = existsSync }) {
  const text = (path) => ifThere(() => object(readFileSync(path, "utf8")));
  const found = [text(file)];
  const folder = join(dirname(file), "managed-settings.d");
  const names = ifThere(() => readdirSync(folder).filter((n) => n.endsWith(".json") && !n.startsWith(".")).sort());
  found.push(...(Array.isArray(names) ? names.map((n) => text(join(folder, n)) ?? new Error("a link to nowhere")) : [names]));
  // What the company set in claude.ai's admin console, as Claude Code last saved it.
  const saved = join(configDir, "remote-settings.json");
  found.push(ifThere(() => readFileSync(saved, "utf8").trim()) === "" ? null : text(saved));
  if (platform === "win32") {
    const computer = registry("HKLM", run, env);
    // Claude Code passes over a broken key of the person's own. Here it counts: reg.exe answers in the PC's own letters, which can break a good one.
    found.push(computer, computer instanceof Error ? null : registry("HKCU", run, env));
  }
  if (platform === "darwin") {
    for (const path of [`/Library/Managed Preferences/${user ?? userName()}/${MAC_DOMAIN}`, `/Library/Managed Preferences/${MAC_DOMAIN}`]) {
      if (!exists(path)) continue;
      const r = run("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", path], { encoding: "utf8", timeout: TIMEOUT_MS });
      found.push(r.status === 0 ? object(r.stdout) : new Error("unreadable"));
    }
  }
  return { rules: found.filter((f) => f !== null && !(f instanceof Error)), unread: found.some((f) => f instanceof Error) };
}

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
/** A lock counts unless it is a clear no: Claude Code reads one that it can't make sense of as locked. */
export const locked = (v) => v !== undefined && v !== null && v !== false && v !== "false";

/** Settings that start Claude without any plugin, or make it look for plugins in another folder. */
export function startsBare(settings) {
  const on = (v) => v !== undefined && v !== null && !/^(0|false|no|off|)$/i.test(String(v));
  return isObject(settings.env) && (on(settings.env.CLAUDE_CODE_SIMPLE) || on(settings.env.CLAUDE_CODE_SAFE_MODE) || on(settings.env.CLAUDE_CONFIG_DIR));
}

/** git's short SSH form, person@host:folder, as [host, folder], or null. */
const ssh = (url) => /^(?:[^@/:]+@)?([^@/:]{2,}):(?!\/\/)(.+)$/.exec(String(url ?? ""))?.slice(1) ?? null;

/** The host a marketplace is on, or null for one that is on none. */
function hostOf(source) {
  if (source.source === "github") return "github.com";
  if (source.source !== "git" && source.source !== "url") return null;
  const short = ssh(source.url);
  if (short) return short[0];
  try {
    return new URL(source.url).hostname || null;
  } catch {
    return null;
  }
}

const fits = (pattern, flags, text) => {
  try {
    return typeof text === "string" && new RegExp(pattern, flags).test(text);
  } catch {
    return false;
  }
};

/** Whether an entry of the allowed list names this marketplace, by Claude Code's own rules: exact, but for the patterns and a GitHub owner's "owner/*". */
function allows(entry, source) {
  if (!isObject(entry)) return false;
  // No pattern would fit everything, so it allows nobody. In blocks it stays: there it may mean us.
  if (entry.source === "hostPattern") return typeof entry.hostPattern === "string" && fits(entry.hostPattern, "", hostOf(source));
  if (entry.source === "pathPattern") return typeof entry.pathPattern === "string" && fits(entry.pathPattern, "", source.path);
  if (entry.source !== source.source) return false;
  if (source.source === "url") return entry.url === source.url;
  if (source.source === "file" || source.source === "directory") return entry.path === source.path;
  if (source.source === "github" && typeof entry.repo === "string" && entry.repo.endsWith("/*"))
    return String(source.repo).startsWith(entry.repo.slice(0, -1)) && entry.ref === source.ref && (entry.path === undefined || entry.path === source.path);
  const key = source.source === "github" ? "repo" : source.source === "git" ? "url" : null;
  return key !== null && entry[key] !== undefined && entry[key] === source[key] && entry.ref === source.ref && entry.path === source.path;
}

/** Whether an entry of the blocked list may mean this marketplace. Loose on purpose: letter case, the way it is written and a pinned version don't matter. */
function blocks(entry, source) {
  if (!isObject(entry)) return true;
  if (entry.source === "hostPattern") return fits(entry.hostPattern, "i", hostOf(source));
  if (entry.source === "pathPattern") return fits(entry.pathPattern, "i", source.path);
  const theirs = plainOf(entry);
  const ours = plainOf(source);
  if (theirs === "") return false;
  if (theirs.endsWith("/*")) return ours.includes(theirs.slice(0, -1));
  return ours.includes(theirs) || theirs.includes(ours);
}

/** A marketplace's address in one spelling: host/folder or a path, in lower case, without scheme, person, port, ".git" or a last slash. */
function plainOf({ source, repo, url, path }) {
  const tidy = (v) => v.toLowerCase().replace(/(\.git)?\/*$/, "");
  if (source === "github") return typeof repo === "string" ? tidy(`github.com/${repo}`) : "";
  if (typeof url === "string") {
    const short = ssh(url);
    if (short) return tidy(short.join("/"));
    return tidy(url.replace(/^[a-z+]+:\/\/(?:[^@/]*@)?/i, "").replace(/^([^/:]+):\d+/, "$1"));
  }
  return typeof path === "string" ? tidy(normalize(path).replace(/\\/g, "/")) : "";
}

/** Whether these settings name another place for one of our marketplaces than the one it was added from. Claude Code then doesn't load its plugins. */
export function moved(settings, names, from) {
  const same = (a, b) => ["source", "url", "repo", "ref", "path"].every((k) => a[k] === b[k]);
  const named = [settings.extraKnownMarketplaces, settings.additionalMarketplaces].filter(isObject);
  return names.some((name, i) => isObject(from[i]) && named.some((m) => isObject(m[name]) && !(isObject(m[name].source) && same(m[name].source, from[i]))));
}

/** Whether marketplace rules keep our plugin from loading. `from`: where each of ours was added from, null when that isn't known. */
function shutsOut(rules, from) {
  const allowed = rules.strictKnownMarketplaces ?? rules.allowedMarketplaces;
  const blocked = rules.blockedMarketplaces;
  if (allowed !== undefined && allowed !== null && !(Array.isArray(allowed) && from.every((s) => isObject(s) && allowed.some((e) => allows(e, s))))) return true;
  if (blocked === undefined || blocked === null) return false;
  return !Array.isArray(blocked) || (blocked.length > 0 && from.some((s) => !isObject(s) || blocked.some((e) => blocks(e, s))));
}

/** Why the company's rules keep Claude from starting with our safety check, as a fixed code, or null when they don't. */
export function refusal({ rules, unread }, name, from, marketplaces = []) {
  // Only a plain yes leaves it on: Claude Code also takes a list of versions here, and ours may not be on it.
  const off = ({ enabledPlugins }) => isObject(enabledPlugins) && Object.entries(enabledPlugins).some(([key, on]) => on !== true && on !== null && key.split("@")[0] === name);
  // policyHelper: a program of the company's own makes the rules, so nobody knows them before Claude starts.
  if (unread || rules.some((r) => r.policyHelper !== undefined && r.policyHelper !== null)) return "settings_unreadable";
  if (rules.some((r) => r.disableAllHooks === true || startsBare(r))) return "company_hooks_off";
  if (rules.some((r) => locked(r.allowManagedHooksOnly))) return "company_hooks_only";
  if (rules.some((r) => off(r) || shutsOut(r, from) || moved(r, marketplaces, from))) return "company_plugin_off";
  return null;
}
