# The Chief of Staff check where there is no sh: Windows without Git (issue 1914).
#
# hooks.json starts the check with one command that two shells read differently:
#   set "\"<#";sh ".../cos-guard.sh" #>;iex(gc -Raw ... this file);exit 1
#   - sh (Mac, Linux, Git Bash): \" is a quote inside the string, so <# is text. It runs
#     cos-guard.sh, whose exit code is the answer, and everything after the # is a comment.
#     This file is not read.
#   - PowerShell (Windows without Git Bash): "\" is a whole string, so <# starts a comment that
#     ends at #>. It runs this file. Its text is run, not the file, because Windows by default
#     refuses to run script files. exit 1 is reached only when this file didn't decide.
# The command must never name PowerShell's own input variable: PowerShell would then empty stdin
# before anything here runs, and the check would judge an empty call.
#
# With an sh after all, cos-guard.sh decides, as before. Without one the real check can't start.
# Then the call goes on only when nothing here says a Chief of Staff run is going, or that this
# session may come from one:
#   - the tool name has no backslash in it, because an escape (\u005f is an underscore) could hide
#     a name that this check looks for;
#   - BP_COS_TAINT is empty (the runner sets it for its own sessions);
#   - in every home folder that exists: no ~/.buildpartner/cos-run.json, and nothing in
#     cos-sessions or cos-taint. Any record refuses every session, because only the real check can
#     tell whether a session was forked from one that has a record;
#   - the call doesn't start a run (cos-run.json), use the Chief of Staff's list, or ask for the
#     canary, so no run can begin without the check;
#   - the call doesn't name the local store (~/.buildpartner/cos), when there is one, and doesn't
#     use run_plan when the list is kept on this computer (cos/settings.json).
# A folder it may not read, a call it can't read, and any error refuse. Exit 0 is the last line, so
# a file cut short never lets a call through. It only reads: no file is written, and the call is
# never printed.
#
# Plain ASCII only, and no "and-and" or "or-or" operators: Windows PowerShell 5.1 runs this.

$ErrorActionPreference = 'Stop'

function Stop-NoGit {
  [Console]::Error.WriteLine('BuildPartner.ai''s Chief of Staff check needs Git for Windows and couldn''t find it, so this action was stopped. To install it, open PowerShell and run: winget install --id Git.Git -e --source winget. Then quit and reopen Claude.')
  exit 2
}
function Stop-Broken {
  [Console]::Error.WriteLine('BuildPartner.ai''s Chief of Staff check couldn''t run, so this action was stopped. To fix it, open PowerShell and run: powershell -ExecutionPolicy Bypass -c "irm https://www.buildpartner.ai/install.ps1 -OutFile bp.ps1; .\bp.ps1; del bp.ps1". Then quit and reopen Claude.')
  exit 2
}
# Any letter case, the same in every language (Turkish has its own i).
function Test-Call($pattern) { [regex]::IsMatch($call, $pattern, 'IgnoreCase, CultureInvariant') }

try {
  # First, before anything reads stdin: sh gets the call exactly as Claude sent it.
  $sh = @(Get-Command sh -CommandType Application -ErrorAction SilentlyContinue)
  if ($sh.Count -gt 0) {
    $global:LASTEXITCODE = 1
    & $sh[0].Path "${env:CLAUDE_PLUGIN_ROOT}/hooks/cos-guard.sh"
    if ($LASTEXITCODE -eq 0) { exit 0 }
    if ($LASTEXITCODE -eq 2) { exit 2 }
    exit 1
  }

  $bytes = New-Object System.IO.MemoryStream
  [Console]::OpenStandardInput().CopyTo($bytes)
  $call = [System.Text.Encoding]::UTF8.GetString($bytes.ToArray())
  if (-not (Test-Call '"tool_name"\s*:')) { Stop-Broken }
  if (Test-Call '"tool_name"\s*:\s*"[^"\\]*\\') { Stop-NoGit }

  if ($env:BP_COS_TAINT) { Stop-NoGit }

  # Every home a run may have used. Git Bash can take HOMEDRIVE and HOMEPATH, a company's network drive.
  $homes = @(@($env:HOME, $env:USERPROFILE, $HOME, "${env:HOMEDRIVE}${env:HOMEPATH}") | Where-Object { $_ } | Select-Object -Unique | Where-Object { Test-Path -LiteralPath $_ -PathType Container })
  if ($homes.Count -eq 0) { Stop-Broken }
  $store = $false
  $local = $false
  foreach ($h in $homes) {
    # Listing, not Test-Path: a listing also shows a link to nowhere, and fails when it may not look.
    $names = @(Get-ChildItem -LiteralPath $h -Force -Filter '.buildpartner' | ForEach-Object { $_.Name })
    if ($names -notcontains '.buildpartner') { continue }
    $b = Join-Path $h '.buildpartner'
    if (-not (Test-Path -LiteralPath $b -PathType Container)) { Stop-Broken }
    $names = @(Get-ChildItem -LiteralPath $b -Force | ForEach-Object { $_.Name })
    if ($names -contains 'cos-run.json') { Stop-NoGit }
    foreach ($d in 'cos-sessions', 'cos-taint') {
      if ($names -contains $d) {
        if (@(Get-ChildItem -LiteralPath (Join-Path $b $d) -Force).Count -gt 0) { Stop-NoGit }
      }
    }
    if ($names -contains 'cos') {
      $store = $true
      if (@(Get-ChildItem -LiteralPath (Join-Path $b 'cos') -Force | ForEach-Object { $_.Name }) -contains 'settings.json') { $local = $true }
    }
  }

  if (Test-Call '"tool_name"\s*:\s*"[^"]*(cos_read|cos_save_|cos_card|bp_guard_canary)') { Stop-NoGit }
  if (Test-Call 'cos-run\.json') { Stop-NoGit }
  if ($local) {
    if (Test-Call '"tool_name"\s*:\s*"[^"]*run_plan') { Stop-NoGit }
  }
  if ($store) {
    # The same paths cos-guard.sh hands to the real check.
    if (Test-Call '\\u00[2-7]') { Stop-NoGit }
    if (Test-Call '\.buildpartner') {
      if (Test-Call '\.buildpartner([^A-Za-z0-9_/\\-]|$)|\.buildpartner[/\\]+(cos([^A-Za-z0-9_-]|$)|\.|"|$)|\.\.') { Stop-NoGit }
    }
  }
} catch {
  Stop-Broken
}
exit 0
