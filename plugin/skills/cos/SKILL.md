---
name: cos
description: "Open your Chief of Staff on this computer."
disable-model-invocation: true
allowed-tools:
  - mcp__plugin_buildpartner_hosted__cos_app_status
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app")
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd")
  - PowerShell(& "${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd")
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --if-local)
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd" --if-local)
  - PowerShell(& "${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd" --if-local)
  - Bash(sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open")
  - Bash("${CLAUDE_PLUGIN_ROOT}/bin/cos-open.cmd")
  - PowerShell(& "${CLAUDE_PLUGIN_ROOT}/bin/cos-open.cmd")
---

<!-- Directive 2275: one command for the local Chief of Staff window. Spec 2539 LM12: a setting on this computer is read first, with no request; only when it is off does the gate come, before anything opens. Spec 2277 A8.2: with the window off, it pairs the runner and opens the board in the browser, as 0.15.41 did. Spec 2277 A9.3: each branch's outcomes sit inside that branch. -->

# /buildpartner:cos

When the words after the command start with `work on item`, the member copied them from a card on their list, so the list is already open. Don't open the window: skip the steps below and do what the rest of their words ask.

Otherwise:

1. Run `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app" --if-local` once, or on Windows `& "${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd" --if-local`. It reads a setting on this computer and makes no request. Then:
   - If the output is exactly `OFF`, nothing was opened. Go to step 2.
   - If it is `FAILED settings`, say exactly: "The settings file on this Mac can't be read. Run /buildpartner:cos-local on or /buildpartner:cos-local off to fix it." Then stop.
   - If it starts with `OPENED`, say "Your Chief of Staff is open in its own window." and stop.
   - If it starts with any other `FAILED`, say the window could not open, quote the reason after `FAILED`, and stop.
   - If it is empty or anything else, say the window could not open, and stop.
2. Call `cos_app_status` with `{}`.
3. If the tool is missing, errors, or its answer does not have `local_app` true, or on Windows the answer has `"windows": false`, run the board launcher once: `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open"`, or on Windows `& "${CLAUDE_PLUGIN_ROOT}/bin/cos-open.cmd"`. Then, for that launcher's output only:
   - If the output starts with `OPENED`, say "Your Chief of Staff is open." and stop.
   - If it starts with `FALLBACK`, say the board opened in the browser, give the url after `FALLBACK`, and stop.
   - If it is anything else, or empty, run it once with the Bash or PowerShell tool: on Windows `& "${CLAUDE_PLUGIN_ROOT}/bin/cos-open.cmd"`, on Mac and Linux `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-open"`. If that also fails, give the member the board url to open themselves, https://www.buildpartner.ai/dashboard/chief-of-staff, and stop.
   This branch ends here. Step 4 and its wording never apply to it. On a Mac the `windows` field changes nothing.
4. If `local_app` is true, run the window launcher once: `sh "${CLAUDE_PLUGIN_ROOT}/bin/cos-app"`, or on Windows `& "${CLAUDE_PLUGIN_ROOT}/bin/cos-app.cmd"`. Then, for that launcher's output only:
   - If the output starts with `OPENED`, say "Your Chief of Staff is open in its own window." and stop.
   - If it starts with `FAILED`, say the window could not open, quote the reason after `FAILED`, and stop.

The Windows commands above are for the PowerShell tool. With the Bash tool on Windows, leave out the `& ` in front.

## When the member asks for a change

Later in this conversation the member may ask to change a card or a person: snooze, finish, delete, assign, edit or add. This plugin's local `cos` server has one tool that changes cards and people: use that one. It can take a few seconds to appear after the window opens, so look for it again when they ask. If it isn't there, say exactly: "I can't change your cards from this chat. You can do it in your Chief of Staff window." Then stop. Never open the board or click through it to make the change yourself, in a browser or on their screen.
