---
name: cos
description: "Open your Chief of Staff board in its own window of your signed-in browser."
disable-model-invocation: true
allowed-tools:
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open")
---

<!-- Issue 2128: the v0 launcher. It holds no credential, writes no file and makes no MCP call. -->

# /buildpartner:cos

Launcher output: !`sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open"`

- If the launcher output above starts with `OPENED`, say "Your Chief of Staff is open." and stop.
- If it starts with `FALLBACK`, say the board opened in the browser and give the url after `FALLBACK`.
- If it is anything else, or empty (for example Windows with no Git Bash, where `sh` is missing), run it once with the Bash or PowerShell tool: on Windows `"${CLAUDE_PLUGIN_ROOT}/bin/cos-open.cmd"`, on Mac and Linux `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open"`. If that also fails, give the member the board url to open themselves: https://www.buildpartner.ai/dashboard/chief-of-staff
