// D7b: makes ~/Applications/Command Center.app, a Dock launcher for the local Chief of Staff window.
// Issue 2539: the app is also the only thing that posts Mac notifications. Each start first runs Contents/Resources/cos-notify-take.sh on the
// request queue: it shows what is waiting, or, with nothing waiting, does what a click does.
// What a click does: test that the plugin's bin/cos-app and node still exist, then run /bin/sh <plugin>/bin/cos-app (the same launch the
// cos-app skill makes). If a path is gone it shows one refresh dialog and starts nothing.
// Safety: darwin only; it writes only <home>/Applications/Command Center.app and one temp sibling beside it; it never follows a symlink,
// never touches an app without our marker, and replaces the old app by rename with a rollback. It runs only osacompile, sips, iconutil, plutil
// and codesign, by bare name, with no shell. codesign is the last step and signs ad hoc: our own changes break the signature osacompile made.
// No sudo, no network, no xattr or spctl. No key, code, token or cookie goes into the app.
// Output: one line, MADE <app>, REFRESHED <app> or FAILED <reason> (mac-only, not-ours, symlink, unsafe-folder, osacompile-failed, write-failed, codesign-failed).
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const APP_NAME = "Command Center.app";
const PREVIOUS = "previous.app";
const MARKER_REL = join("Contents", "Resources", "buildpartner-command-center.json");
const MARKER = '{"made_by":"buildpartner","kind":"command-center-app","v":2}\n';
const BUNDLE_ID = "ai.buildpartner.command-center";
const TAKE_NAME = "cos-notify-take.sh";
const REFRESH_TEXT = "Command Center needs a refresh. Open Claude Code and run /buildpartner:cos-app once.";
const OPEN_FAIL_TEXT = "Command Center couldn't open. Run /buildpartner:cos-app in Claude Code to see why.";

const TEMPLATE = [
  'property cosApp : "@@COS_APP@@"',
  'property orphanMark : "@@ORPHAN_MARK@@"',
  'property okMark : "@@OK_MARK@@"',
  'property queueDir : "@@QUEUE@@"',
  "",
  "on run",
  "\tdrain()",
  "end run",
  "",
  "on reopen",
  "\tdrain()",
  "end reopen",
  "",
  "on drain()",
  '\tset out to ""',
  "\ttry",
  `\t\tset out to do shell script "/bin/sh " & quoted form of (POSIX path of (path to resource "${TAKE_NAME}")) & " " & quoted form of queueDir`,
  "\tend try",
  '\tif out is "-" then return',
  '\tif out is "" then',
  "\t\topenWindow()",
  "\t\treturn",
  "\tend if",
  "\trepeat with oneLine in paragraphs of out",
  '\t\tdisplay notification (contents of oneLine) with title "Chief of Staff"',
  "\tend repeat",
  "\tdelay 1",
  "end drain",
  "",
  "on openWindow()",
  "\ttry",
  '\t\tset r to do shell script "test -f " & quoted form of cosApp & " && test ! -e " & quoted form of orphanMark & " && find " & quoted form of okMark & " -mtime -7 2>/dev/null | grep -q . || exit 99; /bin/sh " & quoted form of cosApp',
  '\t\tif r does not start with "OPENED" then',
  `\t\t\tdisplay dialog "${OPEN_FAIL_TEXT}" buttons {"OK"} default button "OK" with icon caution`,
  "\t\tend if",
  "\ton error number errNum",
  "\t\tif errNum is 99 then",
  `\t\t\tdisplay dialog "${REFRESH_TEXT}" buttons {"OK"} default button "OK" with icon caution`,
  "\t\telse",
  `\t\t\tdisplay dialog "${OPEN_FAIL_TEXT}" buttons {"OK"} default button "OK" with icon caution`,
  "\t\tend if",
  "\tend try",
  "end openWindow",
  "",
].join("\n");

/** An AppleScript string literal's contents: a backslash and a double quote are escaped, nothing else. */
const esc = (s) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
const source = (cosApp, orphanMark, okMark, queueDir) =>
  TEMPLATE.replace("@@COS_APP@@", () => esc(cosApp)).replace("@@ORPHAN_MARK@@", () => esc(orphanMark)).replace("@@OK_MARK@@", () => esc(okMark)).replace("@@QUEUE@@", () => esc(queueDir));

/** The tools this module may run, by bare name. Synchronous, spawnSync shaped, never through a shell. */
const defaultRun = (cmd, args, o = {}) => spawnSync(cmd, args, { input: o.input, encoding: "utf8", timeout: 60_000, shell: false });

class Refusal extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}

const lstat = (p) => {
  try {
    return lstatSync(p);
  } catch {
    return null;
  }
};

/** Throws symlink when any entry under dir (any depth) is a symlink. */
function refuseLinks(dir) {
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new Refusal("symlink");
    if (st.isDirectory()) refuseLinks(p);
  }
}

function isOurs(app) {
  try {
    const parsed = JSON.parse(readFileSync(join(app, MARKER_REL), "utf8"));
    const keys = Object.keys(parsed ?? {}).sort().join(",");
    return keys === "kind,made_by,v" && parsed.made_by === "buildpartner" && parsed.kind === "command-center-app" && (parsed.v === 1 || parsed.v === 2);
  } catch {
    return false;
  }
}

/** Nothing in the app is world-writable. */
function tighten(p) {
  const st = lstatSync(p);
  if (st.isSymbolicLink()) return;
  if (st.mode & 0o022) chmodSync(p, st.mode & ~0o022);
  if (st.isDirectory()) for (const n of readdirSync(p)) tighten(join(p, n));
}

/** The BuildPartner.ai icon as applet.icns, from the PNG the plugin ships. Any failure keeps osacompile's icon. */
function putIcon(run, png, tmp, app) {
  try {
    if (!existsSync(png)) return;
    const set = join(tmp, "AppIcon.iconset");
    mkdirSync(set);
    const sizes = [[16, "16x16"], [32, "16x16@2x"], [32, "32x32"], [64, "32x32@2x"], [128, "128x128"], [256, "128x128@2x"], [256, "256x256"], [512, "256x256@2x"], [512, "512x512"]];
    for (const [px, name] of sizes) {
      const r = run("sips", ["-z", String(px), String(px), png, "--out", join(set, `icon_${name}.png`)], {});
      if (!r || r.status !== 0) return;
    }
    const icns = join(tmp, "applet.icns");
    const r = run("iconutil", ["-c", "icns", "-o", icns, set], {});
    if (!r || r.status !== 0 || !existsSync(icns)) return;
    copyFileSync(icns, join(app, "Contents", "Resources", "applet.icns"));
  } catch {
    // keep osacompile's icon
  }
}

/**
 * macOS draws the stock script icon while Info.plist names CFBundleIconName, because that name points into Assets.car. Both go, so the
 * applet.icns written by putIcon is the icon the Dock shows. A failed plutil leaves the plist as it was; the app still opens.
 */
function dropStockIcon(run, app) {
  try {
    run("plutil", ["-remove", "CFBundleIconName", join(app, "Contents", "Info.plist")], {});
  } catch {
    // keep the plist as it is
  }
  try {
    rmSync(join(app, "Contents", "Resources", "Assets.car"), { force: true });
  } catch {
    // best effort
  }
}

/** A temp folder younger than this may belong to a make that is still running (each tool has 60 seconds). */
const TEMP_STALE_MS = 10 * 60_000;

/** The member's app is only in this working folder: the swap failed and so did putting the app back. Such a folder is kept. */
const holdsTheApp = (tmp, app) => !!lstat(join(tmp, PREVIOUS)) && !lstat(app);

/** Leftover temp folders from a make that was cut off: real folders named exactly .Command Center.app.tmp-<12 hex>, never a symlink. */
function sweepTemps(appsDir) {
  try {
    for (const n of readdirSync(appsDir)) {
      if (!/^\.Command Center\.app\.tmp-[0-9a-f]{12}$/.test(n)) continue;
      const p = join(appsDir, n);
      const st = lstat(p);
      if (st && st.isDirectory() && !st.isSymbolicLink() && Date.now() - st.mtimeMs > TEMP_STALE_MS && !holdsTheApp(p, join(appsDir, APP_NAME))) rmSync(p, { recursive: true, force: true });
    }
  } catch {
    // best effort
  }
}

/** Whether ~/Applications is there. Throws when it is not a safe place to put an app. */
function folderThere(dir, getuid) {
  const st = lstat(dir);
  if (!st) return false;
  if (st.isSymbolicLink()) throw new Refusal("symlink");
  if (!st.isDirectory()) throw new Refusal("write-failed");
  // A folder another account owns, or one others can write to.
  if ((typeof getuid === "function" && st.uid !== getuid()) || st.mode & 0o022) throw new Refusal("unsafe-folder");
  return true;
}

/** Whether an app of ours is in place. Throws for a symlink, or for anything there that isn't ours. */
function appThere(app) {
  const st = lstat(app);
  if (!st) return false;
  if (st.isSymbolicLink()) throw new Refusal("symlink");
  if (st.isDirectory()) refuseLinks(app);
  if (!st.isDirectory() || !isOurs(app)) throw new Refusal("not-ours");
  return true;
}

export function makeApp(opts = {}) {
  const home = opts.home ?? homedir();
  const platform = opts.platform ?? process.platform;
  const run = opts.run ?? defaultRun;
  const pluginRoot = opts.pluginRoot ?? resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const getuid = opts.getuid ?? process.getuid?.bind(process);
  if (platform !== "darwin") return "FAILED mac-only";

  const appsDir = join(home, "Applications");
  const finalApp = join(appsDir, APP_NAME);
  let tmp = null;
  try {
    const there = folderThere(appsDir, getuid);
    appThere(finalApp);

    if (!there) {
      try {
        mkdirSync(appsDir, { mode: 0o755 });
        chmodSync(appsDir, 0o755);
      } catch (e) {
        // Another make may have made it since. It is held to the same rules.
        if (e?.code !== "EEXIST" || !folderThere(appsDir, getuid)) throw e;
      }
    }
    sweepTemps(appsDir);
    tmp = join(appsDir, `.${APP_NAME}.tmp-${randomBytes(6).toString("hex")}`);
    mkdirSync(tmp, { mode: 0o700 });
    const built = join(tmp, APP_NAME);

    let compiled;
    try {
      const store = join(home, ".buildpartner", "cos");
      compiled = run("osacompile", ["-o", built], { input: source(join(pluginRoot, "bin", "cos-app"), join(pluginRoot, ".orphaned_at"), join(store, "app-ok"), join(store, "notify", "queue")) });
    } catch {
      throw new Refusal("osacompile-failed");
    }
    if (!compiled || compiled.status !== 0 || !lstat(built)) throw new Refusal("osacompile-failed");

    try {
      mkdirSync(join(built, "Contents", "Resources"), { recursive: true });
      writeFileSync(join(built, MARKER_REL), MARKER, { mode: 0o644 });
      // From beside this file: it ships with the maker, and the signature below seals it into the app.
      writeFileSync(join(built, "Contents", "Resources", TAKE_NAME), readFileSync(join(dirname(fileURLToPath(import.meta.url)), TAKE_NAME)), { mode: 0o644 });
      dropStockIcon(run, built);
      putIcon(run, join(pluginRoot, "cos-local", "icon-512.png"), tmp, built);
      // macOS lists an app under Notifications by its identifier; osacompile gives an applet none.
      const named = run("plutil", ["-replace", "CFBundleIdentifier", "-string", BUNDLE_ID, join(built, "Contents", "Info.plist")], {});
      if (!named || named.status !== 0) throw new Error("plutil");
      tighten(built);
    } catch {
      throw new Refusal("write-failed");
    }

    // Last: nothing inside the app changes after it is signed. A failed signing leaves the old app where it is.
    let signed;
    try {
      signed = run("codesign", ["--force", "--sign", "-", built], {});
    } catch {
      throw new Refusal("codesign-failed");
    }
    if (!signed || signed.status !== 0) throw new Refusal("codesign-failed");

    // Looked at again here: another make may have put its app in place since the start.
    const existed = appThere(finalApp);
    // Replace by rename. An existing app moves aside first, and comes back if the new one cannot take its place.
    try {
      if (existed) {
        const aside = join(tmp, PREVIOUS);
        renameSync(finalApp, aside);
        try {
          renameSync(built, finalApp);
        } catch (e) {
          renameSync(aside, finalApp);
          throw e;
        }
      } else {
        renameSync(built, finalApp);
      }
    } catch {
      throw new Refusal("write-failed");
    }
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      // the app is in place; a later make sweeps this folder
    }
    return `${existed ? "REFRESHED" : "MADE"} ${finalApp}`;
  } catch (e) {
    if (tmp && !holdsTheApp(tmp, finalApp)) {
      try {
        rmSync(tmp, { recursive: true, force: true });
      } catch {
        // best effort
      }
    }
    return `FAILED ${e instanceof Refusal ? e.reason : "write-failed"}`;
  }
}
