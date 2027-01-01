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

# A path in lower case with forward slashes and its . and .. worked out.
function Get-CanonicalPath($path) {
  $p = $path.Replace('\', '/')
  $drive = ''
  if ($p -match '^([A-Za-z]):(.*)$') {
    $drive = $Matches[1].ToLowerInvariant() + ':'
    $p = $Matches[2]
  }
  $segments = New-Object 'System.Collections.Generic.List[string]'
  foreach ($s in ($p -split '/')) {
    if ($s -eq '' -or $s -eq '.') { continue }
    if ($s -eq '..') {
      if ($segments.Count -gt 0) { $segments.RemoveAt($segments.Count - 1) }
      continue
    }
    $segments.Add($s.ToLowerInvariant())
  }
  if ($drive -ne '') { return $drive + '/' + ($segments -join '/') }
  if ($p.StartsWith('/')) { return '/' + ($segments -join '/') }
  return $segments -join '/'
}

# Whether one word of a search is a home folder or a folder above one.
function Test-HomeReach($word, $cwd, $homes) {
  $w = $word.Trim('"').Trim("'")
  if ($w -eq '') { return $false }
  if ($w -match '^/[A-Za-z0-9](?:[-:].*)?$') { return $false }
  $w = ($w -replace '\*+$', '').Replace('\', '/')
  while ($w.Length -gt 1 -and $w.EndsWith('/')) { $w = $w.Substring(0, $w.Length - 1) }
  if ($w -eq '') { return $false }
  $mark = '^(?:~|\$HOME|\$\{HOME\}|\$env:HOME|\$\{env:HOME\}|\$env:USERPROFILE|\$\{env:USERPROFILE\}|%USERPROFILE%)(?=/|$)'
  $here = ''
  if ($cwd -ne '') {
    $c = $cwd.Replace('\', '/')
    while ($c.Length -gt 1 -and $c.EndsWith('/')) { $c = $c.Substring(0, $c.Length - 1) }
    $here = Get-CanonicalPath $c
  }
  foreach ($h in $homes) {
    $hc = Get-CanonicalPath ($h.Replace('\', '/'))
    $p = $w
    if ($p -match $mark) {
      $p = $hc + $p.Substring($Matches[0].Length)
    } elseif (-not ($p -match '^[A-Za-z]:' -or $p.StartsWith('/'))) {
      if ($here -eq '') { continue }
      $p = $here + '/' + $p
    }
    $r = Get-CanonicalPath $p
    if ($r -eq '/') { return $true }
    if ($r.EndsWith('/')) {
      if ($hc.StartsWith($r)) { return $true }
    } elseif ($hc -eq $r -or $hc.StartsWith($r + '/')) {
      return $true
    }
  }
  return $false
}

# Whether rg, ag or ack after a pipe was given a path of its own.
function Test-OwnPath($a) {
  $given = $false
  $i = 0
  while ($i -lt $a.Count) {
    $w = $a[$i]
    if ($w -eq '--') {
      $i++
      if ($given) { return $i -lt $a.Count }
      return (($a.Count - $i) -ge 2)
    }
    if ($w.StartsWith('-') -and $w -ne '-') {
      if ($w.StartsWith('--')) {
        $nm = ($w.Substring(2) -split '=')[0]
        if ($nm -eq 'regexp' -or $nm -eq 'file') { $given = $true }
        if ($w -notmatch '=' -and $nm -match '^(?:regexp|file|glob|iglob|type|type-not|type-add|type-clear|max-count|max-depth|maxdepth|max-filesize|max-columns|context|after-context|before-context|encoding|engine|replace|pre|pre-glob|ignore-file|threads|sort|sortr|color|colors|after|before|depth|file-search-regex|ignore|ignore-dir|path-to-ignore|pager|width|match)$') {
          $i++
        }
        $i++
        continue
      }
      $s = $w.Substring(1)
      $take = $false
      for ($k = 0; $k -lt $s.Length; $k++) {
        $ch = [string]$s[$k]
        if ($ch -ceq 'e' -or $ch -ceq 'f') {
          $given = $true
          if ($k -eq $s.Length - 1) { $take = $true }
          break
        }
        if ('ABCmefgtTdjMErABCGmpWABCmgt'.Contains($ch)) {
          if ($k -eq $s.Length - 1) { $take = $true }
          break
        }
      }
      if ($take) { $i++ }
      $i++
      continue
    }
    if (-not $given) { $given = $true; $i++; continue }
    return $true
  }
  return $false
}

# The recursive options of grep, ls and Get-ChildItem.
function Test-GrepRecurse($a) {
  for ($i = 0; $i -lt $a.Count; $i++) {
    $w = $a[$i]
    if (($w -ceq '-d' -or $w -ceq '--directories') -and ($i + 1 -lt $a.Count) -and ($a[$i + 1] -match '^recurse$')) { return $true }
    if ($w -match '^--recursive$' -or $w -match '^--directories=recurse$') { return $true }
    if ($w -match '^-[A-Za-z0-9]*[rR][A-Za-z0-9]*$') { return $true }
  }
  return $false
}
function Test-LsRecurse($a) {
  foreach ($w in $a) {
    if ($w -match '^--recursive$') { return $true }
    if ($w -match '^-(?:r|re|rec|recu|recur|recurs|recurse)$') { return $true }
    if ($w -cmatch '^-[^-]*R') { return $true }
  }
  return $false
}
function Test-ChildRecurse($a) {
  foreach ($w in $a) {
    if ($w -match '^-(?:r|re|rec|recu|recur|recurs|recurse)$') { return $true }
    if ($w -match '^/s$') { return $true }
  }
  return $false
}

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
    # With private notes on this computer, a search that can reach the home folder or a folder above it is refused,
    # because only the real check can ask. A search inside a project goes on.
    $toolName = ''
    $tm = [regex]::Match($call, '"tool_name"\s*:\s*"((?:[^"\\]|\\.)*)"')
    if ($tm.Success) { $toolName = $tm.Groups[1].Value }
    $isGrepGlob = $toolName -match '(^|__)(grep|glob)$'
    $isCommand = $toolName -match '^(bash|powershell)$'
    $isSearch = $false
    $searchWords = @()
    $judgeCwd = $false
    $ownPath = $false
    if ($isCommand) {
      $text = ''
      $cm = [regex]::Match($call, '"command"\s*:\s*"((?:[^"\\]|\\.)*)"')
      if ($cm.Success) { $text = [regex]::Unescape($cm.Groups[1].Value) }
      $cmdRe = '(?m)(^|[;|&(]|(?<!\$)\{|\r?\n)[ \t]*("[^"]*"|''[^'']*''|[^\s;|&(){}]+)'
      foreach ($m in [regex]::Matches($text, $cmdRe)) {
        $raw = $m.Groups[2].Value.Trim('"').Trim("'")
        $name = ($raw -replace '^.*[\\/]', '') -replace '\.exe$', ''
        $name = $name.ToLowerInvariant()
        $tail = $text.Substring($m.Index + $m.Length)
        $cut = [regex]::Match($tail, '[;|&()]|(?<!\$)\{|\r?\n')
        if ($cut.Success) { $tail = $tail.Substring(0, $cut.Index) }
        $a = @()
        foreach ($t in [regex]::Matches($tail, '"[^"]*"|''[^'']*''|\S+')) {
          $w = $t.Value.Trim('"').Trim("'")
          if ($w -ne '') { $a += $w }
        }
        $hit = $false
        if ($name -eq 'find' -or $name -eq 'fd' -or $name -eq 'tree') {
          $hit = $true
        } elseif ($name -eq 'rg' -or $name -eq 'ag' -or $name -eq 'ack') {
          $hit = -not (($m.Groups[1].Value -eq '|') -and (-not (Test-OwnPath $a)))
        } elseif ($name -eq 'grep' -or $name -eq 'egrep' -or $name -eq 'fgrep') {
          $hit = Test-GrepRecurse $a
        } elseif ($name -eq 'ls') {
          $hit = Test-LsRecurse $a
        } elseif ($name -eq 'get-childitem' -or $name -eq 'gci' -or $name -eq 'dir') {
          $hit = Test-ChildRecurse $a
        } elseif ($name -eq 'findstr') {
          foreach ($w in $a) { if ($w -match '^/s$') { $hit = $true } }
        }
        if ($hit) {
          $isSearch = $true
          $searchWords += $a
        }
      }
    } elseif ($isGrepGlob -and (Test-Call '"pattern"\s*:')) {
      $isSearch = $true
      $pm = [regex]::Match($call, '"path"\s*:\s*"((?:[^"\\]|\\.)*)"')
      if ($pm.Success -and ([regex]::Unescape($pm.Groups[1].Value) -ne '')) {
        $ownPath = $true
        $p = [regex]::Unescape($pm.Groups[1].Value)
        $searchWords += $p
      } else {
        $judgeCwd = $true
        if ($toolName -match 'glob$') {
          $gm = [regex]::Match($call, '"pattern"\s*:\s*"((?:[^"\\]|\\.)*)"')
          if ($gm.Success) {
            $p = [regex]::Unescape($gm.Groups[1].Value)
            foreach ($t in ($p -split '\s+')) {
              $w = $t.Trim('"').Trim("'")
              if ($w -ne '') { $searchWords += $w }
            }
          }
        }
      }
    }
    if ($isSearch) {
      $cwd = ''
      $wm = [regex]::Match($call, '"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"')
      if ($wm.Success) { $cwd = [regex]::Unescape($wm.Groups[1].Value) }
      $hasPath = $ownPath
      $reaches = $false
      foreach ($w in $searchWords) {
        if ($w.StartsWith('-')) { continue }
        if ($w -match '^/[A-Za-z0-9](?:[-:].*)?$') { continue }
        if ($w -match '[\\/]' -or $w.StartsWith('.') -or $w.StartsWith('~') -or $w -match '^[A-Za-z]:' -or $w -match '^(?:\$HOME|\$\{HOME\}|\$env:HOME|\$\{env:HOME\}|\$env:USERPROFILE|\$\{env:USERPROFILE\}|%USERPROFILE%)') {
          $hasPath = $true
        }
        if (Test-HomeReach $w $cwd $homes) { $reaches = $true }
      }
      if (($judgeCwd -or (-not $hasPath)) -and ($cwd -ne '')) {
        if (Test-HomeReach $cwd $cwd $homes) { $reaches = $true }
      }
      if ($reaches) { Stop-NoGit }
    }
  }
} catch {
  Stop-Broken
}
exit 0
