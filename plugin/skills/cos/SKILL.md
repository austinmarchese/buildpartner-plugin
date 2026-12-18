---
name: cos
description: "Open your Chief of Staff on this computer."
disable-model-invocation: true
allowed-tools:
  - mcp__plugin_buildpartner_hosted__cos_app_status
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app")
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd")
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open")
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-open.cmd")
---

<!-- Directive 2275: one command for the local Chief of Staff window. The gate comes first. Spec 2277 A8.2: with the window off, it pairs the runner and opens the board in the browser, as 0.15.41 did. Spec 2277 A9.3: each branch's outcomes sit inside that branch. -->

# /buildpartner:cos

1. Call `cos_app_status` with `{}`.
2. If the tool is missing, errors, or answers anything other than `{ "local_app": true }`, run the board launcher once: `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open"`, or on Windows `"${CLAUDE_PLUGIN_ROOT}/bin/cos-open.cmd"`. Then, for that launcher's output only:
   - If the output starts with `OPENED`, say "Your Chief of Staff is open." and stop.
   - If it starts with `FALLBACK`, say the board opened in the browser, give the url after `FALLBACK`, and stop.
   - If it is anything else, or empty, run it once with the Bash or PowerShell tool: on Windows `"${CLAUDE_PLUGIN_ROOT}/bin/cos-open.cmd"`, on Mac and Linux `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open"`. If that also fails, give the member the board url to open themselves, https://www.buildpartner.ai/dashboard/chief-of-staff, and stop.
   This branch ends here. Step 3 and its wording never apply to it.
3. If `local_app` is true, run the window launcher once: `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app"`, or on Windows `"${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd"`. Then, for that launcher's output only:
   - If the output starts with `OPENED`, say "Your Chief of Staff is open in its own window." and stop.
   - If it starts with `FAILED`, say the window could not open, quote the reason after `FAILED`, and stop.
