---
name: cos-app
description: "Open your Chief of Staff in its own window on this computer."
disable-model-invocation: true
allowed-tools:
  - mcp__plugin_buildpartner_hosted__cos_app_status
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app")
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd")
---

<!-- Issue 2209: opens the local Chief of Staff window. The gate comes first, so with the flag off nothing runs. -->

# /buildpartner:cos-app

1. Call `cos_app_status` with `{}`.
2. If the tool is missing, errors, or answers anything other than `{ "local_app": true }`, say exactly: "The Chief of Staff window on this computer isn't turned on for your account yet. /buildpartner:cos opens your board in the browser." Then stop and run nothing.
3. If `local_app` is true, run the launcher once: `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app"`, or on Windows `"${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd"`.
4. If the output starts with `OPENED`, say "Your Chief of Staff is open in its own window." If it starts with `FAILED`, say the window could not open, quote the reason after `FAILED`, and point to `/buildpartner:cos`.
