@echo off
rem bp-node.cmd: the Windows twin of bp-node, for the tools server only.
rem
rem .mcp.json starts the tools server as "${CLAUDE_PLUGIN_ROOT}/bin/bp-node"
rem with no "sh" in front. On a Mac or Linux box that runs bp-node through its
rem #!/bin/sh line. On Windows, Claude Code finds this file instead (it looks
rem for bp-node plus each PATHEXT extension) and runs it through cmd.exe.
rem Windows has no sh on PATH unless Git's usr\bin was added to it, so
rem "command": "sh" left every Windows member with a tools server that failed
rem to connect (first seen Nov 3 2026, on a Windows dev install).
rem
rem Windows does not need bp-node's Node search: apps get PATH from the
rem registry however they are started, and the installer puts Node there
rem (winget). Hooks still go through "sh bp-node", because Claude Code runs
rem hook commands in Git Bash, which has sh.
rem
rem Usage (same as bp-node):  bp-node --server <script.mjs> [args...]  or  bp-node --npx <npx args...>  or  bp-node <script.mjs> [args...]

setlocal
rem A variable named ERRORLEVEL in the environment would hide the real code.
set "ERRORLEVEL="
rem npx must be called by its full path. npx.cmd finds npx-cli.js through
rem %~dp0, and `call "npx"` (a bare name in quotes) makes %~dp0 the current
rem folder, so npx died with "Cannot find module ...\node_modules\npm\bin\
rem npx-cli.js" from whatever project Claude was opened in (Nov 3 2026).
rem cmd searches PATH itself here. A second program such as `where` hands the
rem path back in one old code page, and a folder with other letters breaks
rem (issue 2136). It searches from this folder, so "." or an empty entry on
rem PATH never means the member's project. If that fails, nothing is searched or
rem started. popd comes before anything starts.
set "BP_NPX="
pushd "%~dp0" || goto npx
rem npx.exe covers Volta, whose shims are .exe files.
for %%p in (npx.cmd) do set "BP_NPX=%%~$PATH:p"
if not defined BP_NPX for %%p in (npx.exe) do set "BP_NPX=%%~$PATH:p"
set "BP_NODE="
for %%p in (node.exe) do set "BP_NODE=%%~$PATH:p"
rem An entry in quotes is only found without them, so a copy of PATH is searched
rem once more. These lines are jumped over, not put behind an "if": cmd fills in
rem PATH before it looks at the "if", and a line has a limit of 8191 characters.
if defined BP_NODE goto found
set "BP_PATH=%PATH:"=%"
if not defined BP_NPX for %%p in (npx.cmd) do set "BP_NPX=%%~$BP_PATH:p"
if not defined BP_NPX for %%p in (npx.exe) do set "BP_NPX=%%~$BP_PATH:p"
for %%p in (node.exe) do set "BP_NODE=%%~$BP_PATH:p"
:found
if not defined BP_NPX if exist "%ProgramFiles%\nodejs\npx.cmd" set "BP_NPX=%ProgramFiles%\nodejs\npx.cmd"
if not defined BP_NODE if exist "%ProgramFiles%\nodejs\node.exe" set "BP_NODE=%ProgramFiles%\nodejs\node.exe"
rem Last, a Node that is only there as a script: mise and others write node.cmd.
if not defined BP_NODE for %%p in (node.cmd) do set "BP_NODE=%%~$PATH:p"
if not defined BP_NODE for %%p in (node.bat) do set "BP_NODE=%%~$PATH:p"
popd
rem Without Node nothing is started: cmd would look for the bare name "node"
rem in the member's project first, and npx.cmd does the same.
if not defined BP_NODE set "BP_NPX="
if not defined BP_NODE goto npx

rem Every way out names its code. After a bare "exit /b" Windows told the caller 0,
rem even when node was missing (issue 2188). The two lines stay out of parentheses:
rem inside them %ERRORLEVEL% is filled in before node runs.
if /i "%~1"=="--npx" goto npx
if /i "%~1"=="--server" goto server
"%BP_NODE%" %*
exit /b %ERRORLEVEL%

rem Do not use %* or for here: the arguments arrive quoted, and inside "%*"
rem the quotes swap, so a folder like C:\Users\Sam (Work) or C:\Users\R&D breaks the file.
:server
"%BP_NODE%" %2 %3 %4 %5 %6 %7 %8 %9
exit /b %ERRORLEVEL%

:npx
if not defined BP_NPX (
  echo BuildPartner: npx was not found. Install Node.js LTS from https://nodejs.org, then restart Claude. 1>&2
  exit /b 1
)

rem Drop the leading --npx and pass the rest to npx unchanged.
for /f "tokens=1,* delims= " %%a in ("%*") do set "BP_ARGS=%%b"
call "%BP_NPX%" %BP_ARGS%
exit /b %ERRORLEVEL%
