# File Manager (Windows): the PowerShell checks. CI skips this file when pwsh is not installed (see
# src/lib/widgets/files-windows.test.ts). It parses every .ps1 of the package with the PowerShell parser, then runs the
# pure helpers of scripts/lib/common.ps1: path normalization, the jail check, the JSON escaper, the byte budget, the
# name rules, the destructive guards and the parameter reader. Those checks touch no file, so they run on any host with
# pwsh. On a host that uses Windows path rules it also runs the shipped scripts end to end against a temporary tree,
# including junctions, a recursive delete, a folder copy, a read-only target and a short upload.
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

function DoesNotThrow($name, [scriptblock]$block) {
  $threw = $false
  try { & $block | Out-Null } catch { $threw = $true; Write-Host "     ($($_.Exception.Message))" }
  Check $name (-not $threw)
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
Check 'CLOCK$ is reserved' (Test-BosunReservedName 'CLOCK$')
Check 'CONIN$ is reserved' (Test-BosunReservedName 'CONIN$')
Check 'CONOUT$ is reserved' (Test-BosunReservedName 'CONOUT$')
Check 'CONSOLE is not reserved' (-not (Test-BosunReservedName 'CONSOLE'))
Check 'COM0 is not reserved' (-not (Test-BosunReservedName 'COM0'))

# ---- archive member names -------------------------------------------------------------------------
# These are pure string rules: a hostile member name is refused before any archive is opened, on any host with pwsh.
Check 'a member name is relative' ((ConvertTo-BosunMemberPath 'docs/notes.txt') -eq 'docs\notes.txt')
Check 'a leading ./ and repeated separators are collapsed' ((ConvertTo-BosunMemberPath './docs//notes.txt') -eq 'docs\notes.txt')
Check 'a backslash name is accepted' ((ConvertTo-BosunMemberPath 'docs\notes.txt') -eq 'docs\notes.txt')
Throws 'a dot-dot member is refused' { ConvertTo-BosunMemberPath '../evil.txt' }
Throws 'a dot-dot in the middle is refused' { ConvertTo-BosunMemberPath 'docs/../../evil.txt' }
Throws 'an absolute POSIX member is refused' { ConvertTo-BosunMemberPath '/etc/passwd' }
Throws 'an absolute Windows member is refused' { ConvertTo-BosunMemberPath '\Windows\evil.txt' }
Throws 'a drive-letter member is refused' { ConvertTo-BosunMemberPath 'C:\Windows\evil.txt' }
Throws 'a UNC member is refused' { ConvertTo-BosunMemberPath '\\server\share\evil.txt' }
Throws 'an alternate data stream member is refused' { ConvertTo-BosunMemberPath 'notes.txt:secret' }
Throws 'a reserved device member is refused' { ConvertTo-BosunMemberPath 'CON' }
Throws 'a reserved device member with an extension is refused' { ConvertTo-BosunMemberPath 'aux.txt' }
Throws 'a trailing-dot member is refused' { ConvertTo-BosunMemberPath 'docs/notes.' }
Throws 'a trailing-space member is refused' { ConvertTo-BosunMemberPath 'docs/notes ' }
Throws 'a wildcard member is refused' { ConvertTo-BosunMemberPath 'docs/*.txt' }
Throws 'an empty member is refused' { ConvertTo-BosunMemberPath '' }
Throws 'a trailing dot-dot component is refused' { ConvertTo-BosunMemberPath 'docs/..' }
Throws 'a backslash dot-dot member is refused' { ConvertTo-BosunMemberPath '..\evil.txt' }
Throws 'a drive-relative member is refused' { ConvertTo-BosunMemberPath 'C:evil.txt' }
Throws 'a control character in a member is refused' { ConvertTo-BosunMemberPath ("docs/a" + [char]1 + "b.txt") }
Throws 'a long-path prefix member is refused' { ConvertTo-BosunMemberPath '\\?\C:\evil.txt' }
Throws 'a nested alternate data stream member is refused' { ConvertTo-BosunMemberPath 'docs/notes.txt:secret' }
Throws 'a nested reserved device member is refused' { ConvertTo-BosunMemberPath 'docs/CON' }
Throws 'a nested reserved device member with an extension is refused' { ConvertTo-BosunMemberPath 'docs/COM1.txt' }
Throws 'a nested trailing-dot member is refused' { ConvertTo-BosunMemberPath 'docs/notes.' }
Throws 'a nested trailing-space member is refused' { ConvertTo-BosunMemberPath 'docs/notes ' }
Throws 'a nested three-dot member is refused' { ConvertTo-BosunMemberPath 'docs/...' }
Throws 'a nested dot-dot-space member is refused' { ConvertTo-BosunMemberPath 'docs/.. ' }
Throws 'a nested backslash dot-dot member is refused' { ConvertTo-BosunMemberPath 'docs\..\evil.txt' }
Throws 'a question-mark member is refused' { ConvertTo-BosunMemberPath 'docs/a?b' }
Check 'a dot-only member is skipped' ((ConvertTo-BosunMemberPath '.') -eq '')
Check 'a leading dot-slash member is skipped' ((ConvertTo-BosunMemberPath './') -eq '')

if ([IO.Path]::DirectorySeparatorChar -eq '\') {
  $extractRoot = 'C:\tmp\extract'
  $jailRoot = 'C:\tmp'
  Check 'a member resolves inside the extraction folder' ((Resolve-BosunMemberPath $extractRoot 'docs/notes.txt' $jailRoot) -eq 'C:\tmp\extract\docs\notes.txt')
  Throws 'a member that leaves the extraction folder is refused' { Resolve-BosunMemberPath $extractRoot '../evil.txt' $jailRoot }
  Throws 'a member outside the jail is refused' { Resolve-BosunMemberPath $extractRoot 'docs/notes.txt' 'C:\other' }
} else {
  Write-Host 'skip member path resolution: this host does not use Windows path rules'
}

Check 'a zip is recognised' ((Get-BosunArchiveKind 'C:\x\bundle.zip') -eq 'zip')
Check 'a tar.gz is recognised' ((Get-BosunArchiveKind 'C:\x\bundle.tar.gz') -eq 'tar.gz')
Check 'a tgz is tar.gz' ((Get-BosunArchiveKind 'C:\x\bundle.tgz') -eq 'tar.gz')
Check 'a tar is recognised' ((Get-BosunArchiveKind 'C:\x\bundle.tar') -eq 'tar')
Check 'an unknown archive name is refused' ((Get-BosunArchiveKind 'C:\x\bundle.rar') -eq '')
Check 'a tar.xz is refused on Windows' ((Get-BosunArchiveKind 'C:\x\bundle.tar.xz') -eq '')
Check 'a bare gz is refused on Windows' ((Get-BosunArchiveKind 'C:\x\bundle.gz') -eq '')
Check 'an upper-case zip is recognised' ((Get-BosunArchiveKind 'C:\x\bundle.ZIP') -eq 'zip')
$limits = Get-BosunArchiveLimits
Check 'the extract limits mirror the download cap' (($limits.entries -eq 2000) -and ($limits.total -eq 2147483648) -and ($limits.ratio -eq 1000) -and ($limits.ratioFloor -eq 67108864))
Check 'a path is quoted for CreateProcess' ((ConvertTo-BosunArg 'C:\a b\c') -eq '"C:\a b\c"')
Check 'a drive root is its own parent' ((Get-BosunParentPath 'C:\') -eq 'C:\')
Check 'a share root is its own parent' ((Get-BosunParentPath '\\server\share') -eq '\\server\share')
Check 'a folder under a share has the share as parent' ((Get-BosunParentPath '\\server\share\folder') -eq '\\server\share')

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

# ---- the write helpers ---------------------------------------------------------------------------
# These need no file system, so they run on any host with pwsh.
Check 'a plain file name is valid' (Test-BosunValidName 'report 2026.txt')
Check 'a Unicode name is valid' (Test-BosunValidName 'ünïcode.txt')
Check 'a name may contain $ and brackets' (Test-BosunValidName 'a$[b].txt')
Check 'an empty name is refused' (-not (Test-BosunValidName ''))
Check 'a dot name is refused' (-not (Test-BosunValidName '.'))
Check 'a dot-dot name is refused' (-not (Test-BosunValidName '..'))
Check 'a name with a colon is refused' (-not (Test-BosunValidName 'a:b.txt'))
Check 'a name with a pipe is refused' (-not (Test-BosunValidName 'a|b'))
Check 'a name with a question mark is refused' (-not (Test-BosunValidName 'a?b'))
Check 'a name with a backslash is refused' (-not (Test-BosunValidName 'a\b'))
Check 'a name with a forward slash is refused' (-not (Test-BosunValidName 'a/b'))
Check 'a trailing dot is refused' (-not (Test-BosunValidName 'a.'))
Check 'a trailing space is refused' (-not (Test-BosunValidName 'a '))
Check 'CON is refused as a file name' (-not (Test-BosunValidName 'CON'))
Check 'con.txt is refused as a file name' (-not (Test-BosunValidName 'con.txt'))
Check 'COM1 is refused as a file name' (-not (Test-BosunValidName 'COM1'))
Check 'LPT9.log is refused as a file name' (-not (Test-BosunValidName 'LPT9.log'))
Check 'a 255-character name is valid' (Test-BosunValidName ('x' * 255))
Check 'a 256-character name is refused' (-not (Test-BosunValidName ('x' * 256)))

Check 'CRLF newlines' ((ConvertTo-BosunNewlines "a`nb`rc" 'crlf') -eq "a`r`nb`r`nc")
Check 'LF newlines' ((ConvertTo-BosunNewlines "a`r`nb`nc" 'lf') -eq "a`nb`nc")
Check 'keep writes what was sent' ((ConvertTo-BosunNewlines "a`nb`r`nc" 'keep') -eq "a`nb`r`nc")
Check 'mixed from a read result keeps the text' ((ConvertTo-BosunNewlines "a`nb" 'mixed') -eq "a`nb")

$utf8 = Get-BosunEncodedBytes 'a' 'utf8'
Check 'utf8 has no BOM' (($utf8.Length -eq 1) -and ($utf8[0] -eq 0x61))
$bom = Get-BosunEncodedBytes 'a' 'utf8-bom'
Check 'utf8-bom starts with EF BB BF' (($bom.Length -eq 4) -and ($bom[0] -eq 0xEF) -and ($bom[1] -eq 0xBB) -and ($bom[2] -eq 0xBF) -and ($bom[3] -eq 0x61))
$le = Get-BosunEncodedBytes 'a' 'utf16le'
Check 'utf16le starts with FF FE' (($le.Length -eq 4) -and ($le[0] -eq 0xFF) -and ($le[1] -eq 0xFE) -and ($le[2] -eq 0x61) -and ($le[3] -eq 0x00))
$be = Get-BosunEncodedBytes 'a' 'utf16be'
Check 'utf16be starts with FE FF' (($be.Length -eq 4) -and ($be[0] -eq 0xFE) -and ($be[1] -eq 0xFF) -and ($be[2] -eq 0x00) -and ($be[3] -eq 0x61))

$one = @(Get-BosunSourcePaths 'C:\a' '')
Check 'one source stays one' (($one.Count -eq 1) -and ($one[0] -eq 'C:\a'))
$many = @(Get-BosunSourcePaths '' ("C:\a`nC:\b`n"))
Check 'a newline list is split' (($many.Count -eq 2) -and ($many[1] -eq 'C:\b'))
$crlfList = @(Get-BosunSourcePaths '' ("C:\a`r`nC:\b`r`n"))
Check 'a CRLF list is split' (($crlfList.Count -eq 2) -and ($crlfList[1] -eq 'C:\b'))
$both = @(Get-BosunSourcePaths 'C:\a' 'C:\a')
Check 'the same single path in both parameters is one source' ($both.Count -eq 1)

$locked = New-Object System.IO.IOException -ArgumentList 'The process cannot access the file', -2147024864
Check 'a sharing violation is in use' ((Get-BosunWriteError $locked) -eq 'file is in use by another process')
$denied = New-Object System.UnauthorizedAccessException 'no'
Check 'access denied is permission denied' ((Get-BosunWriteError $denied) -eq 'permission denied')
$tooLong = New-Object System.IO.PathTooLongException 'long'
Check 'a long path is named' ((Get-BosunWriteError $tooLong) -eq 'the path is too long for this host')
$notEmpty = New-Object System.IO.IOException -ArgumentList 'not empty', -2147024751
Check 'a non-empty folder is named' ((Get-BosunWriteError $notEmpty) -eq 'the folder is not empty')

Throws 'the jail root is refused' { Refuse-BosunDestructive 'C:\Users\me' 'C:\Users\me' }
Throws 'a drive root is refused' { Refuse-BosunDestructive 'C:\' 'C:\Users\me' }
Throws 'an ancestor of the jail is refused' { Refuse-BosunDestructive 'C:\Users' 'C:\Users\me' }
DoesNotThrow 'a folder inside the jail is allowed' { Refuse-BosunDestructive 'C:\Users\me\docs' 'C:\Users\me' }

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


  # ---- the write helpers on a real tree -----------------------------------------------------------
  $writeText = $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'write.ps1'))
  $savedFile = Join-Path $root 'saved.txt'
  $savedQuoted = ConvertTo-BosunJsonString $savedFile
  $env:BOSUN_PARAMS = '{"path":' + $savedQuoted + ',"content":"first","jail":' + $quoted + '}'
  $saved = ((& ([scriptblock]::Create($writeText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'write creates a new file' (($saved.ok) -and ((Get-Content -Raw -LiteralPath $savedFile) -eq 'first'))
  Check 'write reports size, hash and encoding' (($saved.size -eq 5) -and ($saved.sha256.Length -eq 64) -and ($saved.encoding -eq 'utf8'))
  $firstHash = $saved.sha256
  $env:BOSUN_PARAMS = '{"path":' + $savedQuoted + ',"content":"second","expected_sha256":"' + $firstHash + '","jail":' + $quoted + '}'
  $saved2 = ((& ([scriptblock]::Create($writeText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'write replaces with the expected hash' (($saved2.ok) -and ((Get-Content -Raw -LiteralPath $savedFile) -eq 'second'))
  Check 'write leaves no temporary file' (@(Get-ChildItem -LiteralPath $root -Filter '.bosun-write.*').Count -eq 0)

  $mkdirText = $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'mkdir.ps1'))
  $env:BOSUN_PARAMS = '{"dir":' + $quoted + ',"name":"made","jail":' + $quoted + '}'
  $made = ((& ([scriptblock]::Create($mkdirText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'mkdir creates the folder' (($made.ok) -and (Test-Path -LiteralPath (Join-Path $root 'made')))

  $touchText = $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'touch.ps1'))
  $env:BOSUN_PARAMS = '{"dir":' + $quoted + ',"name":"empty.txt","jail":' + $quoted + '}'
  $touched = ((& ([scriptblock]::Create($touchText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'touch creates an empty file' (($touched.ok) -and (Test-Path -LiteralPath (Join-Path $root 'empty.txt')) -and ((Get-Item -LiteralPath (Join-Path $root 'empty.txt')).Length -eq 0))

  $renameText = $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'rename.ps1'))
  $env:BOSUN_PARAMS = '{"path":' + $savedQuoted + ',"to":"renamed.txt","jail":' + $quoted + '}'
  $renamed = ((& ([scriptblock]::Create($renameText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'rename moves the file in place' (($renamed.ok) -and (Test-Path -LiteralPath (Join-Path $root 'renamed.txt')) -and (-not (Test-Path -LiteralPath $savedFile)))

  $copyText = $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'copy.ps1'))
  $backup = Join-Path $root 'backup'
  New-Item -ItemType Directory -Force -Path $backup | Out-Null
  $env:BOSUN_PARAMS = '{"paths":' + (ConvertTo-BosunJsonString ((Join-Path $root 'renamed.txt') + "`n" + (Join-Path $root 'empty.txt'))) + ',"to":' + (ConvertTo-BosunJsonString $backup) + ',"jail":' + $quoted + '}'
  $copied = ((& ([scriptblock]::Create($copyText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'copy copies every path' (($copied.ok) -and ($copied.count -eq 2) -and (Test-Path -LiteralPath (Join-Path $backup 'renamed.txt')))

  $moveText = $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'move.ps1'))
  $archive = Join-Path $root 'archive'
  New-Item -ItemType Directory -Force -Path $archive | Out-Null
  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString (Join-Path $backup 'renamed.txt')) + ',"to":' + (ConvertTo-BosunJsonString $archive) + ',"jail":' + $quoted + '}'
  $moved = ((& ([scriptblock]::Create($moveText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'move moves the file' (($moved.ok) -and (Test-Path -LiteralPath (Join-Path $archive 'renamed.txt')) -and (-not (Test-Path -LiteralPath (Join-Path $backup 'renamed.txt'))))

  $deleteText = $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'delete.ps1'))
  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString (Join-Path $archive 'renamed.txt')) + ',"jail":' + $quoted + '}'
  $deleted = ((& ([scriptblock]::Create($deleteText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'delete removes the file' (($deleted.ok) -and (-not (Test-Path -LiteralPath (Join-Path $archive 'renamed.txt'))))

  # Links: a write through a junction is refused, and a delete removes the link, never its target.
  $linkDir = Join-Path $root 'linkdir'
  New-Item -ItemType Directory -Force -Path $linkDir | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $linkDir 'keep.txt') -Value 'keep'
  $junction = Join-Path $root 'junction'
  New-Item -ItemType Junction -Path $junction -Target $linkDir | Out-Null
  Throws 'a write through a link as the last part is refused' { Resolve-BosunWritePath $junction $root }
  Check 'a write beside a link is allowed' ((Resolve-BosunWritePath (Join-Path $root 'plain.txt') $root) -eq (Join-Path $root 'plain.txt'))
  # A junction in a parent part is followed and resolved: the final path is inside the jail, so the write is allowed.
  Check 'a write below an inside-jail junction is allowed' ([string]::Equals((Resolve-BosunWritePath (Join-Path $junction 'new.txt') $root), (Join-Path $linkDir 'new.txt'), [StringComparison]::OrdinalIgnoreCase))
  Remove-BosunItem $junction
  Check 'deleting a junction removes only the link' ((-not (Test-Path -LiteralPath $junction)) -and (Test-Path -LiteralPath (Join-Path $linkDir 'keep.txt')))

  New-Item -ItemType Junction -Path (Join-Path $root 'docs\inside-link') -Target $linkDir | Out-Null
  Remove-BosunItem (Join-Path $root 'docs') -Recursive
  Check 'a recursive delete removes a link as a link' ((-not (Test-Path -LiteralPath (Join-Path $root 'docs'))) -and (Test-Path -LiteralPath (Join-Path $linkDir 'keep.txt')))

  $skippedList = New-Object System.Collections.Generic.List[object]
  $touchedList = New-Object System.Collections.Generic.List[string]
  $resultsList = New-Object System.Collections.Generic.List[object]
  New-Item -ItemType Directory -Force -Path (Join-Path $root 'tree\sub') | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $root 'tree\sub\a.txt') -Value 'a'
  New-Item -ItemType Junction -Path (Join-Path $root 'tree\sub\link') -Target $linkDir | Out-Null
  $fails = Copy-BosunTree -Source (Join-Path $root 'tree') -Destination (Join-Path $root 'tree-copy') -Skipped $skippedList -Touched $touchedList -Results $resultsList
  Check 'a folder copy reports no failure' ($fails -eq 0)
  Check 'a folder copy copies the files' (Test-Path -LiteralPath (Join-Path $root 'tree-copy\sub\a.txt'))
  Check 'a folder copy does not copy a link' (-not (Test-Path -LiteralPath (Join-Path $root 'tree-copy\sub\link')))
  Check 'a folder copy reports the skipped link' (($skippedList.Count -eq 1) -and ($skippedList[0].reason -eq 'link (not copied)'))

  # A read-only target is refused without force_readonly, then replaced with it.
  $readonly = Join-Path $root 'readonly-target.txt'
  Set-Content -NoNewline -LiteralPath $readonly -Value 'old'
  (Get-Item -LiteralPath $readonly).IsReadOnly = $true
  $temp = New-BosunTempFile $root 'write'
  Set-Content -NoNewline -LiteralPath $temp -Value 'new'
  Throws 'replacing a read-only file is refused' { Move-BosunTempIntoPlace $temp $readonly }
  Move-BosunTempIntoPlace $temp $readonly -ForceReadOnly
  Check 'force_readonly replaces a read-only file' ((Get-Content -Raw -LiteralPath $readonly) -eq 'new')

  # A short upload exits 3, leaves no file and no temporary file. Run it in a child pwsh so its exit code is observable.
  $uploadProbe = Join-Path $root 'upload-short.ps1'
  $uploadPrefix = "function Set-BosunBodyStarted { }`n" + '$in = New-Object System.IO.MemoryStream (,[byte[]](1,2,3))' + "`n" + '$out = New-Object System.IO.MemoryStream' + "`n"
  Set-Content -Encoding UTF8 -LiteralPath $uploadProbe -Value ($uploadPrefix + $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'upload.ps1')))
  $env:BOSUN_STREAM_SIZE = '10'
  $env:BOSUN_PARAMS = '{"dir":' + $quoted + ',"name":"short.bin","jail":' + $quoted + '}'
  & pwsh -NoProfile -NonInteractive -File $uploadProbe | Out-Null
  Check 'a short upload exits 3' ($LASTEXITCODE -eq 3)
  Check 'a short upload leaves no file' (-not (Test-Path -LiteralPath (Join-Path $root 'short.bin')))
  Check 'a short upload leaves no temporary file' (@(Get-ChildItem -LiteralPath $root -Filter '.bosun-upload.*').Count -eq 0)
  Remove-Item Env:BOSUN_STREAM_SIZE
  Remove-Item Env:BOSUN_PARAMS
  Remove-BosunItem $root -Recursive
} else {
  Write-Host 'skip the end-to-end scripts: this host does not use Windows path rules'
}

if ($script:failures -gt 0) {
  Write-Host "FAILED $($script:failures) PowerShell check(s)"
  exit 1
}
Write-Host 'ALL POWERSHELL TESTS PASSED'
exit 0
