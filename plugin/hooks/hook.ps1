# What our hooks do where there is no sh: Windows without Git (issue 2154).
#
# Each hook line in .claude-plugin/plugin.json is read two ways, like the Chief of Staff one (see cos-guard.ps1):
#   - sh runs the first half; the rest is a comment to it. This file is not read.
#   - PowerShell (Windows without Git Bash) skips the sh half as a block comment, loads this text and calls one
#     function. The text is run, not the file, because Windows by default refuses to run script files.
# Loading it runs nothing: it only defines the two functions.
#
# The member's project is the current folder and is not trusted: a program is started by its full path only,
# and never through a shell. Nothing here prints anything of its own, apart from the reminder.
#
# Plain ASCII only, and no "and-and" or "or-or" operators: Windows PowerShell 5.1 runs this.

# Starts hooks/<name>.mjs with Node, as "sh bin/bp-node" does.
function Start-BpHook($name) {
  try {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    if (@('install-code', 'gate', 'plugin-update', 'flush', 'emit', 'permission') -cnotcontains $name) { return }
    # A full drive or UNC path. Anything else would be looked for from the current folder.
    $full = '^([A-Za-z]:[\\/]|[\\/]{2}[^\\/])'
    $root = $env:CLAUDE_PLUGIN_ROOT
    if ($root -notmatch $full) { return }

    # Node as bin/bp-node.cmd finds it: the first node.exe on PATH, else the one in Program Files.
    $node = $null
    foreach ($dir in "$env:PATH" -split ';') {
      $dir = $dir.Trim().Trim('"')
      if ($dir -notmatch $full) { continue }
      $file = $dir.TrimEnd('\', '/') + '\node.exe'
      if ([System.IO.File]::Exists($file)) { $node = $file; break }
    }
    if (-not $node) {
      $file = "$env:ProgramFiles\nodejs\node.exe"
      if ($file -match $full) {
        if ([System.IO.File]::Exists($file)) { $node = $file }
      }
    }
    if (-not $node) { return }

    # Nothing is redirected, so Node gets the very handles Claude gave us: the bytes pass as they are,
    # and nothing here reads stdin first.
    $start = New-Object System.Diagnostics.ProcessStartInfo
    $start.FileName = $node
    # 5.1 takes the arguments as one text. A Windows path holds no quote mark and this one ends in .mjs, so quoting it is enough.
    $start.Arguments = '"' + $root + '/hooks/' + $name + '.mjs"'
    $start.UseShellExecute = $false
    $child = [System.Diagnostics.Process]::Start($start)
    if ($name -ceq 'permission') {
      # Without Git Bash, Claude Code can refuse the call when this hook runs into its limit of 10 seconds. So a Node
      # that is too slow is ended after 8, counted from PowerShell's own start: no answer, and Claude asks the member.
      $left = [int]([System.Diagnostics.Process]::GetCurrentProcess().StartTime.AddSeconds(8) - [DateTime]::Now).TotalMilliseconds
      if (-not $child.WaitForExit([Math]::Max($left, 0))) { $child.Kill() }
    } else {
      $child.WaitForExit()
    }
  } catch {
    # A hook never gets in the way.
  }
}

# The twin of improve-reminder.sh: same modes, days, marker and text. Change both together.
function Start-BpReminder($mode) {
  try {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'
    if (@('start', 'ran') -cnotcontains $mode) { return }
    $userHome = $env:HOME
    if (-not $userHome) { $userHome = $env:USERPROFILE }
    if ($userHome -notmatch '^([A-Za-z]:[\\/]|[\\/])') { return }
    $today = $env:BP_TODAY
    # The invariant culture, so another calendar or digit style never changes the date.
    if (-not $today) { $today = [DateTime]::Now.ToString('yyyy-MM-dd', [System.Globalization.CultureInfo]::InvariantCulture) }
    $dir = "$userHome/.buildpartner"
    $marker = "$dir/improve-reminder-day"

    if ($mode -ceq 'ran') {
      $call = [Console]::In.ReadToEnd()
      # The sh script's two patterns, looked for without a regular expression: that takes seconds on a long paste.
      $o = [StringComparison]::Ordinal
      $slash = $call.IndexOf('/', $o)
      $skill = $call.IndexOf('"skill"', $o)
      $typed = ($slash -ge 0) -and ($call.LastIndexOf(':improve-system', $o) -gt $slash)
      $used = ($skill -ge 0) -and ($call.LastIndexOf('improve-system"', $o) -ge ($skill + 7))
      if (-not ($typed -or $used)) { return }
    } else {
      $weekday = $env:BP_WEEKDAY
      # Sunday is 0, so Monday is 1 and Friday is 5, as with date +%u.
      if (-not $weekday) { $weekday = [string][int][DateTime]::Now.DayOfWeek }
      if (@('1', '5') -cnotcontains $weekday) { return }
      $last = ''
      try {
        if ([System.IO.File]::Exists($marker)) { $last = [System.IO.File]::ReadAllText($marker).Split("`n")[0].Trim(' ', "`t") }
      } catch {
        $last = ''
      }
      if ($last -ceq $today) { return }
    }

    # One line ending in LF and no byte order mark, as the sh script reads it. A failed write means no reminder.
    [void][System.IO.Directory]::CreateDirectory($dir)
    [System.IO.File]::WriteAllText($marker, "$today`n")
    if ($mode -ceq 'start') {
      $bytes = [System.Text.Encoding]::ASCII.GetBytes('{"systemMessage":"IMPROVE SYSTEM REMINDER: Run /buildpartner:improve-system to review your sessions and keep your setup sharp."}')
      $out = [Console]::OpenStandardOutput()
      $out.Write($bytes, 0, $bytes.Length)
      $out.Flush()
    }
  } catch {
    # A hook never gets in the way.
  }
}
