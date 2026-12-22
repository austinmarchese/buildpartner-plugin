// Keeps the signed-in Chief of Staff window signed in when its server restarts. Plain ESM, Node built-ins only.
// One file in the member's own store folder (0600). It holds no usable token: each refresh token is sealed with a key made from the
// window id, and that id lives only in the browser's HttpOnly cookie. So the file alone opens nothing, and neither does the cookie
// without this file. BuildPartner.ai still checks the grant on every use, so a sign-out there ends it whatever is kept here.
// Any problem reading or writing means "not kept": the window then asks for a sign-in, as it did before.

import fs from "node:fs";
import path from "node:path";
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

const NAME = "window-sessions.json";
const MAX_KEPT = 8;
const MAX_BYTES = 128 * 1024;
const NAME_RE = /^[0-9a-f]{64}$/;

const nameOf = (id) => createHash("sha256").update(`bp cos window name v1|${id}`).digest("hex");
const keyOf = (id) => Buffer.from(hkdfSync("sha256", id, "bp cos window", "seal v1", 32));

/** The folder is a real folder of this user's (made private when missing), never a link. */
function folderOk(dir, make) {
  try {
    if (make) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(dir);
    return st.isDirectory() && (typeof process.getuid !== "function" || st.uid === process.getuid());
  } catch {
    return false;
  }
}

function readAll(dir) {
  let fd = null;
  try {
    if (!folderOk(dir, false)) return [];
    fd = fs.openSync(path.join(dir, NAME), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return [];
    const j = JSON.parse(fs.readFileSync(fd, "utf8"));
    if (!j || j.v !== 1 || !Array.isArray(j.windows)) return [];
    return j.windows.filter((w) => w && NAME_RE.test(w.name) && Number.isFinite(w.exp) && w.exp > Date.now() && typeof w.sealed === "string");
  } catch {
    return [];
  } finally {
    if (fd !== null) try { fs.closeSync(fd); } catch { /* already closed */ }
  }
}

function writeAll(dir, windows) {
  let tmp = null;
  try {
    if (!folderOk(dir, true)) return false;
    tmp = path.join(dir, `${NAME}.${randomBytes(8).toString("hex")}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, windows }), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, path.join(dir, NAME));
    return true;
  } catch {
    if (tmp) try { fs.unlinkSync(tmp); } catch { /* never written */ }
    return false;
  }
}

/** The kept sign-ins for one hosted origin: a token from one is never opened for another. */
export function sessionFile(dir, origin) {
  const aad = (name, exp) => Buffer.from(`${origin}|${name}|${exp}`, "utf8");
  return {
    keep(id, refresh, exp) {
      const name = nameOf(id);
      const iv = randomBytes(12);
      const c = createCipheriv("aes-256-gcm", keyOf(id), iv);
      c.setAAD(aad(name, exp));
      const sealed = Buffer.concat([iv, c.update(refresh, "utf8"), c.final(), c.getAuthTag()]).toString("base64url");
      return writeAll(dir, [...readAll(dir).filter((w) => w.name !== name), { name, exp, sealed }].slice(-MAX_KEPT));
    },
    /** { refresh, exp } for this window id, or null. */
    open(id) {
      const name = nameOf(id);
      const w = readAll(dir).find((x) => x.name === name);
      if (!w) return null;
      try {
        const raw = Buffer.from(w.sealed, "base64url");
        if (raw.length < 29) return null;
        const d = createDecipheriv("aes-256-gcm", keyOf(id), raw.subarray(0, 12), { authTagLength: 16 });
        d.setAAD(aad(name, w.exp));
        d.setAuthTag(raw.subarray(raw.length - 16));
        return { refresh: Buffer.concat([d.update(raw.subarray(12, raw.length - 16)), d.final()]).toString("utf8"), exp: w.exp };
      } catch {
        return null;
      }
    },
    drop(id) {
      const name = nameOf(id);
      const all = readAll(dir);
      if (all.some((w) => w.name === name)) writeAll(dir, all.filter((w) => w.name !== name));
    },
  };
}
