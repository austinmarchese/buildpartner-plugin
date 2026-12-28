---
name: cos-app
description: "Open your Chief of Staff in its own window on this computer."
disable-model-invocation: true
allowed-tools:
  - mcp__plugin_buildpartner_hosted__cos_app_status
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app")
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --mark-ok)
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --make-app)
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --if-local)
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd")
  - PowerShell(& "${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd")
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd" --if-local)
  - PowerShell(& "${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd" --if-local)
---

<!-- Issue 2209: opens the local Chief of Staff window. Spec 2539 LM12: a setting on this computer is read first, with no request; when it is off the gate comes next, so with the flag off nothing opens. -->

# /buildpartner:cos-app

1. Run `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --if-local` once, or on Windows `& "${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd" --if-local`. It reads a setting on this computer and makes no request. Then:
   - If the output is exactly `OFF`, nothing was opened. Go to step 2.
   - If it is `FAILED settings`, don't quote that reason. Say exactly: "The settings file on this Mac can't be read. Run /buildpartner:cos-local on or /buildpartner:cos-local off to fix it." Then stop.
   - For any other output, skip steps 2 to 4 and go to step 5 with it.
2. Call `cos_app_status` with `{}`.
3. If the tool is missing, errors, or the answer does not have `local_app` true, or on Windows the answer has `"windows": false`, run nothing. Say exactly: "Your Chief of Staff board is at https://www.buildpartner.ai/dashboard/chief-of-staff", as a plain link the member opens in a normal tab. Then stop.
4. If `local_app` is true, run the launcher once: `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app"`, or on Windows `& "${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd"`. On a Mac the `windows` field changes nothing.
5. If the output starts with `OPENED`, say "Your Chief of Staff is open in its own window." If it starts with `FAILED`, say the window could not open and quote the reason after `FAILED`. If it is empty or anything else, say the window could not open.
6. After `OPENED`, and only then, on a Mac or Linux (not on Windows) run `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --mark-ok` and say nothing about it.
7. After `OPENED`, and only then, on a Mac run `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --make-app`. If the output starts with `MADE`, say once: "Command Center is in the Applications folder inside your home folder. Drag it to your Dock to open it with one click." On `REFRESHED` or any other output, say nothing about it, the window is already open.

The Windows commands above are for the PowerShell tool. With the Bash tool on Windows, leave out the `& ` in front.
