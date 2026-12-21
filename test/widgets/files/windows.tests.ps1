# File Manager (Windows): the PowerShell checks. CI skips this file when pwsh is not installed (see
# src/lib/widgets/files-windows.test.ts). It parses every .ps1 of the package with the PowerShell parser, then runs the
# pure helpers of scripts/lib/common.ps1: path normalization, the jail check, the JSON escaper, the byte budget and the
# parameters. It never touches a file on disk, so it runs on any host with pwsh.
$ErrorActionPreference = 'Stop'
$script:failures = 0

function Check($name, $ok) {
  if ($ok) { Write-Host "ok   $name" }
  else { Write-Host "FAIL $name"; $script:failures++ }
}

function Throws($name, [scriptblock]$block) {
  $threw = $false
  try { & $block | Out-Null } catch { $threw = $true }
  Check $name $threw
}

$here = Split-Path -Parent $PSCommandPath
$scripts = Join-Path $here '../../../widgets/files/scripts'

# ---- parse every script of the package -----------------------------------------------------------
$parseErrors = 0
foreach ($file in (Get-ChildItem -LiteralPath $scripts -Recurse -Filter '*.ps1')) {
  $tokens = $null
  $errs = $null
  [void][System.Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errs)
  if ($null -ne $errs -and $errs.Count -gt 0) {
    Write-Host "FAIL parse $($file.Name): $($errs[0].Message)"
    $parseErrors++
  }
}
Check "every .ps1 parses ($parseErrors bad)" ($parseErrors -eq 0)

# ---- every Bosun helper a script calls is defined --------------------------------------------------
# The AST sees a real command, not a name in a comment or a string. A helper that lives in another script's file is
# invisible once that script is composed with the fragment, which is how list.ps1 once lost Get-BosunVolumeInfo.
$fragmentText = Get-Content -Raw -LiteralPath (Join-Path $scripts 'lib/common.ps1')
$provided = @('Set-BosunBodyStarted')  # in scope for a stream script through the level-33 bootstrap
$undefined = @()
foreach ($file in (Get-ChildItem -LiteralPath $scripts -Filter '*.ps1')) {
  $body = Get-Content -Raw -LiteralPath $file.FullName
  $tokens = $null
  $errs = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseInput(($fragmentText + "`n" + $body), [ref]$tokens, [ref]$errs)
  $known = @{}
  foreach ($fn in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true)) {
    $known[$fn.Name] = $true
  }
  foreach ($cmd in $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true)) {
    $name = $cmd.GetCommandName()
    if ($null -eq $name) { continue }
    if ($name -notmatch '-Bosun') { continue }
    if ($known.ContainsKey($name)) { continue }
    if ($provided -contains $name) { continue }
    $undefined += "$($file.Name):$name"
  }
}
Check ("every Bosun helper a script calls is defined (" + ($undefined -join ' ') + ")") ($undefined.Count -eq 0)

# ---- the pure helpers ----------------------------------------------------------------------------
. (Join-Path $scripts 'lib/common.ps1')

# [IO.Path] is POSIX on Linux, so path normalization can only be checked where Windows path rules apply.
if ([IO.Path]::DirectorySeparatorChar -eq '\') {
  Check 'C:\x stays' ((ConvertTo-BosunNormalPath 'C:\x') -eq 'C:\x')
  Check 'forward slashes and a trailing separator' ((ConvertTo-BosunNormalPath 'C:/x/') -eq 'C:\x')
  Check 'long path prefix is stripped' ((ConvertTo-BosunNormalPath '\\?\C:\x') -eq 'C:\x')
  Check 'UNC path stays' ((ConvertTo-BosunNormalPath '\\srv\share\x') -eq '\\srv\share\x')
  Check 'long UNC prefix is stripped' ((ConvertTo-BosunNormalPath '\\?\UNC\srv\share\x') -eq '\\srv\share\x')
  Check 'dot-dot is collapsed' ((ConvertTo-BosunNormalPath 'C:\a\..\..\x') -eq 'C:\x')
  Check 'a bare drive is its root' ((ConvertTo-BosunNormalPath 'C:') -eq 'C:\')
  Throws 'a device path is refused' { ConvertTo-BosunNormalPath '\\.\C:' }
  Throws 'an alternate data stream is refused' { ConvertTo-BosunNormalPath 'C:\a\b:stream' }
  Throws 'a trailing dot is refused' { ConvertTo-BosunNormalPath 'C:\a\b.' }
  Throws 'a trailing space is refused' { ConvertTo-BosunNormalPath 'C:\a\b ' }
  Throws 'a relative path is refused' { ConvertTo-BosunNormalPath 'a\b' }
  Throws 'a drive-relative path is refused' { ConvertTo-BosunNormalPath 'C:foo' }
  Throws 'an empty path is refused' { ConvertTo-BosunNormalPath '' }
} else {
  Write-Host 'skip path normalization: this host does not use Windows path rules'
}

Check 'a path inside the jail' (Test-BosunInJail 'C:\Users\a' 'C:\')
Check 'the jail root itself' (Test-BosunInJail 'C:\Users' 'C:\Users')
Check 'a separator boundary is required' (-not (Test-BosunInJail 'C:\Users2' 'C:\Users'))
Check 'comparison ignores case' (Test-BosunInJail 'c:\users\a' 'C:\Users')
Check 'another drive is outside' (-not (Test-BosunInJail 'D:\x' 'C:\'))
Check 'a UNC path inside a UNC jail' (Test-BosunInJail '\\srv\share\a' '\\srv\share')
Check 'another share is outside' (-not (Test-BosunInJail '\\srv\other\a' '\\srv\share'))

Check 'CON is reserved' (Test-BosunReservedName 'CON')
Check 'con.txt is reserved' (Test-BosunReservedName 'con.txt')
Check 'COM1 is reserved' (Test-BosunReservedName 'COM1')
Check 'LPT9.log is reserved' (Test-BosunReservedName 'LPT9.log')
Check 'NUL is reserved' (Test-BosunReservedName 'NUL')
Check 'CONSOLE is not reserved' (-not (Test-BosunReservedName 'CONSOLE'))
Check 'COM0 is not reserved' (-not (Test-BosunReservedName 'COM0'))

Check 'quotes and backslashes are escaped' ((ConvertTo-BosunJsonString 'a"b\c') -eq '"a\"b\\c"')
Check 'a newline is escaped' ((ConvertTo-BosunJsonString "a`nb") -eq '"a\nb"')
Check 'a control character is escaped' ((ConvertTo-BosunJsonString ([string][char]1)) -eq '"\u0001"')
Check 'DEL is escaped' ((ConvertTo-BosunJsonString ([string][char]127)) -eq '"\u007f"')
Check 'a lone surrogate becomes ?' ((ConvertTo-BosunJsonString ([string][char]0xD800)) -eq '"?"')
$pair = [string]([char]0xD83D) + [string]([char]0xDE00)
Check 'a surrogate pair is kept' ((ConvertTo-BosunJsonString $pair) -eq ('"' + $pair + '"'))
Check 'a lone surrogate is flagged' (Test-BosunInvalidName ([string][char]0xDC00))
Check 'a pair is not flagged' (-not (Test-BosunInvalidName $pair))
Check 'a plain name is not flagged' (-not (Test-BosunInvalidName 'report 2026.txt'))
Check 'name_b64 is the UTF-8 bytes' ((Get-BosunNameB64 'é') -eq 'w6k=')

Check 'the leaf of a drive root' ((Get-BosunLeafName 'C:\') -eq 'C:')
Check 'the leaf of a folder' ((Get-BosunLeafName 'C:\Users\me') -eq 'me')
$volume = Get-BosunVolumeInfo ([IO.Path]::GetTempPath())
Check 'a volume reports a label, a kind and its space' (($null -ne $volume.label) -and ($null -ne $volume.drive) -and ($volume.total -ge 0) -and ($volume.free -ge 0))

Check 'a one-element array stays an array' ((ConvertTo-BosunJson @(1)) -eq '[1]')
Check 'an empty array is an array' ((ConvertTo-BosunJson @()) -eq '[]')
Check 'an ordered hashtable is an object' ((ConvertTo-BosunJson ([ordered]@{ a = 1; b = @('x') })) -eq '{"a":1,"b":["x"]}')
Check 'true is true' ((ConvertTo-BosunJson $true) -eq 'true')
Check 'false is false' ((ConvertTo-BosunJson $false) -eq 'false')
Check 'null is null' ((ConvertTo-BosunJson $null) -eq 'null')

Check 'an epoch in seconds' ((Get-BosunEpoch ([datetime]'2026-01-01T00:00:00Z')) -eq 1767225600)
Check 'HTML is served as text' ((Get-BosunMimeType 'a.html') -eq 'text/plain')
Check 'an extension is case-insensitive' ((Get-BosunMimeType 'a.PNG') -eq 'image/png')
Check 'an unknown extension is binary' ((Get-BosunMimeType 'a.bin') -eq 'application/octet-stream')

$env:BOSUN_MAX_OUTPUT_BYTES = '8388608'
Check 'the budget keeps a margin' ((Get-BosunOutputBudget) -eq 8384512)
$env:BOSUN_MAX_OUTPUT_BYTES = '10'
Check 'the budget has a floor' ((Get-BosunOutputBudget) -eq 4096)
Remove-Item Env:BOSUN_MAX_OUTPUT_BYTES
Check 'the budget default is 256 KiB less the margin' ((Get-BosunOutputBudget) -eq 258048)

$env:BOSUN_PARAMS = '{"path":"C:\\x","query":""}'
Check 'a parameter comes from BOSUN_PARAMS' ((Get-BosunParam 'path' '') -eq 'C:\x')
Check 'an empty parameter stays empty' ((Get-BosunParam 'query' 'fallback') -eq '')
Check 'a missing parameter takes the default' ((Get-BosunParam 'nope' 'fallback') -eq 'fallback')
Remove-Item Env:BOSUN_PARAMS
$env:BOSUN_PARAM_jail = 'C:\Users'
Check 'a parameter comes from its own variable' ((Get-BosunParam 'jail' 'C:\') -eq 'C:\Users')
Remove-Item Env:BOSUN_PARAM_jail

# ---- the real scripts, end to end, on a host that uses Windows path rules ---------------------------
# These run the shipped list.ps1 and search.ps1 against a temporary tree, so a helper that lives in the wrong file or a
# walk that does not descend fails here and not on a live host. On a POSIX host the path helpers refuse a drive path,
# so the block is skipped; CI keeps the contract fixtures of src/lib/widgets/files-windows.test.ts instead.
if ([IO.Path]::DirectorySeparatorChar -eq '\') {
  $root = Join-Path ([IO.Path]::GetTempPath()) ('bosun-files-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Force -Path (Join-Path $root 'docs\deep\er') | Out-Null
  Set-Content -LiteralPath (Join-Path $root 'notes.txt') -Value 'x'
  Set-Content -LiteralPath (Join-Path $root 'docs\deep\er\note.md') -Value 'y'
  New-Item -ItemType Junction -Path (Join-Path $root 'note-link') -Target (Join-Path $root 'docs\deep\er') | Out-Null
  $quoted = ConvertTo-BosunJsonString $root

  $env:BOSUN_PARAMS = '{"path":' + $quoted + ',"jail":' + $quoted + '}'
  $listing = (& ([scriptblock]::Create($fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'list.ps1'))))) | Select-Object -First 1
  $listed = $listing | ConvertFrom-Json
  Check 'list runs end to end' (([string]::Equals($listed.path, $root, [StringComparison]::OrdinalIgnoreCase)) -and ($listed.items.Count -eq 3))
  Check 'list reports the drive space' (($listed.fs_total -gt 0) -and ($listed.free -ge 0))
  Check 'list shows the junction as a link' ((@($listed.items | Where-Object { $_.name -eq 'note-link' })[0].link) -eq 'junction')

  $env:BOSUN_PARAMS = '{"path":' + $quoted + ',"jail":' + $quoted + ',"query":"note"}'
  $found = ((& ([scriptblock]::Create($fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'search.ps1'))))) | Select-Object -First 1) | ConvertFrom-Json
  $paths = @($found.items | ForEach-Object { $_.path })
  Check 'search finds a hit three folders down' ($paths -contains (Join-Path $root 'docs\deep\er\note.md'))
  Check 'search reports the matching link' ($paths -contains (Join-Path $root 'note-link'))
  Check 'search never walks through a link' (-not ($paths -contains (Join-Path $root 'note-link\note.md')))
  Check 'search finds the top-level hit too' ($paths -contains (Join-Path $root 'notes.txt'))

  $env:BOSUN_PARAMS = '{"path":' + $quoted + ',"jail":' + $quoted + ',"query":"txt","kind":"file"}'
  $files = ((& ([scriptblock]::Create($fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'search.ps1'))))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'a file filter still walks the tree' (@($files.items).Count -eq 1)

  Remove-Item Env:BOSUN_PARAMS
  Remove-Item -LiteralPath (Join-Path $root 'note-link') -Force
  Remove-Item -LiteralPath $root -Recurse -Force
} else {
  Write-Host 'skip the end-to-end scripts: this host does not use Windows path rules'
}

if ($script:failures -gt 0) {
  Write-Host "FAILED $($script:failures) PowerShell check(s)"
  exit 1
}
Write-Host 'ALL POWERSHELL TESTS PASSED'
exit 0
