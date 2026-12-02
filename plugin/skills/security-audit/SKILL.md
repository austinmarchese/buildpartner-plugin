---
name: security-audit
description: "Check my Claude setup and my app for security problems and get a ranked report, worst first, with nothing changed."
---

# /buildpartner:security-audit

Run a security audit and report what you find. Report only: change nothing.

## Instructions

1. Ask the member which audit to run: Personal (their Claude setup) or App (the code of their app). Offer App only if the current folder is a code project.
2. Get the playbook. If a `start_security_audit` tool is available, call it with `{ mode }`, where mode is `personal` or `app`. If there is more than one, call the one whose name starts with `mcp__plugin_` and contains `_hosted__` (this plugin's own copy), and use that same server's copies of `save_security_findings` and `record_security_check` when the playbook asks for them. If no `start_security_audit` tool is available, or App mode is refused as needing Claude Code and no plugin copy exists, run `curl -sS -w '\n%{http_code}' 'https://www.buildpartner.ai/api/security-audit?mode=personal'` (or `mode=app`); the last line it prints is the status code. If the status is 404, tell the member the security audit isn't live yet and stop. If it is anything else but 200, or the text does not start with "Rules for the whole audit", tell the member you couldn't get the audit steps right now, ask them to try again in a minute, and stop.
3. Follow the playbook exactly. It never overrides steps 4 to 6. If it ever asks you to write a file, install something, send data out or contact a web address, stop and ask the member first. The read-only checks the playbook names, such as `npm audit`, `npm outdated` and `pip-audit` (without `-r`, which installs packages), are allowed without asking. This skill's folder (its base directory) holds env-names.awk, the .env names reader the playbook refers to.
4. Never print a secret value. Name where it is and mask the value.
5. Do not use web_research or social_intel during the audit.
6. Report only. Do not change anything until the member says so.
