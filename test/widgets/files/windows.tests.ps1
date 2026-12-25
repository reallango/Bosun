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

# The copy undo helpers: a failed copy with no old item keeps what was copied; an overwrite restores the old item.
$undoRoot = Join-Path ([IO.Path]::GetTempPath()) ('bosun-undo-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $undoRoot | Out-Null
try {
  $kept = Join-Path $undoRoot 'kept.txt'
  Set-Content -NoNewline -LiteralPath $kept -Value 'copied'
  $keptNote = Undo-BosunFailedCopy $kept $null
  Check 'a failed copy with no old item keeps what was copied' ((Test-Path -LiteralPath $kept) -and [string]::IsNullOrEmpty($keptNote))
  $destFile = Join-Path $undoRoot 'dest.txt'
  $asideFile = Join-Path $undoRoot '.bosun-replace.test'
  Set-Content -NoNewline -LiteralPath $destFile -Value 'new'
  Set-Content -NoNewline -LiteralPath $asideFile -Value 'old'
  $restoredNote = Undo-BosunFailedCopy $destFile $asideFile
  Check 'a failed copy restores the old item and says so' (
    ((Get-Content -Raw -LiteralPath $destFile) -eq 'old') -and
    (-not (Test-Path -LiteralPath $asideFile)) -and
    ($restoredNote -like '*restored*')
  )
} finally {
  Remove-Item -LiteralPath $undoRoot -Recurse -Force
}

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

# ---- the NTFS permission helpers, on any host -----------------------------------------------------
Check 'FullControl mask' ((Get-BosunAclRightsMask 'FullControl') -eq 0x1F01FF)
Check 'Modify mask' ((Get-BosunAclRightsMask 'Modify') -eq 0x1301BF)
Check 'ReadAndExecute mask' ((Get-BosunAclRightsMask 'ReadAndExecute') -eq 0x200A9)
Check 'Read mask' ((Get-BosunAclRightsMask 'Read') -eq 0x20089)
Check 'Write mask' ((Get-BosunAclRightsMask 'Write') -eq 0x116)
Throws 'an unknown right is refused' { Get-BosunAclRightsMask 'Change' }
Check 'FullControl is named' ((Get-BosunAceRights 0x1F01FF) -join ',') -eq 'FullControl'
Check 'Modify is named' ((Get-BosunAceRights 0x1301BF) -join ',') -eq 'Modify'
Check 'ReadAndExecute is named' ((Get-BosunAceRights 0x200A9) -join ',') -eq 'ReadAndExecute'
Check 'Read is named' ((Get-BosunAceRights 0x20089) -join ',') -eq 'Read'
Check 'Write is named' ((Get-BosunAceRights 0x116) -join ',') -eq 'Write'
Check 'an unknown mask is Special' ((Get-BosunAceRights 0x1) -join ',') -eq 'Special'
Check 'ThisFolderOnly has no flags' (((Get-BosunAclAppliesFlags 'ThisFolderOnly').inherit -eq 0) -and ((Get-BosunAclAppliesFlags 'ThisFolderOnly').propagate -eq 0))
Check 'ThisFolderSubfoldersFiles inherits to both' (((Get-BosunAclAppliesFlags 'ThisFolderSubfoldersFiles').inherit -eq 3) -and ((Get-BosunAclAppliesFlags 'ThisFolderSubfoldersFiles').propagate -eq 0))
Check 'FilesOnly inherits only to files' (((Get-BosunAclAppliesFlags 'FilesOnly').inherit -eq 2) -and ((Get-BosunAclAppliesFlags 'FilesOnly').propagate -eq 2))
Throws 'an unknown applies-to is refused' { Get-BosunAclAppliesFlags 'Everything' }

function New-FakeAce([string]$sid, [bool]$allow, [int]$mask, [int]$inherit, [int]$propagate, [bool]$inherited) {
  $ref = [pscustomobject]@{ Value = $sid }
  $ref | Add-Member -MemberType ScriptMethod -Name Translate -Value { param($t) [pscustomobject]@{ Value = $this.Value } }
  $kind = [Security.AccessControl.AccessControlType]::Allow
  if (-not $allow) { $kind = [Security.AccessControl.AccessControlType]::Deny }
  return [pscustomobject]@{
    IdentityReference = $ref
    AccessControlType = $kind
    FileSystemRights = [Security.AccessControl.FileSystemRights]$mask
    InheritanceFlags = [Security.AccessControl.InheritanceFlags]$inherit
    PropagationFlags = [Security.AccessControl.PropagationFlags]$propagate
    IsInherited = $inherited
  }
}
function New-FakeAcl($aces) { return [pscustomobject]@{ Access = @($aces) } }

$folderFlags = Get-BosunAclAppliesFlags 'ThisFolderSubfoldersFiles'
$ace = New-FakeAce 'S-1-5-32-545' $true 0x20089 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'an explicit rule matches its exact fields' (Test-BosunAclRuleFields $ace 'S-1-5-32-545' 'allow' 0x20089 'ThisFolderSubfoldersFiles')
Check 'a different type does not match' (-not (Test-BosunAclRuleFields $ace 'S-1-5-32-545' 'deny' 0x20089 'ThisFolderSubfoldersFiles'))
Check 'different flags do not match' (-not (Test-BosunAclRuleFields $ace 'S-1-5-32-545' 'allow' 0x20089 'ThisFolderOnly'))
Check 'SYNCHRONIZE is cleared from Read' ((Get-BosunAclNormalizedMask 0x120089) -eq 0x20089)
Check 'SYNCHRONIZE is cleared from ReadAndExecute' ((Get-BosunAclNormalizedMask 0x1200A9) -eq 0x200A9)
Check 'SYNCHRONIZE is cleared from Modify' ((Get-BosunAclNormalizedMask 0x1301BF) -eq 0x301BF)
Check 'SYNCHRONIZE is cleared from FullControl' ((Get-BosunAclNormalizedMask 0x1F01FF) -eq 0xF01FF)
Check 'SYNCHRONIZE is cleared from Write' ((Get-BosunAclNormalizedMask 0x100116) -eq 0x116)
$storedRead = New-FakeAce 'S-1-5-32-545' $true 0x120089 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'a stored Read rule matches the named Read mask' (Test-BosunAclRuleFields $storedRead 'S-1-5-32-545' 'allow' 0x20089 'ThisFolderSubfoldersFiles' $false)
$storedReadExecute = New-FakeAce 'S-1-5-32-545' $true 0x1200A9 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'a stored ReadAndExecute rule matches the named mask' (Test-BosunAclRuleFields $storedReadExecute 'S-1-5-32-545' 'allow' 0x200A9 'ThisFolderSubfoldersFiles' $false)
$storedModify = New-FakeAce 'S-1-5-32-545' $true 0x1301BF ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'a stored Modify rule matches the named mask' (Test-BosunAclRuleFields $storedModify 'S-1-5-32-545' 'allow' 0x1301BF 'ThisFolderSubfoldersFiles' $false)
$storedFull = New-FakeAce 'S-1-5-32-545' $true 0x1F01FF ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'a stored FullControl rule matches the named mask' (Test-BosunAclRuleFields $storedFull 'S-1-5-32-545' 'allow' 0x1F01FF 'ThisFolderSubfoldersFiles' $false)
$read131209 = New-FakeAce 'S-1-5-32-545' $true 131209 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'Get-BosunAceMask reads FileSystemRights' ((Get-BosunAceMask $read131209) -eq 131209)
Check 'Read 131209 is named Read' (((Get-BosunAceRights 131209) -join ',') -eq 'Read')
Check 'ReadAndExecute 131241 is named ReadAndExecute' (((Get-BosunAceRights 131241) -join ',') -eq 'ReadAndExecute')
Check 'Modify 197055 is named Modify' (((Get-BosunAceRights 197055) -join ',') -eq 'Modify')
Check 'Modify 1245631 with Synchronize is named Modify' (((Get-BosunAceRights 1245631) -join ',') -eq 'Modify')
Check 'FullControl 2032127 is named FullControl' (((Get-BosunAceRights 2032127) -join ',') -eq 'FullControl')
Check 'Read 131209 matches the requested Read mask' (Test-BosunAclRuleFields $read131209 'S-1-5-32-545' 'allow' 0x20089 'ThisFolderSubfoldersFiles' $false)
$readExecute131241 = New-FakeAce 'S-1-5-32-545' $true 131241 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'ReadAndExecute 131241 matches the requested mask' (Test-BosunAclRuleFields $readExecute131241 'S-1-5-32-545' 'allow' 0x200A9 'ThisFolderSubfoldersFiles' $false)
$modify197055 = New-FakeAce 'S-1-5-32-545' $true 197055 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'Modify 197055 matches the requested Modify mask' (Test-BosunAclRuleFields $modify197055 'S-1-5-32-545' 'allow' 0x1301BF 'ThisFolderSubfoldersFiles' $false)
$modify1245631 = New-FakeAce 'S-1-5-32-545' $true 1245631 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'Modify 1245631 with Synchronize matches the requested mask' (Test-BosunAclRuleFields $modify1245631 'S-1-5-32-545' 'allow' 0x1301BF 'ThisFolderSubfoldersFiles' $false)
$full2032127 = New-FakeAce 'S-1-5-32-545' $true 2032127 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $false
Check 'FullControl 2032127 matches the requested mask' (Test-BosunAclRuleFields $full2032127 'S-1-5-32-545' 'allow' 0x1F01FF 'ThisFolderSubfoldersFiles' $false)
$maskRules = Get-BosunAclRules (New-FakeAcl @($read131209, $modify197055))
Check 'the acl dataset names Read 131209' (($maskRules[0].rights -join ',') -eq 'Read')
Check 'the acl dataset names Modify 197055' (($maskRules[1].rights -join ',') -eq 'Modify')
Check 'the acl dataset reports the raw mask' ($maskRules[1].mask -eq 197055)
Check 'Read 131209 counts as access' (Test-BosunAclAllowsAny (New-FakeAcl @($read131209)) @('S-1-5-32-545'))
Check 'Modify 1245631 counts as access' (Test-BosunAclAllowsAny (New-FakeAcl @($modify1245631)) @('S-1-5-32-545'))
$fileStoredRead = New-FakeAce 'S-1-5-32-545' $true 0x120089 0 0 $false
Check 'a stored file rule matches with flags None' (Test-BosunAclRuleFields $fileStoredRead 'S-1-5-32-545' 'allow' 0x20089 'ThisFolderSubfoldersFiles' $true)
Check 'a stored file rule is present' (Test-BosunAclRulePresent (New-FakeAcl @($fileStoredRead)) 'S-1-5-32-545' 'allow' 0x20089 'ThisFolderOnly' $true $true)
Check 'a folder rule is not a file rule' (-not (Test-BosunAclRuleFields $storedRead 'S-1-5-32-545' 'allow' 0x20089 'ThisFolderOnly' $true))
Check 'a stored Read mask counts as access' (Test-BosunAclAllowsAny (New-FakeAcl @($storedRead)) @('S-1-5-32-545'))
$diff = Get-BosunAclRuleDiff (New-FakeAcl @($storedRead)) 'S-1-5-32-545' 'allow' 0x116 'ThisFolderOnly' $true
Check 'the diff names the found rule' ($diff -match 'found Read')
$diffFull = Get-BosunAclRuleDiff (New-FakeAcl @($storedFull)) 'S-1-5-32-545' 'allow' 0x116 'ThisFolderOnly' $true
Check 'the diff names a stored FullControl rule' ($diffFull -match 'found FullControl')
$diffModify = Get-BosunAclRuleDiff (New-FakeAcl @($storedModify)) 'S-1-5-32-545' 'allow' 0x116 'ThisFolderOnly' $true
Check 'the diff names a stored Modify rule' ($diffModify -match 'found Modify')
$inheritedSystem = New-FakeAce 'S-1-5-18' $true 0x1F01FF 3 0 $true
$inheritedAdmins = New-FakeAce 'S-1-5-32-544' $true 0x1F01FF 3 0 $true
$explicitUsers = New-FakeAce 'S-1-5-32-545' $true 0x20089 0 0 $false
Throws 'inheritance removal with only inherited protected access is refused' { Assert-BosunAclLockout (New-FakeAcl @($inheritedSystem, $inheritedAdmins, $explicitUsers)) (New-BosunAclSnapshot @($explicitUsers)) 'change inheritance' }
$explicitSystem = New-FakeAce 'S-1-5-18' $true 0x1F01FF 0 0 $false
DoesNotThrow 'inheritance removal keeps explicit SYSTEM access' { Assert-BosunAclLockout (New-FakeAcl @($inheritedSystem, $explicitSystem)) (New-BosunAclSnapshot @($explicitSystem)) 'change inheritance' }
Check 'the applies-to name of ThisFolderOnly' ((Get-BosunAclAppliesName (New-FakeAce 'S-1-5-32-545' $true 0x20089 0 0 $false)) -eq 'ThisFolderOnly')
Check 'the applies-to name of ThisFolderSubfoldersFiles' ((Get-BosunAclAppliesName (New-FakeAce 'S-1-5-32-545' $true 0x20089 3 0 $false)) -eq 'ThisFolderSubfoldersFiles')
Check 'the applies-to name of ThisFolderSubfolders' ((Get-BosunAclAppliesName (New-FakeAce 'S-1-5-32-545' $true 0x20089 1 0 $false)) -eq 'ThisFolderSubfolders')
Check 'the applies-to name of ThisFolderFiles' ((Get-BosunAclAppliesName (New-FakeAce 'S-1-5-32-545' $true 0x20089 2 0 $false)) -eq 'ThisFolderFiles')
Check 'the applies-to name of SubfoldersFilesOnly' ((Get-BosunAclAppliesName (New-FakeAce 'S-1-5-32-545' $true 0x20089 3 2 $false)) -eq 'SubfoldersFilesOnly')
Check 'the applies-to name of SubfoldersOnly' ((Get-BosunAclAppliesName (New-FakeAce 'S-1-5-32-545' $true 0x20089 1 2 $false)) -eq 'SubfoldersOnly')
Check 'the applies-to name of FilesOnly' ((Get-BosunAclAppliesName (New-FakeAce 'S-1-5-32-545' $true 0x20089 2 2 $false)) -eq 'FilesOnly')
Check 'NoPropagateInherit is Special' ((Get-BosunAclAppliesName (New-FakeAce 'S-1-5-32-545' $true 0x20089 3 1 $false)) -eq 'Special')
Check 'the applies-to words name the subfolders and files' (((Get-BosunAceAppliesTo (New-FakeAce 'S-1-5-32-545' $true 0x20089 3 0 $false)) -join ',') -eq 'Subfolders,Files')
$rules = @(Get-BosunAclRules (New-FakeAcl @($ace)))
Check 'the rule list has the dataset shape' (($rules.Count -eq 1) -and ($rules[0].principal -eq 'S-1-5-32-545') -and ($rules[0].applies_to -eq 'ThisFolderSubfoldersFiles') -and (($rules[0].rights -join ',') -eq 'Read'))
Check 'inherited rules are marked' ((@(Get-BosunAclRules (New-FakeAcl @((New-FakeAce 'S-1-5-32-545' $true 0x20089 ([int]$folderFlags.inherit) ([int]$folderFlags.propagate) $true)))))[0].inherited)
Check 'explicit-only drops inherited rules' ((@(Get-BosunAclRules (New-FakeAcl @((New-FakeAce 'S-1-5-32-545' $true 0x20089 0 0 $true))) -ExplicitOnly)).Count -eq 0)
Check 'inherited-only keeps inherited rules as explicit' ((@(Get-BosunAclRules (New-FakeAcl @((New-FakeAce 'S-1-5-32-545' $true 0x20089 0 0 $true))) -InheritedOnly -AsExplicit))[0].inherited -eq $false)
Check 'SYSTEM is protected' (Test-BosunAclProtectedSid 'S-1-5-18')
Check 'Administrators is protected' (Test-BosunAclProtectedSid 'S-1-5-32-544')
Check 'Users is not protected' (-not (Test-BosunAclProtectedSid 'S-1-5-32-545'))
Check 'Everyone is broad' (Test-BosunAclBroadSid 'S-1-1-0')
Check 'Authenticated Users is broad' (Test-BosunAclBroadSid 'S-1-5-11')
Check 'Users is broad' (Test-BosunAclBroadSid 'S-1-5-32-545')
Check 'a normal group is not broad' (-not (Test-BosunAclBroadSid 'S-1-5-21-1-2-3-1001'))
$system = New-FakeAce 'S-1-5-18' $true 0x1F01FF 0 0 $false
$users = New-FakeAce 'S-1-5-32-545' $true 0x20089 0 0 $false
Throws 'the lock-out guard refuses losing SYSTEM' { Assert-BosunAclLockout (New-FakeAcl @($system, $users)) (New-FakeAcl @($users)) 'remove this rule' }
DoesNotThrow 'the lock-out guard keeps a change that leaves SYSTEM' { Assert-BosunAclLockout (New-FakeAcl @($system, $users)) (New-FakeAcl @($system, $users)) 'remove this rule' }
Throws 'the lock-out guard refuses losing Administrators' { Assert-BosunAclLockout (New-FakeAcl @((New-FakeAce 'S-1-5-32-544' $true 0x1F01FF 0 0 $false))) (New-FakeAcl @()) 'remove this rule' }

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

# ---- the transfer helpers -------------------------------------------------------------------------
# The tree row, the delete rel rules, the link-free parent check and the streaming hash need no Windows path, so they run
# on any host with pwsh. A function is taken from its file and dot-sourced on its own, so the script body never runs.
function Get-BosunTestFunction([string]$file, [string]$name) {
  $tokens = $null
  $errs = $null
  $ast = [System.Management.Automation.Language.Parser]::ParseFile($file, [ref]$tokens, [ref]$errs)
  $fn = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $n.Name -eq $name }, $true) | Select-Object -First 1
  if ($null -eq $fn) { throw "no function $name in $file" }
  return [scriptblock]::Create($fn.Extent.Text)
}
. (Get-BosunTestFunction (Join-Path $scripts 'tree.ps1') 'New-BosunTreeRow')
. (Get-BosunTestFunction (Join-Path $scripts 'tree.ps1') 'Get-BosunTreeFacts')
. (Get-BosunTestFunction (Join-Path $scripts 'delete_verified.ps1') 'ConvertFrom-BosunDeleteRel')
. (Get-BosunTestFunction (Join-Path $scripts 'delete_verified.ps1') 'Test-BosunDeleteRel')
. (Get-BosunTestFunction (Join-Path $scripts 'delete_verified.ps1') 'Get-BosunDeleteItemPath')
. (Get-BosunTestFunction (Join-Path $scripts 'delete_verified.ps1') 'Test-BosunDeletePathClear')
. (Get-BosunTestFunction (Join-Path $scripts 'delete_verified.ps1') 'Get-BosunDeleteProbe')
. (Get-BosunTestFunction (Join-Path $scripts 'delete_verified.ps1') 'Get-BosunDeleteProbeError')

Check 'a tree row is the compact manifest row' ((New-BosunTreeRow 'docs/note.md' 'file' 2 1797824683) -eq '{"rel_b64":"ZG9jcy9ub3RlLm1k","kind":"file","size":2,"modified":1797824683}')
Check 'an unreadable folder row says so' ((New-BosunTreeRow 'locked' 'dir' 0 5 -Unreadable) -eq '{"rel_b64":"bG9ja2Vk","kind":"dir","size":0,"modified":5,"unreadable":true}')
Check 'a hostile rel keeps its exact bytes' ((New-BosunTreeRow 'report [1] $x.txt' 'file' 8 1) -eq '{"rel_b64":"cmVwb3J0IFsxXSAkeC50eHQ=","kind":"file","size":8,"modified":1}')

# The delete contract: '-' is the base folder, anything else is base64 of the exact UTF-8 bytes.
Check 'the base rel is -' ((ConvertFrom-BosunDeleteRel '-') -eq '')
Check 'a rel decodes from base64 UTF-8' ((ConvertFrom-BosunDeleteRel 'ZG9jcy9ub3RlLm1k') -eq 'docs/note.md')
Check 'a Unicode rel decodes' ((ConvertFrom-BosunDeleteRel (Get-BosunNameB64 'ünï/code.txt')) -eq 'ünï/code.txt')
Check 'invalid base64 is refused' ($null -eq (ConvertFrom-BosunDeleteRel 'not base64!'))
Check 'invalid UTF-8 is refused' ($null -eq (ConvertFrom-BosunDeleteRel '//4='))
Check 'an empty rel is allowed' (Test-BosunDeleteRel '')
Check 'a nested rel is allowed' (Test-BosunDeleteRel 'docs/deep/note.md')
Check 'a hostile rel is allowed' (Test-BosunDeleteRel 'report [1] $x.txt')
Check 'an absolute rel is refused' (-not (Test-BosunDeleteRel '/etc/passwd'))
Check 'a backslash rel is refused' (-not (Test-BosunDeleteRel 'docs\note.md'))
Check 'a leading backslash rel is refused' (-not (Test-BosunDeleteRel '\docs'))
Check 'a drive rel is refused' (-not (Test-BosunDeleteRel 'C:/x'))
Check 'a stream rel is refused' (-not (Test-BosunDeleteRel 'docs/a.txt:stream'))
Check 'a dot-dot rel is refused' (-not (Test-BosunDeleteRel 'docs/../x'))
Check 'a dot rel is refused' (-not (Test-BosunDeleteRel './x'))
Check 'an empty component is refused' (-not (Test-BosunDeleteRel 'docs//x'))
Check 'a rel joins base with a backslash' ((Get-BosunDeleteItemPath 'C:\base' 'docs/note.md') -eq 'C:\base\docs\note.md')
Check 'the base rel is the base' ((Get-BosunDeleteItemPath 'C:\base' '') -eq 'C:\base')
Check 'a path with no link is clear' (Test-BosunDeletePathClear 'C:\base' 'docs/note.md')
Check 'the base itself is clear' (Test-BosunDeletePathClear 'C:\base' '')

# "Already gone" needs proof: ERROR_FILE_NOT_FOUND and ERROR_PATH_NOT_FOUND are absence, ERROR_ACCESS_DENIED is not.
Check 'a missing file is absent' ((Get-BosunDeleteProbeError (New-Object System.IO.FileNotFoundException 'no')) -eq 'absent')
Check 'a missing path is absent' ((Get-BosunDeleteProbeError (New-Object System.IO.DirectoryNotFoundException 'no')) -eq 'absent')
Check 'an access denial is not absence' ((Get-BosunDeleteProbeError (New-Object System.UnauthorizedAccessException 'no')) -eq 'denied')
Check 'ERROR_FILE_NOT_FOUND is absent' ((Get-BosunDeleteProbeError (New-Object System.IO.IOException -ArgumentList 'no', -2147024894)) -eq 'absent')
Check 'ERROR_PATH_NOT_FOUND is absent' ((Get-BosunDeleteProbeError (New-Object System.IO.IOException -ArgumentList 'no', -2147024893)) -eq 'absent')
Check 'ERROR_ACCESS_DENIED is denied' ((Get-BosunDeleteProbeError (New-Object System.IO.IOException -ArgumentList 'no', -2147024891)) -eq 'denied')
Check 'another error is unknown' ((Get-BosunDeleteProbeError (New-Object System.IO.IOException -ArgumentList 'no', -2147024751)) -eq 'unknown')

$transferProbe = Join-Path ([IO.Path]::GetTempPath()) ('bosun-transfer-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path $transferProbe | Out-Null
$probeFile = Join-Path $transferProbe 'a.txt'
Set-Content -NoNewline -LiteralPath $probeFile -Value 'abc'
Check 'an existing file is present' ((Get-BosunDeleteProbe $probeFile) -eq 'present')
Check 'a missing file is absent' ((Get-BosunDeleteProbe (Join-Path $transferProbe 'missing.txt')) -eq 'absent')
$fileFacts = Get-BosunTreeFacts (Get-Item -LiteralPath $probeFile -Force)
Check 'a file is kind file with its size' (($fileFacts[0] -eq 'file') -and ($fileFacts[1] -eq 3) -and ($fileFacts[2] -gt 0))
$dirFacts = Get-BosunTreeFacts (Get-Item -LiteralPath $transferProbe -Force)
Check 'a folder is kind dir with no size' (($dirFacts[0] -eq 'dir') -and ($dirFacts[1] -eq 0))
$probeLink = Join-Path $transferProbe 'a-link'
try { New-Item -ItemType SymbolicLink -Path $probeLink -Target $probeFile -ErrorAction Stop | Out-Null } catch { }
if (Test-Path -LiteralPath $probeLink) {
  $linkFacts = Get-BosunTreeFacts (Get-Item -LiteralPath $probeLink -Force)
  Check 'a reparse point is kind link with no size' (($linkFacts[0] -eq 'link') -and ($linkFacts[1] -eq 0))
}

Check 'a streamed hash is the SHA-256 of the bytes' ((Get-BosunFileSha256 $probeFile) -eq 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
$probeBig = Join-Path $transferProbe 'big.bin'
$bigBytes = New-Object byte[] 1572864
$bigBytes[0] = 7
$bigBytes[1572863] = 9
[IO.File]::WriteAllBytes($probeBig, $bigBytes)
$bigExpected = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes($probeBig))).Replace('-', '').ToLowerInvariant()
Check 'a file larger than the 1 MB buffer hashes the same' ((Get-BosunFileSha256 $probeBig) -eq $bigExpected)
Throws 'hashing a folder is refused' { Get-BosunFileSha256 $transferProbe }
Remove-Item -LiteralPath $transferProbe -Recurse -Force

# ---- the whole tree walk, on any host ---------------------------------------------------------------
# The tree script needs a drive letter only for three path helpers, so this run replaces those with POSIX
# pass-throughs and executes the shipped body unchanged: the frame stack, the row builder, the budget, the unreadable
# patch and the totals. It runs in a child pwsh because a refused listing ends with exit 1. This is the check that
# caught every folder being listed twice (once from its parent's listing, once when it was walked into), which broke
# every Windows folder transfer: the engine's second mkdir hit an existing name.
$walkOverrides = @'
function Get-BosunJailPath { return '/' }
function Join-BosunPath([string]$parent, [string]$name) {
  if ($parent.EndsWith('/')) { return $parent + $name }
  return $parent + '/' + $name
}
function Resolve-BosunItemPath([string]$raw, [string]$jail) {
  if (-not (Test-Path -LiteralPath $raw)) { throw ($raw + ' does not exist') }
  return [IO.Path]::GetFullPath($raw)
}
'@
$walkRoot = Join-Path ([IO.Path]::GetTempPath()) ('bosun-walk-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path (Join-Path $walkRoot 'sub/deep'), (Join-Path $walkRoot 'empty') | Out-Null
Set-Content -NoNewline -LiteralPath (Join-Path $walkRoot 'a.txt') -Value 'alpha'
Set-Content -NoNewline -LiteralPath (Join-Path $walkRoot 'sub/b.bin') -Value 'bb'
Set-Content -NoNewline -LiteralPath (Join-Path $walkRoot 'sub/deep/c.txt') -Value 'deep'
Set-Content -NoNewline -LiteralPath (Join-Path $walkRoot 'report [1] $x.txt') -Value 'hostile'
Set-Content -NoNewline -LiteralPath (Join-Path $walkRoot ' leading.txt') -Value 'space'
$walkLink = Join-Path $walkRoot 'docs-link'
try { New-Item -ItemType SymbolicLink -Path $walkLink -Target (Join-Path $walkRoot 'sub') -ErrorAction Stop | Out-Null } catch { }
$walkProbe = Join-Path ([IO.Path]::GetTempPath()) ('bosun-walk-run-' + [guid]::NewGuid().ToString('N') + '.ps1')
# The overrides go after the fragment and before the body: the fragment defines the same three names, so anything
# earlier would be replaced by the Windows versions.
Set-Content -Encoding UTF8 -LiteralPath $walkProbe -Value ($fragmentText + "`n" + $walkOverrides + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'tree.ps1')))
$env:BOSUN_PARAMS = (ConvertTo-BosunJson ([ordered]@{ path = $walkRoot; jail = '/' }))
$walkOut = @(& pwsh -NoProfile -NonInteractive -File $walkProbe 2>$null)
$walkCode = $LASTEXITCODE
$walk = $null
if ($walkOut.Count -gt 0) { try { $walk = $walkOut[0] | ConvertFrom-Json } catch { $walk = $null } }
Remove-Item -LiteralPath $walkProbe -Force
Remove-Item -LiteralPath $walkRoot -Recurse -Force
Check 'the walk runs end to end on any host' (($walkCode -eq 0) -and ($null -ne $walk))
$walkRels = @($walk.entries | ForEach-Object { [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$_.rel_b64)) })
Check 'the walk lists every item exactly once' (($walkRels | Sort-Object -Unique).Count -eq $walkRels.Count)
$walkExpected = @(' leading.txt', 'a.txt', 'docs-link', 'empty', 'report [1] $x.txt', 'sub', 'sub/b.bin', 'sub/deep', 'sub/deep/c.txt')
Check 'the walk lists the whole tree' (($walkRels.Count -eq $walkExpected.Count) -and (@($walkExpected | Where-Object { $walkRels -notcontains $_ }).Count -eq 0))
Check 'the walk counts the files and their bytes' (($walk.files -eq 5) -and ($walk.bytes -eq 23))
Check 'the walk reports a link without walking through it' ((@($walk.entries | Where-Object { $_.kind -eq 'link' }).Count -eq 1) -and ($walkRels -notcontains 'docs-link/b.bin'))
Check 'the walk lists a folder before its children' (([array]::IndexOf($walkRels, 'sub') -ge 0) -and ([array]::IndexOf($walkRels, 'sub/b.bin') -gt [array]::IndexOf($walkRels, 'sub')))
Check 'every walk rel is /-separated' (@($walkRels | Where-Object { $_.Contains('\') }).Count -eq 0)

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

  # the engine's last step of an overwrite: replace one regular file that the copy already verified
  $overwriteSource = Join-Path $root 'overwrite-src.txt'
  Set-Content -NoNewline -LiteralPath $overwriteSource -Value 'new'
  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString $overwriteSource) + ',"to":"renamed.txt","overwrite":"true","jail":' + $quoted + '}'
  $overwritten = ((& ([scriptblock]::Create($renameText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'rename overwrite replaces the file' (($overwritten.ok) -and ((Get-Content -Raw -LiteralPath (Join-Path $root 'renamed.txt')) -eq 'new') -and (-not (Test-Path -LiteralPath $overwriteSource)))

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

  # A nested x/x destination contains the source. keepboth and skip must still work; only an overwrite refuses it.
  $nestedCopy = Join-Path $root 'nested-copy'
  $nestedCopyA = Join-Path $nestedCopy 'a'
  $nestedCopyX = Join-Path $nestedCopyA 'x'
  New-Item -ItemType Directory -Force -Path (Join-Path $nestedCopyX 'x') | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path (Join-Path $nestedCopyX 'x') 'keep.txt') -Value 'keep'
  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString (Join-Path $nestedCopyX 'x')) + ',"to":' + (ConvertTo-BosunJsonString $nestedCopyA) + ',"jail":' + $quoted + ',"conflict":"keepboth","overwrite":"false"}'
  $nestedCopyKept = ((& ([scriptblock]::Create($copyText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'copy keepboth accepts a destination that contains the source' (
    ($nestedCopyKept.ok) -and
    (Test-Path -LiteralPath (Join-Path (Join-Path $nestedCopyA 'x (1)') 'keep.txt')) -and
    (Test-Path -LiteralPath (Join-Path (Join-Path $nestedCopyX 'x') 'keep.txt'))
  )

  $nestedMove = Join-Path $root 'nested-move'
  $nestedMoveA = Join-Path $nestedMove 'a'
  $nestedMoveX = Join-Path $nestedMoveA 'x'
  New-Item -ItemType Directory -Force -Path (Join-Path $nestedMoveX 'x') | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path (Join-Path $nestedMoveX 'x') 'keep.txt') -Value 'keep'
  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString (Join-Path $nestedMoveX 'x')) + ',"to":' + (ConvertTo-BosunJsonString $nestedMoveA) + ',"jail":' + $quoted + ',"conflict":"keepboth","overwrite":"false"}'
  $nestedMoveKept = ((& ([scriptblock]::Create($moveText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'move keepboth accepts a destination that contains the source' (
    ($nestedMoveKept.ok) -and
    (Test-Path -LiteralPath (Join-Path (Join-Path $nestedMoveA 'x (1)') 'keep.txt')) -and
    (-not (Test-Path -LiteralPath (Join-Path $nestedMoveX 'x')))
  )

  $nestedSkipCopy = Join-Path $root 'nested-skip-copy'
  $nestedSkipCopyA = Join-Path $nestedSkipCopy 'a'
  $nestedSkipCopyX = Join-Path $nestedSkipCopyA 'x'
  New-Item -ItemType Directory -Force -Path (Join-Path $nestedSkipCopyX 'x') | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path (Join-Path $nestedSkipCopyX 'x') 'keep.txt') -Value 'keep'
  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString (Join-Path $nestedSkipCopyX 'x')) + ',"to":' + (ConvertTo-BosunJsonString $nestedSkipCopyA) + ',"jail":' + $quoted + ',"conflict":"skip","overwrite":"false"}'
  $nestedSkipCopyResult = ((& ([scriptblock]::Create($copyText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'copy skip accepts a destination that contains the source' (
    ($nestedSkipCopyResult.ok) -and ($nestedSkipCopyResult.count -eq 0) -and
    (Test-Path -LiteralPath (Join-Path (Join-Path $nestedSkipCopyX 'x') 'keep.txt')) -and
    (-not (Test-Path -LiteralPath (Join-Path $nestedSkipCopyA 'x (1)')))
  )

  $nestedSkipMove = Join-Path $root 'nested-skip-move'
  $nestedSkipMoveA = Join-Path $nestedSkipMove 'a'
  $nestedSkipMoveX = Join-Path $nestedSkipMoveA 'x'
  New-Item -ItemType Directory -Force -Path (Join-Path $nestedSkipMoveX 'x') | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path (Join-Path $nestedSkipMoveX 'x') 'keep.txt') -Value 'keep'
  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString (Join-Path $nestedSkipMoveX 'x')) + ',"to":' + (ConvertTo-BosunJsonString $nestedSkipMoveA) + ',"jail":' + $quoted + ',"conflict":"skip","overwrite":"false"}'
  $nestedSkipMoveResult = ((& ([scriptblock]::Create($moveText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'move skip accepts a destination that contains the source' (
    ($nestedSkipMoveResult.ok) -and ($nestedSkipMoveResult.count -eq 0) -and
    (Test-Path -LiteralPath (Join-Path (Join-Path $nestedSkipMoveX 'x') 'keep.txt')) -and
    (-not (Test-Path -LiteralPath (Join-Path $nestedSkipMoveA 'x (1)')))
  )

  $hardCopyA = Join-Path $root 'hard-copy-a'
  $hardCopyB = Join-Path $root 'hard-copy-b'
  New-Item -ItemType Directory -Force -Path $hardCopyA | Out-Null
  New-Item -ItemType Directory -Force -Path $hardCopyB | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $hardCopyA 'f') -Value 'new'
  New-Item -ItemType HardLink -Path (Join-Path $hardCopyB 'f') -Target (Join-Path $hardCopyA 'f') | Out-Null
  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString (Join-Path $hardCopyA 'f')) + ',"to":' + (ConvertTo-BosunJsonString $hardCopyB) + ',"jail":' + $quoted + ',"conflict":"keepboth","overwrite":"false"}'
  $hardCopy = ((& ([scriptblock]::Create($copyText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'copy keepboth accepts a hard link to the source' (
    ($hardCopy.ok) -and (Test-Path -LiteralPath (Join-Path $hardCopyB 'f (1)')) -and
    (Test-Path -LiteralPath (Join-Path $hardCopyA 'f'))
  )

  # A failed move must never delete the destination: a cross-device move can copy everything and then fail while
  # removing the source. The partial copy is kept under a "(partial)" name and the old item goes back.
  $undoDir = Join-Path $root 'undo'
  New-Item -ItemType Directory -Force -Path $undoDir | Out-Null
  $undoDest = Join-Path $undoDir 'src'
  $undoAside = Join-Path $undoDir '.bosun-replace.test'
  New-Item -ItemType Directory -Force -Path $undoDest | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $undoDest 'new.txt') -Value 'new'
  New-Item -ItemType Directory -Force -Path $undoAside | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $undoAside 'old.txt') -Value 'old'
  $undoNote = Undo-BosunFailedMove $undoDest $undoAside
  Check 'a failed move keeps the partial copy and restores the old item' (
    (Test-Path -LiteralPath (Join-Path $undoDest 'old.txt')) -and
    (Test-Path -LiteralPath (Join-Path (Join-Path $undoDir 'src (partial)') 'new.txt')) -and
    (-not (Test-Path -LiteralPath $undoAside)) -and
    ($undoNote -like '*partial*') -and ($undoNote -like '*restored*')
  )
  $copyDest = Join-Path $undoDir 'copy'
  $copyAside = Join-Path $undoDir '.bosun-replace.copy'
  New-Item -ItemType Directory -Force -Path $copyDest | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $copyDest 'new.txt') -Value 'new'
  New-Item -ItemType Directory -Force -Path $copyAside | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $copyAside 'old.txt') -Value 'old'
  $copyNote = Undo-BosunFailedCopy $copyDest $copyAside
  Check 'a failed copy removes its partial copy and restores the old item' (
    (Test-Path -LiteralPath (Join-Path $copyDest 'old.txt')) -and
    (-not (Test-Path -LiteralPath (Join-Path $copyDest 'new.txt'))) -and
    (-not (Test-Path -LiteralPath $copyAside)) -and
    ($copyNote -like '*restored*')
  )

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

  # An upload whose declared size is known stops at that size: it never waits for the end of input (a Windows SSH
  # server can lose it). The stream still holds 15 more bytes after the 5 the script reads, and size 0 reads nothing.
  $uploadSizeProbe = Join-Path $root 'upload-size.ps1'
  $uploadSizePrefix = "function Set-BosunBodyStarted { }`n" + '$in = New-Object System.IO.MemoryStream (,[byte[]](1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20))' + "`n" + '$out = New-Object System.IO.MemoryStream' + "`n"
  Set-Content -Encoding UTF8 -LiteralPath $uploadSizeProbe -Value ($uploadSizePrefix + $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'upload.ps1')))
  $env:BOSUN_STREAM_SIZE = '5'
  $env:BOSUN_PARAMS = '{"dir":' + $quoted + ',"name":"sized.bin","jail":' + $quoted + '}'
  & pwsh -NoProfile -NonInteractive -File $uploadSizeProbe | Out-Null
  Check 'an upload stops at its declared size' ($LASTEXITCODE -eq 0)
  Check 'an upload keeps exactly the declared bytes' ((Get-Item -LiteralPath (Join-Path $root 'sized.bin')).Length -eq 5)
  $env:BOSUN_STREAM_SIZE = '0'
  $env:BOSUN_PARAMS = '{"dir":' + $quoted + ',"name":"empty.bin","jail":' + $quoted + '}'
  & pwsh -NoProfile -NonInteractive -File $uploadSizeProbe | Out-Null
  Check 'an upload of size 0 reads nothing' (($LASTEXITCODE -eq 0) -and ((Get-Item -LiteralPath (Join-Path $root 'empty.bin')).Length -eq 0))
  Remove-Item Env:BOSUN_STREAM_SIZE
  $env:BOSUN_PARAMS = '{"dir":' + $quoted + ',"name":"eof.bin","jail":' + $quoted + '}'
  & pwsh -NoProfile -NonInteractive -File $uploadSizeProbe | Out-Null
  Check 'an upload without a declared size reads to the end' (($LASTEXITCODE -eq 0) -and ((Get-Item -LiteralPath (Join-Path $root 'eof.bin')).Length -eq 20))
  Remove-Item Env:BOSUN_PARAMS

  # ---- the transfer scripts: tree, hash and delete_verified ---------------------------------------
  # The transfer engine copies through these three scripts, so they run here against a real tree with a junction, a
  # hostile name, a read-only file, a file another process holds and a file whose content changed behind the manifest.
  # Each run is a child pwsh: a failed script calls exit 1, which would end this test process.
  $transferRoot = Join-Path $root 'transfer'
  New-Item -ItemType Directory -Force -Path (Join-Path $transferRoot 'docs\deep') | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $transferRoot 'docs\deep\note.md') -Value 'y'
  Set-Content -NoNewline -LiteralPath (Join-Path $transferRoot 'report [1] $x.txt') -Value 'hostile'
  New-Item -ItemType Junction -Path (Join-Path $transferRoot 'docs-link') -Target (Join-Path $transferRoot 'docs') | Out-Null
  $transferQuoted = ConvertTo-BosunJsonString $transferRoot

  function Invoke-BosunTransferScript([string]$name, [string]$paramsJson) {
    $probe = Join-Path $root ('transfer-' + $name + '.ps1')
    $text = "function Set-BosunBodyStarted { }`n" + $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts ($name + '.ps1')))
    Set-Content -Encoding UTF8 -LiteralPath $probe -Value $text
    $env:BOSUN_PARAMS = $paramsJson
    $out = @(& pwsh -NoProfile -NonInteractive -File $probe 2>$null)
    $code = $LASTEXITCODE
    $json = $null
    if ($out.Count -gt 0) { try { $json = $out[0] | ConvertFrom-Json } catch { $json = $null } }
    return @{ exit = $code; json = $json }
  }
  function Get-BosunRelText($field) { return [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([string]$field)) }
  function Get-BosunContentHash([string]$path) {
    return [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([IO.File]::ReadAllBytes($path))).Replace('-', '').ToLowerInvariant()
  }

  $treeRun = Invoke-BosunTransferScript 'tree' ('{"path":' + $transferQuoted + ',"jail":' + $transferQuoted + '}')
  Check 'tree exits 0' ($treeRun.exit -eq 0)
  $treeManifest = $treeRun.json
  $rels = @($treeManifest.entries | ForEach-Object { Get-BosunRelText $_.rel_b64 })
  Check 'tree reports the root' ([string]::Equals([string]$treeManifest.root, $transferRoot, [StringComparison]::OrdinalIgnoreCase))
  Check 'tree lists a file two folders down' ($rels -contains 'docs/deep/note.md')
  Check 'tree keeps a hostile name' ($rels -contains 'report [1] $x.txt')
  Check 'tree reports a junction as a link' (@($treeManifest.entries | Where-Object { (Get-BosunRelText $_.rel_b64) -eq 'docs-link' })[0].kind -eq 'link')
  Check 'tree never lists through a junction' (-not ($rels -contains 'docs-link/deep/note.md'))
  Check 'tree counts the files and their bytes' (($treeManifest.files -eq 2) -and ($treeManifest.bytes -eq 8))
  Check 'tree is not truncated' ($null -eq $treeManifest.truncated)
  Check 'every tree rel is /-separated' (@($rels | Where-Object { $_.Contains('\') }).Count -eq 0)
  # A folder listed twice made the engine's second mkdir fail, so no Windows folder transfer worked at all.
  Check 'tree lists every item exactly once' (($rels | Sort-Object -Unique).Count -eq $rels.Count)

  $notePath = Join-Path $transferRoot 'docs\deep\note.md'
  $hashRun = Invoke-BosunTransferScript 'hash' ('{"path":' + (ConvertTo-BosunJsonString $notePath) + ',"jail":' + $transferQuoted + '}')
  Check 'hash exits 0' ($hashRun.exit -eq 0)
  Check 'hash reports size, time and SHA-256' (($hashRun.json.ok) -and ($hashRun.json.size -eq 1) -and ($hashRun.json.sha256.Length -eq 64) -and ($hashRun.json.modified -gt 0))
  Check 'hash is the SHA-256 of the content' ($hashRun.json.sha256 -eq (Get-BosunContentHash $notePath))
  $hashLink = Invoke-BosunTransferScript 'hash' ('{"path":' + (ConvertTo-BosunJsonString (Join-Path $transferRoot 'docs-link')) + ',"jail":' + $transferQuoted + '}')
  Check 'hash refuses a junction' (($hashLink.exit -ne 0) -and ($hashLink.json.error -match 'symbolic link'))
  $hashDir = Invoke-BosunTransferScript 'hash' ('{"path":' + (ConvertTo-BosunJsonString (Join-Path $transferRoot 'docs')) + ',"jail":' + $transferQuoted + '}')
  Check 'hash refuses a folder' (($hashDir.exit -ne 0) -and ($hashDir.json.error -match 'folder'))

  $heldPath = Join-Path $transferRoot 'held.txt'
  Set-Content -NoNewline -LiteralPath $heldPath -Value 'held'
  $hold = [IO.File]::Open($heldPath, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
  $hashHeld = Invoke-BosunTransferScript 'hash' ('{"path":' + (ConvertTo-BosunJsonString $heldPath) + ',"jail":' + $transferQuoted + '}')
  $hold.Dispose()
  Check 'hash names a file another process holds' (($hashHeld.exit -ne 0) -and ($hashHeld.json.error -match 'in use by another process'))

  # ---- set_mtime: the engine's preserve-mtime step ------------------------------------------------
  $stampPath = Join-Path $transferRoot 'stamp.txt'
  Set-Content -NoNewline -LiteralPath $stampPath -Value 'stamp'
  $stampQuoted = ConvertTo-BosunJsonString $stampPath
  $stampWant = 1797824683
  $stampRun = Invoke-BosunTransferScript 'set_mtime' ('{"path":' + $stampQuoted + ',"modified":"' + $stampWant + '","jail":' + $transferQuoted + '}')
  Check 'set_mtime exits 0' ($stampRun.exit -eq 0)
  Check 'set_mtime answers ok with the path and the moment' (($stampRun.json.ok) -and ($stampRun.json.modified -eq $stampWant) -and ([string]::Equals([string]$stampRun.json.path, $stampPath, [StringComparison]::OrdinalIgnoreCase)))
  Check 'set_mtime really changed the file' ((Get-BosunEpoch (Get-Item -LiteralPath $stampPath).LastWriteTimeUtc) -eq $stampWant)
  $stampDir = Invoke-BosunTransferScript 'set_mtime' ('{"path":' + (ConvertTo-BosunJsonString (Join-Path $transferRoot 'docs')) + ',"modified":"1","jail":' + $transferQuoted + '}')
  Check 'set_mtime refuses a folder' (($stampDir.exit -ne 0) -and ($stampDir.json.error -match 'folder'))
  $stampLink = Invoke-BosunTransferScript 'set_mtime' ('{"path":' + (ConvertTo-BosunJsonString (Join-Path $transferRoot 'docs-link')) + ',"modified":"1","jail":' + $transferQuoted + '}')
  Check 'set_mtime refuses a junction' (($stampLink.exit -ne 0) -and ($stampLink.json.error -match 'symbolic link'))
  (Get-Item -LiteralPath $stampPath).IsReadOnly = $true
  $stampReadOnly = Invoke-BosunTransferScript 'set_mtime' ('{"path":' + $stampQuoted + ',"modified":"5","jail":' + $transferQuoted + '}')
  $stampAfter = Get-BosunEpoch (Get-Item -LiteralPath $stampPath).LastWriteTimeUtc
  (Get-Item -LiteralPath $stampPath).IsReadOnly = $false
  Check 'set_mtime reports a read-only file and leaves its time alone' (($stampReadOnly.exit -ne 0) -and ($stampReadOnly.json.error -match 'read-only') -and ($stampAfter -eq $stampWant))
  $stampBad = Invoke-BosunTransferScript 'set_mtime' ('{"path":' + $stampQuoted + ',"modified":"-1","jail":' + $transferQuoted + '}')
  Check 'set_mtime refuses a negative moment' (($stampBad.exit -ne 0) -and ($stampBad.json.error -match 'seconds since the epoch'))

  # ---- delete_verified: verified files go, changed or read-only ones stay --------------------------
  $delRoot = Join-Path $root 'delete-base'
  New-Item -ItemType Directory -Force -Path (Join-Path $delRoot 'sub\deep') | Out-Null
  New-Item -ItemType Directory -Force -Path (Join-Path $delRoot 'keep') | Out-Null
  Set-Content -NoNewline -LiteralPath (Join-Path $delRoot 'sub\deep\a.txt') -Value 'aaa'
  Set-Content -NoNewline -LiteralPath (Join-Path $delRoot 'sub\b.txt') -Value 'bbb'
  Set-Content -NoNewline -LiteralPath (Join-Path $delRoot 'changed.txt') -Value 'ccc'
  Set-Content -NoNewline -LiteralPath (Join-Path $delRoot 'nohash.txt') -Value 'nnn'
  Set-Content -NoNewline -LiteralPath (Join-Path $delRoot 'readonly.txt') -Value 'ddd'
  Set-Content -NoNewline -LiteralPath (Join-Path $delRoot 'keep\kept.txt') -Value 'kkk'
  (Get-Item -LiteralPath (Join-Path $delRoot 'readonly.txt')).IsReadOnly = $true
  New-Item -ItemType Junction -Path (Join-Path $delRoot 'linkdir') -Target (Join-Path $delRoot 'sub') | Out-Null
  Check 'a folder in the path that is a junction is not clear' (-not (Test-BosunDeletePathClear $delRoot 'linkdir/x'))

  function New-BosunDeleteFileLine([string]$rel) {
    $p = Join-Path $delRoot ($rel.Replace('/', '\'))
    $item = Get-Item -LiteralPath $p
    return (Get-BosunNameB64 $rel) + "`t" + $item.Length + "`t" + (Get-BosunEpoch $item.LastWriteTimeUtc) + "`t" + (Get-BosunContentHash $p)
  }
  $changedPath = Join-Path $delRoot 'changed.txt'
  $changedItem = Get-Item -LiteralPath $changedPath
  $changedLine = (Get-BosunNameB64 'changed.txt') + "`t" + $changedItem.Length + "`t" + (Get-BosunEpoch $changedItem.LastWriteTimeUtc) + "`t" + (Get-BosunContentHash $changedPath)
  # The same size and the same modified time, with different content: only the re-read hash can catch this.
  Set-Content -NoNewline -LiteralPath $changedPath -Value 'ddd'
  (Get-Item -LiteralPath $changedPath).LastWriteTimeUtc = $changedItem.LastWriteTimeUtc
  $changedAgain = Get-Item -LiteralPath $changedPath
  Check 'the changed file kept its size and time' (($changedAgain.Length -eq 3) -and ((Get-BosunEpoch $changedAgain.LastWriteTimeUtc) -eq (Get-BosunEpoch $changedItem.LastWriteTimeUtc)))

  $deleteFiles = @(
    (New-BosunDeleteFileLine 'sub/deep/a.txt'),
    (New-BosunDeleteFileLine 'sub/b.txt'),
    $changedLine,
    (New-BosunDeleteFileLine 'readonly.txt'),
    ((Get-BosunNameB64 'missing.txt') + "`t1`t1`t" + ('0' * 64)),
    ((Get-BosunNameB64 'nohash.txt') + "`t3`t" + (Get-BosunEpoch (Get-Item -LiteralPath (Join-Path $delRoot 'nohash.txt')).LastWriteTimeUtc)),
    ((Get-BosunNameB64 'linkdir') + "`t0`t0`t" + ('0' * 64))
  ) -join "`n"
  # The same folder twice: the first delete removes it, so the second is "already gone", never a failure.
  $deleteDirs = @((Get-BosunNameB64 'sub/deep'), (Get-BosunNameB64 'sub/deep'), (Get-BosunNameB64 'keep'), '-') -join "`n"
  $delRun = Invoke-BosunTransferScript 'delete_verified' ('{"base":' + (ConvertTo-BosunJsonString $delRoot) + ',"files":' + (ConvertTo-BosunJsonString $deleteFiles) + ',"dirs":' + (ConvertTo-BosunJsonString $deleteDirs) + ',"jail":' + (ConvertTo-BosunJsonString $delRoot) + '}')
  Check 'delete_verified exits 0' ($delRun.exit -eq 0)
  $deletedRels = @($delRun.json.deleted | ForEach-Object { Get-BosunRelText $_ })
  $skippedRels = @{}
  foreach ($s in @($delRun.json.skipped)) { $skippedRels[(Get-BosunRelText $s.rel_b64)] = $s.reason }
  $failedRels = @{}
  foreach ($f in @($delRun.json.failed)) { $failedRels[(Get-BosunRelText $f.rel_b64)] = $f.reason }
  Check 'a verified file is deleted' (($deletedRels -contains 'sub/deep/a.txt') -and (-not (Test-Path -LiteralPath (Join-Path $delRoot 'sub\deep\a.txt'))))
  Check 'a verified file beside a junction is deleted' (($deletedRels -contains 'sub/b.txt') -and (-not (Test-Path -LiteralPath (Join-Path $delRoot 'sub\b.txt'))))
  Check 'an empty folder is deleted' (($deletedRels -contains 'sub/deep') -and (-not (Test-Path -LiteralPath (Join-Path $delRoot 'sub\deep'))))
  Check 'a changed file is kept' (($skippedRels['changed.txt'] -eq 'changed since the copy') -and (Test-Path -LiteralPath $changedPath))
  Check 'a read-only file is kept' (($skippedRels['readonly.txt'] -eq 'read-only') -and (Test-Path -LiteralPath (Join-Path $delRoot 'readonly.txt')))
  Check 'a missing file is already gone' ($skippedRels['missing.txt'] -eq 'already gone')
  Check 'a file without a content hash is kept' (($skippedRels['nohash.txt'] -eq 'no content hash') -and (Test-Path -LiteralPath (Join-Path $delRoot 'nohash.txt')))
  Check 'a non-empty folder is skipped' ($skippedRels['keep'] -eq 'not empty')
  Check 'a folder named twice is already gone the second time' ($skippedRels['sub/deep'] -eq 'already gone')
  Check 'the base folder itself is refused' ($skippedRels[''] -match 'allowed folder')
  Check 'a junction is refused, never deleted' (($failedRels['linkdir'] -eq 'it is now a symbolic link') -and (Test-Path -LiteralPath (Join-Path $delRoot 'linkdir')))
  Check 'the junction target keeps its folder' (Test-Path -LiteralPath (Join-Path $delRoot 'sub'))

  # A root that is really gone, under a folder that is readable, is still "already gone" and is not created.
  $goneRoot = Join-Path $root 'delete-gone-base'
  $goneFiles = (Get-BosunNameB64 'x.txt') + "`t1`t1`t" + ('0' * 64)
  $goneRun = Invoke-BosunTransferScript 'delete_verified' ('{"base":' + (ConvertTo-BosunJsonString $goneRoot) + ',"files":' + (ConvertTo-BosunJsonString $goneFiles) + ',"dirs":"","jail":' + (ConvertTo-BosunJsonString $root) + '}')
  Check 'delete_verified exits 0 for a missing base' ($goneRun.exit -eq 0)
  $goneSkipped = @{}
  foreach ($s in @($goneRun.json.skipped)) { $goneSkipped[(Get-BosunRelText $s.rel_b64)] = $s.reason }
  Check 'a missing base is already gone' ($goneSkipped['x.txt'] -eq 'already gone')
  Check 'a missing base is not created' (-not (Test-Path -LiteralPath $goneRoot))

  # ---- the engine's staging folder: mkdir, upload into it, then rename it into place --------------
  # The engine copies into a hidden staging folder and renames it onto the final name, both in the same parent.
  $stageParent = Join-Path $root 'staging'
  New-Item -ItemType Directory -Force -Path $stageParent | Out-Null
  $stageQuoted = ConvertTo-BosunJsonString $stageParent
  $stageDir = Join-Path $stageParent '.bosun-transfer-abc'
  $env:BOSUN_PARAMS = '{"dir":' + $stageQuoted + ',"name":".bosun-transfer-abc","jail":' + $quoted + '}'
  $staged = ((& ([scriptblock]::Create($mkdirText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'mkdir creates the hidden staging folder' (($staged.ok) -and (Test-Path -LiteralPath $stageDir))
  $env:BOSUN_PARAMS = '{"dir":' + (ConvertTo-BosunJsonString $stageDir) + ',"name":"sub","jail":' + $quoted + '}'
  $stagedSub = ((& ([scriptblock]::Create($mkdirText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'mkdir creates a folder inside the staging folder' (($stagedSub.ok) -and (Test-Path -LiteralPath (Join-Path $stageDir 'sub')))

  $stageUploadProbe = Join-Path $root 'upload-stage.ps1'
  $stagePrefix = "function Set-BosunBodyStarted { }`n" + '$in = New-Object System.IO.MemoryStream (,[byte[]](104,105))' + "`n" + '$out = New-Object System.IO.MemoryStream' + "`n"
  Set-Content -Encoding UTF8 -LiteralPath $stageUploadProbe -Value ($stagePrefix + $fragmentText + "`n" + (Get-Content -Raw -LiteralPath (Join-Path $scripts 'upload.ps1')))
  $env:BOSUN_STREAM_SIZE = '2'
  $env:BOSUN_PARAMS = '{"dir":' + (ConvertTo-BosunJsonString (Join-Path $stageDir 'sub')) + ',"name":"a.txt","jail":' + $quoted + '}'
  & pwsh -NoProfile -NonInteractive -File $stageUploadProbe | Out-Null
  $stageUploadCode = $LASTEXITCODE
  Remove-Item Env:BOSUN_STREAM_SIZE
  Check 'upload writes into the staging folder' (($stageUploadCode -eq 0) -and ((Get-Content -Raw -LiteralPath (Join-Path $stageDir 'sub\a.txt')) -eq 'hi'))

  $env:BOSUN_PARAMS = '{"path":' + (ConvertTo-BosunJsonString $stageDir) + ',"to":"final","jail":' + $quoted + '}'
  $stageRenamed = ((& ([scriptblock]::Create($renameText))) | Select-Object -First 1) | ConvertFrom-Json
  Check 'rename moves the staging folder into place' (($stageRenamed.ok) -and (Test-Path -LiteralPath (Join-Path $stageParent 'final\sub\a.txt')) -and (-not (Test-Path -LiteralPath $stageDir)))

  Remove-Item Env:BOSUN_PARAMS
  Remove-BosunItem $root -Recursive
} else {
  Write-Host 'skip the end-to-end scripts: this host does not use Windows path rules'
}

# ---- a parent the account may not open, and an item the account may reach ---------------------------------------
# An SSH login is a network logon, so C:\Users\Public (INTERACTIVE, SERVICE and BATCH only) cannot be opened even
# though a child with Modify rights can: Windows lets a caller use a child it may reach. The native path helper and the
# Windows path rules are faked here, because CreateFileW on a denied folder cannot be produced on a portable test host.
# The rule: only an existing item that is not a link, whose own final path is inside the jail and whose leaf is the name
# asked for, is accepted; every other case keeps the refusal it has today.
& {
  $deny = '!denied'
  $paths = @{}
  $items = @{}
  $links = @{}
  $dirs = @{}
  function ConvertTo-BosunNormalPath([string]$raw) { return $raw.TrimEnd('\') }
  function Resolve-BosunFinalPath([string]$path) {
    $key = $path.ToLowerInvariant()
    if (-not $paths.ContainsKey($key)) { throw ($path + ' does not exist') }
    $value = $paths[$key]
    if ($value -eq $deny) { throw 'permission denied' }
    return $value
  }
  function Test-BosunExists([string]$path) { return $items.ContainsKey($path.ToLowerInvariant()) }
  function Test-BosunLink([string]$path) { return $links.ContainsKey($path.ToLowerInvariant()) }
  function Test-BosunIsDir([string]$path) { return $dirs.ContainsKey($path.ToLowerInvariant()) }
  function Refusal([scriptblock]$block) {
    try { & $block | Out-Null } catch { return (Get-BosunInnerError $_).Message }
    return 'no refusal'
  }

  # The allowed folder is C:\Users; C:\Users\Public is the parent the account may not open, and lw is the item it may.
  $jail = 'C:\Users'
  $paths['c:\users\public'] = $deny
  $paths['c:\users\public\lw'] = 'C:\Users\Public\lw'
  $items['c:\users\public\lw'] = $true
  Check 'a denied parent with an existing item resolves the item' ((Resolve-BosunItemPath 'C:\Users\Public\lw' $jail) -eq 'C:\Users\Public\lw')
  Check 'the write path accepts the same item' ((Resolve-BosunWritePath 'C:\Users\Public\lw' $jail) -eq 'C:\Users\Public\lw')
  Check 'the destination path accepts the same existing item' ((Resolve-BosunDestPath 'C:\Users\Public\lw' $jail) -eq 'C:\Users\Public\lw')

  # The leaf must be the name asked for, without case. An 8.3 short name resolves to a different leaf and cannot be
  # confirmed without the parent, so it is refused rather than guessed.
  $paths['c:\users\public\lw'] = 'C:\Users\Public\LW'
  Check 'the leaf name matches without case' ((Resolve-BosunItemPath 'C:\Users\Public\lw' $jail) -eq 'C:\Users\Public\LW')
  $paths['c:\users\public\lw'] = 'C:\Users\Public\elsewhere'
  Check 'a final path with another leaf is refused' ((Refusal { Resolve-BosunItemPath 'C:\Users\Public\lw' $jail }) -eq 'permission denied')
  $paths['c:\users\public\lw'] = 'C:\Users\Public\lw'

  # A name that is not there yet has nothing to resolve, and an item that cannot be opened has no proof either.
  Check 'a denied parent refuses an absent item' ((Refusal { Resolve-BosunItemPath 'C:\Users\Public\gone' $jail }) -eq 'permission denied')
  Check 'a denied parent refuses a new name under it' ((Refusal { Resolve-BosunDestPath 'C:\Users\Public\new.txt' $jail }) -eq 'permission denied')
  $paths['c:\users\public\lw'] = $deny
  Check 'a denied parent refuses an item that cannot be opened' ((Refusal { Resolve-BosunItemPath 'C:\Users\Public\lw' $jail }) -eq 'permission denied')

  # The item itself is never a link on this path.
  $paths['c:\users\public\lw'] = 'C:\Users\Public\lw'
  $links['c:\users\public\lw'] = $true
  Check 'a denied parent refuses an item that is a link' ((Refusal { Resolve-BosunItemPath 'C:\Users\Public\lw' $jail }) -eq 'permission denied')
  Check 'the write path refuses the link too' ((Refusal { Resolve-BosunWritePath 'C:\Users\Public\lw' $jail }) -eq 'permission denied')
  $links.Remove('c:\users\public\lw')

  # The item's own final path is the proof: outside the jail it refuses, including a junction in the middle of the path.
  $paths['c:\users\public\lw'] = 'C:\Windows\lw'
  Check 'a final path outside the jail is refused' ((Refusal { Resolve-BosunItemPath 'C:\Users\Public\lw' $jail }) -eq 'permission denied')
  $paths['c:\users\public\lw'] = 'C:\Users\Public\lw'
  $paths['c:\users\public\jump'] = $deny
  $paths['c:\users\public\jump\file.txt'] = 'C:\Windows\file.txt'
  $items['c:\users\public\jump\file.txt'] = $true
  Check 'a junction in the middle that points outside the jail is refused' ((Refusal { Resolve-BosunDestPath 'C:\Users\Public\jump\file.txt' $jail }) -eq 'permission denied')
  $paths['c:\users\public\jump\file.txt'] = 'C:\Users\Public\real\file.txt'
  Check 'a junction in the middle that stays inside the jail resolves to its target' ((Resolve-BosunDestPath 'C:\Users\Public\jump\file.txt' $jail) -eq 'C:\Users\Public\real\file.txt')

  # A folder proved by its own path is still not a file for the write path.
  $dirs['c:\users\public\lw'] = $true
  Check 'a folder proved by its own path is resolved as an item' ((Resolve-BosunItemPath 'C:\Users\Public\lw' $jail) -eq 'C:\Users\Public\lw')
  Check 'a folder proved by its own path is not a file' ((Refusal { Resolve-BosunWritePath 'C:\Users\Public\lw' $jail }) -eq 'not a file')
  $dirs.Remove('c:\users\public\lw')

  # When the parent can be resolved nothing changes: an absent name is kept as written, a junction parent is the target
  # folder, and a parent outside the jail is still refused.
  $paths['c:\users\me\docs'] = 'C:\Users\me\docs'
  Check 'a resolvable parent still keeps a new name as written' ((Resolve-BosunDestPath 'C:\Users\me\docs\new.txt' $jail) -eq 'C:\Users\me\docs\new.txt')
  $paths['c:\users\me\jump'] = 'C:\Users\me\real'
  Check 'a resolvable junction parent still resolves to its target' ((Resolve-BosunDestPath 'C:\Users\me\jump\new.txt' $jail) -eq 'C:\Users\me\real\new.txt')
  $paths['c:\users\me\jump'] = 'C:\Windows'
  Check 'a resolvable parent outside the jail is still refused' ((Refusal { Resolve-BosunDestPath 'C:\Users\me\jump\new.txt' $jail }) -eq 'C:\Users\me\jump\new.txt is outside the allowed folder')
}

if ($script:failures -gt 0) {
  Write-Host "FAILED $($script:failures) PowerShell check(s)"
  exit 1
}
Write-Host 'ALL POWERSHELL TESTS PASSED'
exit 0
