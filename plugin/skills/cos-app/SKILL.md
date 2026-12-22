---
name: cos-app
description: "Open your Chief of Staff in its own window on this computer."
disable-model-invocation: true
allowed-tools:
  - mcp__plugin_buildpartner_hosted__cos_app_status
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app")
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --mark-ok)
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --make-app)
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd")
---

<!-- Issue 2209: opens the local Chief of Staff window. The gate comes first, so with the flag off nothing runs. -->

# /buildpartner:cos-app

1. Call `cos_app_status` with `{}`.
2. If the tool is missing, errors, or answers anything other than `{ "local_app": true }`, run nothing. Say exactly: "Your Chief of Staff board is at https://www.buildpartner.ai/dashboard/chief-of-staff", as a plain link the member opens in a normal tab. Then stop.
3. If `local_app` is true, run the launcher once: `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app"`, or on Windows `"${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd"`.
4. If the output starts with `OPENED`, say "Your Chief of Staff is open in its own window." If it starts with `FAILED`, say the window could not open and quote the reason after `FAILED`.
5. After `OPENED`, and only then, run `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --mark-ok` and say nothing about it.
6. After `OPENED`, and only then, on a Mac run `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --make-app`. If the output starts with `MADE`, say once: "Command Center is in the Applications folder inside your home folder. Drag it to your Dock to open it with one click." On `REFRESHED` or any other output, say nothing about it, the window is already open.
