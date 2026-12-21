# >>> common helpers (paths, jail, JSON, links, budget)
# Shared by every File Manager Windows script. Windows PowerShell 5.1 only: no "&&", no ternary, no "-AsArray", no
# "ForEach-Object -Parallel", and no ConvertTo-Json for results (it turns a one-element array into an object).
# A name or a path is never put into a command line: every call uses .NET APIs or -LiteralPath.
# This file only defines functions, so the package's "include" can insert it above the script body.
# The jail is a guard rail, not a security boundary: the account's own NTFS permissions decide what it can reach.

# ---- parameters ------------------------------------------------------------------------------------------------

# The parameters arrive as $env:BOSUN_PARAM_<name> and as one JSON object in $env:BOSUN_PARAMS. Windows drops an
# environment variable whose value is empty, so the JSON object is read first: it keeps an empty parameter empty.
function Get-BosunParams {
  $map = @{}
  $json = $env:BOSUN_PARAMS
  if (-not [string]::IsNullOrEmpty($json)) {
    try {
      $obj = $json | ConvertFrom-Json
      foreach ($p in $obj.PSObject.Properties) { $map[$p.Name] = [string]$p.Value }
    } catch { }
  }
  return $map
}

function Get-BosunParam([string]$name, [string]$default) {
  $map = Get-BosunParams
  if ($map.ContainsKey($name)) { return [string]$map[$name] }
  $v = [Environment]::GetEnvironmentVariable('BOSUN_PARAM_' + $name)
  if ($null -ne $v) { return $v }
  return $default
}

# ---- JSON ------------------------------------------------------------------------------------------------------

# One JSON string literal, quotes included. Control characters become \uXXXX; a UTF-16 surrogate without its pair
# cannot be encoded as UTF-8, so it becomes "?" (the item is flagged "invalid" by the caller). The C# writer keeps a
# multi-megabyte file's content fast; the PowerShell loop is the fallback for a host that cannot compile it.
function ConvertTo-BosunJsonString([string]$s) {
  if ('BosunWin32Path' -as [type]) {
    $sb = New-Object System.Text.StringBuilder
    [void][BosunWin32Path]::AppendJsonString($sb, $s)
    return $sb.ToString()
  }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $i = 0
  while ($i -lt $s.Length) {
    $c = $s[$i]
    $code = [int]$c
    if ($c -eq '"') { [void]$sb.Append('\"') }
    elseif ($c -eq '\') { [void]$sb.Append('\\') }
    elseif ($code -eq 8) { [void]$sb.Append('\b') }
    elseif ($code -eq 9) { [void]$sb.Append('\t') }
    elseif ($code -eq 10) { [void]$sb.Append('\n') }
    elseif ($code -eq 12) { [void]$sb.Append('\f') }
    elseif ($code -eq 13) { [void]$sb.Append('\r') }
    elseif ($code -lt 32 -or $code -eq 127) { [void]$sb.Append(('\u{0:x4}' -f $code)) }
    elseif ($code -ge 0xD800 -and $code -le 0xDBFF) {
      $paired = $false
      if ($i + 1 -lt $s.Length) {
        $next = [int]$s[$i + 1]
        if ($next -ge 0xDC00 -and $next -le 0xDFFF) {
          [void]$sb.Append($c)
          [void]$sb.Append($s[$i + 1])
          $i++
          $paired = $true
        }
      }
      if (-not $paired) { [void]$sb.Append('?') }
    }
    elseif ($code -ge 0xDC00 -and $code -le 0xDFFF) { [void]$sb.Append('?') }
    else { [void]$sb.Append($c) }
    $i++
  }
  [void]$sb.Append('"')
  return $sb.ToString()
}

# True when the name holds a UTF-16 surrogate that has no pair, so its UTF-8 form is not the name's bytes.
function Test-BosunInvalidName([string]$s) {
  $i = 0
  while ($i -lt $s.Length) {
    $code = [int]$s[$i]
    if ($code -ge 0xD800 -and $code -le 0xDBFF) {
      if ($i + 1 -lt $s.Length) {
        $next = [int]$s[$i + 1]
        if ($next -ge 0xDC00 -and $next -le 0xDFFF) { $i += 2; continue }
      }
      return $true
    }
    if ($code -ge 0xDC00 -and $code -le 0xDFFF) { return $true }
    $i++
  }
  return $false
}

function Get-BosunNameB64([string]$s) {
  return [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($s))
}

# A small JSON writer of our own: an ordered hashtable is an object, any other enumerable is an array (also with one
# element), and strings, numbers, booleans and null are written as they are.
function ConvertTo-BosunJson($v) {
  if ($null -eq $v) { return 'null' }
  if ($v -is [bool]) { if ($v) { return 'true' } return 'false' }
  if ($v -is [string]) { return ConvertTo-BosunJsonString $v }
  if ($v -is [System.Collections.IDictionary]) {
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($k in $v.Keys) {
      [void]$parts.Add((ConvertTo-BosunJsonString ([string]$k)) + ':' + (ConvertTo-BosunJson $v[$k]))
    }
    return '{' + ($parts -join ',') + '}'
  }
  if ($v -is [System.Collections.IEnumerable]) {
    $parts = New-Object System.Collections.Generic.List[string]
    foreach ($x in $v) { [void]$parts.Add((ConvertTo-BosunJson $x)) }
    return '[' + ($parts -join ',') + ']'
  }
  if ($v -is [int] -or $v -is [long] -or $v -is [double] -or $v -is [decimal]) {
    return [string]::Format([Globalization.CultureInfo]::InvariantCulture, '{0}', $v)
  }
  return ConvertTo-BosunJsonString ([string]$v)
}

# ---- output ----------------------------------------------------------------------------------------------------

# UTF-8 without a BOM, as one string through PowerShell's own writer. [Console]::OpenStandardOutput() is never used:
# on Windows PowerShell 5.1 it stalls after about 0.5 MB when stdout is an SSH pipe.
function Write-BosunProtocol([string]$text) {
  try { [Console]::OutputEncoding = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList @($false) } catch { }
  Write-Output $text
}

function Write-BosunJson([string]$text) {
  Write-BosunProtocol $text
}

# A failed ordinary script: one {"error":"..."} line on stdout (the dataset result) and "ERROR: ..." on stderr.
function Exit-BosunError([string]$message) {
  Write-BosunJson ('{"error":' + (ConvertTo-BosunJsonString $message) + '}')
  [Console]::Error.WriteLine('ERROR: ' + $message)
  exit 1
}

# The last-resort catch of every script: one {"error":"..."} line on stdout carrying the innermost message, never a
# PowerShell wrapper such as "Exception calling ..." and never a stack trace. An exception with no message reports its
# type instead of an empty string.
function Exit-BosunFailure($errorRecord) {
  $ex = Get-BosunInnerError $errorRecord
  $message = $ex.Message
  if ([string]::IsNullOrWhiteSpace($message)) { $message = $ex.GetType().Name }
  Exit-BosunError $message
}

# One UTF-8 line (without a BOM) on a stream script's $out, flushed at once.
function Write-BosunStreamLine($stream, [string]$line) {
  $bytes = [Text.Encoding]::UTF8.GetBytes($line + [char]10)
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
}

# A failed stream script: one {"error":"..."} line on $out. A download calls this before the body started; an upload
# has already started the body, so it writes the same line through Write-BosunStreamLine itself.
function Write-BosunStreamError($stream, [string]$message) {
  Write-BosunStreamLine $stream ('{"error":' + (ConvertTo-BosunJsonString $message) + '}')
}

# The exception a .NET call raised, without PowerShell's MethodInvocationException wrapper: its type decides whether a
# refused folder is "permission denied", and its message is what the person sees.
function Get-BosunInnerError($errorRecord) {
  $ex = $errorRecord.Exception
  while ($null -ne $ex.InnerException -and $null -ne $ex.GetType().Namespace -and $ex.GetType().Namespace -eq 'System.Management.Automation') {
    $ex = $ex.InnerException
  }
  return $ex
}

function Write-BosunStep([string]$message) {
  [Console]::Error.WriteLine('[step] ' + $message)
}

# ---- byte budget -----------------------------------------------------------------------------------------------

# The stdout cap core passes in BOSUN_MAX_OUTPUT_BYTES, less a margin so the closing JSON is never clipped. Scripts
# called directly fall back to the same 256 KiB default the POSIX helpers use.
function Get-BosunOutputBudget {
  $b = $env:BOSUN_MAX_OUTPUT_BYTES
  if ([string]::IsNullOrEmpty($b) -or ($b -notmatch '^[0-9]+$')) { $b = [int64]262144 } else { $b = [int64]$b }
  $b = $b - 4096
  if ($b -lt 4096) { $b = 4096 }
  return $b
}

# ---- paths -----------------------------------------------------------------------------------------------------

# The path without the \\?\ prefix, for comparisons and for APIs that reject the prefix (DriveInfo).
function Remove-BosunLongPrefix([string]$p) {
  if ($p.StartsWith('\\?\UNC\')) { return '\\' + $p.Substring(8) }
  if ($p.StartsWith('\\?\')) { return $p.Substring(4) }
  return $p
}

# The path in the form the .NET file APIs need to pass 260 characters: \\?\C:\... or \\?\UNC\server\share\...
# A shorter path keeps its plain form, so the ordinary API path stays the one a test on another host can exercise.
function Get-BosunLongPath([string]$p) {
  if ($p.StartsWith('\\?\')) { return $p }
  if ($p.Length -lt 200) { return $p }
  if ($p.StartsWith('\\')) { return '\\?\UNC\' + $p.Substring(2) }
  return '\\?\' + $p
}

# A canonical absolute path with backslashes: C:\x, C:/x and \\?\C:\x all become C:\x. It rejects device paths, a
# drive-relative path, an alternate data stream and a component that ends with a dot or a space. It never touches the
# filesystem, so ".." is collapsed lexically and a link is not resolved here.
function ConvertTo-BosunNormalPath([string]$raw) {
  if ([string]::IsNullOrEmpty($raw)) { throw 'a path is required' }
  $p = $raw.Replace('/', '\')
  if ($p.StartsWith('\\.\')) { throw 'device paths are not supported' }
  if ($p.StartsWith('\\?\UNC\')) { $p = '\\' + $p.Substring(8) }
  elseif ($p.StartsWith('\\?\')) { $p = $p.Substring(4) }
  if ($p.StartsWith('\\.\')) { throw 'device paths are not supported' }
  if ($p.Length -eq 0) { throw 'a path is required' }
  if ($p.Length -ge 2 -and $p[1] -eq ':') {
    if ($p.Length -eq 2) { $p = $p + '\' }
    if ($p[2] -ne '\') { throw 'the path must be absolute' }
    if ($p.IndexOf(':', 2) -ge 0) { throw 'an alternate data stream is not supported' }
  } elseif ($p.StartsWith('\\')) {
    if ($p.IndexOf(':') -ge 0) { throw 'an alternate data stream is not supported' }
    $share = $p.Substring(2).Split('\')
    if ($share.Length -lt 2 -or $share[0] -eq '' -or $share[1] -eq '') { throw 'the path must name a share' }
  } else {
    throw 'the path must be absolute'
  }
  $full = [IO.Path]::GetFullPath($p)
  $root = [IO.Path]::GetPathRoot($full)
  $rest = $full.Substring($root.Length)
  if ($rest.Length -gt 0) {
    foreach ($part in $rest.Split('\')) {
      if ($part.Length -eq 0) { continue }
      if ($part.EndsWith('.') -or $part.EndsWith(' ')) { throw 'a name may not end with a dot or a space' }
    }
  }
  if ($full.Length -gt 3 -and $full.EndsWith('\')) { $full = $full.TrimEnd('\') }
  return $full
}

# GetFinalPathNameByHandleW resolves every reparse point in the path and returns the real case. Opening the file
# needs no read access, only the attribute check, and FILE_FLAG_BACKUP_SEMANTICS lets a directory be opened too.
if (-not ('BosunWin32Path' -as [type])) {
  try {
  Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class BosunWin32Path {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sa, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint length, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern bool MoveFileExW(string from, string to, uint flags);
  // Rename over an existing file atomically (MOVEFILE_REPLACE_EXISTING): the fallback when File.Replace cannot do it.
  public static void MoveReplace(string from, string to) {
    if (!MoveFileExW(from, to, 1 | 8)) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
  }
  public static string FinalPath(string path) {
    SafeFileHandle h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (h.IsInvalid) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
    using (h) {
      StringBuilder sb = new StringBuilder(1024);
      uint n = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
      if (n == 0) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
      if (n >= sb.Capacity) {
        sb = new StringBuilder((int)n + 2);
        n = GetFinalPathNameByHandleW(h, sb, (uint)sb.Capacity, 0);
        if (n == 0) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
      }
      return sb.ToString();
    }
  }
  // One JSON string literal. A lone surrogate cannot be encoded, so it becomes "?".
  public static void AppendJsonString(StringBuilder sb, string s) {
    sb.Append('"');
    for (int i = 0; i < s.Length; i++) {
      char c = s[i];
      switch (c) {
        case '"': sb.Append("\\\""); break;
        case '\\': sb.Append("\\\\"); break;
        case '\b': sb.Append("\\b"); break;
        case '\t': sb.Append("\\t"); break;
        case '\n': sb.Append("\\n"); break;
        case '\f': sb.Append("\\f"); break;
        case '\r': sb.Append("\\r"); break;
        default:
          if (c < ' ' || c == '\u007f') { sb.Append("\\u").Append(((int)c).ToString("x4")); }
          else if (char.IsHighSurrogate(c)) {
            if (i + 1 < s.Length && char.IsLowSurrogate(s[i + 1])) { sb.Append(c).Append(s[i + 1]); i++; }
            else { sb.Append('?'); }
          }
          else if (char.IsLowSurrogate(c)) { sb.Append('?'); }
          else { sb.Append(c); }
          break;
      }
    }
    sb.Append('"');
  }
}
'@
  } catch { }
}

# The physical path: every junction and symbolic link in it resolved, the real case, no \\?\ prefix. A missing path
# says "does not exist" and a refused one "permission denied", like the POSIX scripts.
function Resolve-BosunFinalPath([string]$path) {
  if (-not ('BosunWin32Path' -as [type])) { throw 'this host cannot resolve paths' }
  $long = Get-BosunLongPath $path
  try {
    $final = [BosunWin32Path]::FinalPath($long)
  } catch {
    $ex = Get-BosunInnerError $_
    if ($ex -is [System.ComponentModel.Win32Exception]) {
      $code = $ex.NativeErrorCode
      if ($code -eq 2 -or $code -eq 3) { throw ($path + ' does not exist') }
      if ($code -eq 5) { throw 'permission denied' }
      throw ($path + ' cannot be resolved: ' + $ex.Message)
    }
    throw ($path + ' cannot be resolved: ' + $ex.Message)
  }
  $final = Remove-BosunLongPrefix $final
  if ($final.Length -gt 3 -and $final.EndsWith('\')) { $final = $final.TrimEnd('\') }
  return $final
}

# The allowed folder from the action's parameter. The unchanged POSIX default "/" means the drive root (C:\): a
# widget made before Windows support keeps working, and every path in it is still checked against the jail.
function Get-BosunJailPath {
  $jail = Get-BosunParam 'jail' 'C:\'
  if ([string]::IsNullOrEmpty($jail)) { $jail = 'C:\' }
  if ($jail -eq '/') { $jail = 'C:\' }
  try { $normal = ConvertTo-BosunNormalPath $jail }
  catch { throw 'the allowed folder must be an absolute path' }
  try { $real = Resolve-BosunFinalPath $normal }
  catch {
    $m = $_.Exception.Message
    if ($m -match 'does not exist') { throw 'the allowed folder does not exist' }
    throw $m
  }
  $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $real)
  if (-not $di.Exists) { throw 'the allowed folder is not a folder' }
  return $real
}

# Ordinal, case-insensitive, with a separator boundary: C:\Users is inside C:\ but C:\Users2 is not.
function Test-BosunInJail([string]$path, [string]$jail) {
  $a = $jail.TrimEnd('\')
  if ($a.Length -eq 0) { $a = '\' }
  $p = $path.TrimEnd('\')
  if ($p.Length -eq 0) { $p = '\' }
  if ([string]::Equals($p, $a, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  if ($a -eq '\') { return $p.StartsWith('\', [StringComparison]::OrdinalIgnoreCase) }
  return $p.StartsWith($a + '\', [StringComparison]::OrdinalIgnoreCase)
}

# A Windows device name is reserved as a final component, with or without an extension. Read-only scripts never create
# an item, so they call this only through the guard a later write phase needs.
function Test-BosunReservedName([string]$name) {
  if ([string]::IsNullOrEmpty($name)) { return $false }
  $base = $name
  $dot = $base.IndexOf('.')
  if ($dot -ge 0) { $base = $base.Substring(0, $dot) }
  $base = $base.TrimEnd(' ', '.')
  $upper = $base.ToUpperInvariant()
  foreach ($n in @('CON', 'PRN', 'AUX', 'NUL', 'CLOCK$', 'CONIN$', 'CONOUT$')) { if ($upper -eq $n) { return $true } }
  if ($upper -match '^(COM[1-9]|LPT[1-9])$') { return $true }
  return $false
}

function Get-BosunParentPath([string]$path) {
  $p = $path.TrimEnd('\')
  if ($p.Length -eq 2 -and $p[1] -eq ':') { return $p + '\' }
  if ($p -match '^\\\\[^\\]+\\[^\\]+$') { return $p }
  $i = $p.LastIndexOf('\')
  if ($i -lt 0) { return $p }
  if ($i -eq 2 -and $p.Length -ge 2 -and $p[1] -eq ':') { return $p.Substring(0, 3) }
  if ($i -eq 1) { return $p }
  return $p.Substring(0, $i)
}

function Join-BosunPath([string]$parent, [string]$name) {
  if ($parent.EndsWith('\')) { return $parent + $name }
  return $parent + '\' + $name
}

# The last part of a path, for a sidebar label: C:\ -> "C:", C:\Users\me -> "me".
function Get-BosunLeafName([string]$path) {
  $p = $path.TrimEnd('\')
  if ($p.Length -eq 2 -and $p[1] -eq ':') { return $p }
  $i = $p.LastIndexOf('\')
  if ($i -lt 0) { return $p }
  return $p.Substring($i + 1)
}

# A volume label and its space, for a listing and for the sidebar. A path that has no drive of its own (a folder on a
# network share, a host without the volume ready) keeps the empty defaults instead of failing.
function Get-BosunVolumeInfo([string]$path) {
  $info = @{ label = ''; drive = 'unknown'; free = [int64]0; total = [int64]0 }
  $root = $null
  try { $root = [IO.Path]::GetPathRoot($path) } catch { return $info }
  if ([string]::IsNullOrEmpty($root)) { return $info }
  try {
    $d = New-Object -TypeName System.IO.DriveInfo -ArgumentList $root
    $info.drive = Get-BosunDriveTypeName $d.DriveType
    if ($d.IsReady) {
      try { $info.label = [string]$d.VolumeLabel } catch { }
      try {
        $info.free = [int64]$d.AvailableFreeSpace
        $info.total = [int64]$d.TotalSize
      } catch { }
    }
  } catch { }
  return $info
}

# ---- links -----------------------------------------------------------------------------------------------------

# What a reparse point is and where it goes. A link is shown as kind "link"; its target is followed only when it
# resolves inside the jail. Sets: kind (symlink|junction|mount|reparse), target, outside, broken.
function Get-BosunLinkInfo([string]$full, [string]$jail) {
  $raw = $null
  $linkType = ''
  try {
    $item = Get-Item -LiteralPath $full -Force -ErrorAction Stop
    $linkType = [string]$item.LinkType
    if ($null -ne $item.Target) {
      if ($item.Target -is [array]) {
        if ($item.Target.Count -gt 0) { $raw = [string]$item.Target[0] }
      } else { $raw = [string]$item.Target }
    }
  } catch { }
  $info = @{ kind = 'reparse'; target = ''; outside = $false; broken = $false }
  if ($linkType -eq 'SymbolicLink') { $info.kind = 'symlink' }
  elseif ($linkType -eq 'Junction') { $info.kind = 'junction' }
  if ($null -eq $raw -or $raw.Length -eq 0) { return $info }
  $target = $raw
  if (-not ($target -match '^[A-Za-z]:[\\/]') -and -not $target.StartsWith('\\') -and -not $target.StartsWith('/') -and -not $target.StartsWith('\')) {
    try { $target = [IO.Path]::GetFullPath((Join-Path (Get-BosunParentPath $full) $target)) } catch { }
  }
  $normal = $null
  try { $normal = ConvertTo-BosunNormalPath $target } catch { $normal = $target }
  if ($info.kind -eq 'junction' -and $normal -match '^[A-Za-z]:\\?$') { $info.kind = 'mount' }
  $resolved = $null
  try { $resolved = Resolve-BosunFinalPath $normal }
  catch { if ($_.Exception.Message -match 'does not exist') { $info.broken = $true } }
  if ($null -ne $resolved) {
    $info.target = $resolved
    $info.outside = -not (Test-BosunInJail $resolved $jail)
  } else {
    $info.target = $normal
    $info.outside = -not (Test-BosunInJail $normal $jail)
  }
  return $info
}

# Resolve a path a script must read through, following a link only when its target is inside the jail. The error says
# which of the two refusals applies, and whether a link was followed at all.
function Resolve-BosunReadPath([string]$raw, [string]$jail) {
  $normal = ConvertTo-BosunNormalPath $raw
  try { $real = Resolve-BosunFinalPath $normal }
  catch {
    if ($_.Exception.Message -match 'does not exist') {
      $info = Get-BosunLinkInfo $normal $jail
      if ($info.broken) { throw 'link is broken' }
    }
    throw
  }
  if (Test-BosunInJail $real $jail) { return $real }
  if (-not [string]::Equals($normal, $real, [StringComparison]::OrdinalIgnoreCase)) { throw 'link target is outside the allowed folder' }
  throw ($raw + ' is outside the allowed folder')
}

# ---- writing ----------------------------------------------------------------------------------------------------

# A name a new item may have. A device name (CON, NUL, COM1 ...) is reserved with or without an extension, and a
# trailing dot or space, a path separator, an alternate-data-stream colon or any of < > : " / \ | ? * is refused.
function Test-BosunValidName([string]$name) {
  if ([string]::IsNullOrEmpty($name)) { return $false }
  if ($name -eq '.' -or $name -eq '..') { return $false }
  if ($name.Length -gt 255) { return $false }
  foreach ($c in $name.ToCharArray()) {
    $code = [int]$c
    if ($code -lt 32) { return $false }
    if ($code -eq 92 -or $code -eq 47 -or $code -eq 58 -or $code -eq 42 -or $code -eq 63 -or $code -eq 34 -or $code -eq 60 -or $code -eq 62 -or $code -eq 124) { return $false }
  }
  if ($name.EndsWith('.') -or $name.EndsWith(' ')) { return $false }
  if (Test-BosunReservedName $name) { return $false }
  return $true
}

# True for a reparse point (a junction or symbolic link). GetFileAttributes reports the link itself, never its target,
# so a broken link still answers true.
function Test-BosunLink([string]$path) {
  try { $a = [IO.File]::GetAttributes((Get-BosunLongPath $path)) } catch { return $false }
  return (($a -band [IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Test-BosunIsDir([string]$path) {
  try { $a = [IO.File]::GetAttributes((Get-BosunLongPath $path)) } catch { return $false }
  return (($a -band [IO.FileAttributes]::Directory) -ne 0)
}

function Test-BosunExists([string]$path) {
  try { [void][IO.File]::GetAttributes((Get-BosunLongPath $path)); return $true } catch { return $false }
}

function Test-BosunReadOnly([string]$path) {
  try { $a = [IO.File]::GetAttributes((Get-BosunLongPath $path)) } catch { return $false }
  return (($a -band [IO.FileAttributes]::ReadOnly) -ne 0)
}

function Clear-BosunReadOnly([string]$path) {
  try {
    $long = Get-BosunLongPath $path
    $a = [IO.File]::GetAttributes($long)
    if (($a -band [IO.FileAttributes]::ReadOnly) -ne 0) {
      [IO.File]::SetAttributes($long, [IO.FileAttributes]([int]$a -band (-bnot [int][IO.FileAttributes]::ReadOnly)))
    }
  } catch { }
}

# Copy the Hidden and System attributes of the file being replaced onto its replacement, so a replace keeps them.
function Copy-BosunShellAttributes([string]$from, [string]$to) {
  try {
    $a = [IO.File]::GetAttributes((Get-BosunLongPath $from))
    $keep = [int]($a -band ([IO.FileAttributes]::Hidden -bor [IO.FileAttributes]::System))
    if ($keep -ne 0) {
      $b = [IO.File]::GetAttributes((Get-BosunLongPath $to))
      [IO.File]::SetAttributes((Get-BosunLongPath $to), [IO.FileAttributes]([int]$b -bor $keep))
    }
  } catch { }
}

# The Win32 error behind a .NET call, as a message a person can act on. A sharing or lock violation is "in use"; a
# long path is named as such; nothing here ever returns a raw PowerShell wrapper.
function Get-BosunWriteError($ex) {
  if ($ex -is [System.UnauthorizedAccessException] -or $ex -is [System.Security.SecurityException]) { return 'permission denied' }
  if ($ex -is [System.IO.PathTooLongException]) { return 'the path is too long for this host' }
  if ($ex -is [System.IO.DirectoryNotFoundException]) { return 'the parent folder does not exist' }
  if ($ex -is [System.IO.FileNotFoundException]) { return 'the item does not exist' }
  if ($ex -is [System.IO.IOException]) {
    $code = $ex.HResult -band 0xFFFF
    if ($code -eq 32 -or $code -eq 33) { return 'file is in use by another process' }
    if ($code -eq 145) { return 'the folder is not empty' }
  }
  return $ex.Message
}

# True when a move failed because the two paths are on different volumes (ERROR_NOT_SAME_DEVICE).
function Test-BosunCrossDevice($ex) {
  return ($ex -is [System.IO.IOException]) -and (($ex.HResult -band 0xFFFF) -eq 17)
}

# The parent of a path a write may target: it must exist and resolve inside the jail. The final component is kept as
# written, so a link there is never followed; a name that cannot exist on Windows is refused before anything runs.
function Get-BosunParentInside([string]$raw, [string]$jail) {
  $normal = ConvertTo-BosunNormalPath $raw
  $parent = Get-BosunParentPath $normal
  $name = Get-BosunLeafName $normal
  if (-not (Test-BosunValidName $name)) { throw 'invalid name' }
  $realParent = Resolve-BosunFinalPath $parent
  if (-not (Test-BosunInJail $realParent $jail)) { throw ($raw + ' is outside the allowed folder') }
  return (Join-BosunPath $realParent $name)
}

# The path of a file a write creates or replaces. A link as the final component is refused: writing through it would
# change the file it points at, which is not what the person selected.
function Resolve-BosunWritePath([string]$raw, [string]$jail) {
  $path = Get-BosunParentInside $raw $jail
  if (Test-BosunLink $path) { throw 'refusing to write through a link' }
  if (Test-BosunIsDir $path) { throw 'not a file' }
  return $path
}

# An existing item, kept as selected: a link is an item in its own right here (delete, rename, copy, move).
function Resolve-BosunItemPath([string]$raw, [string]$jail) {
  $normal = ConvertTo-BosunNormalPath $raw
  if ([string]::Equals($normal.TrimEnd('\'), $jail.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { return $jail }
  $path = Get-BosunParentInside $raw $jail
  if (-not (Test-BosunExists $path)) { throw ($raw + ' does not exist') }
  return $path
}

# A destination whose name may not exist yet. An existing link is allowed here: a replace removes the link itself.
function Resolve-BosunDestPath([string]$raw, [string]$jail) {
  return (Get-BosunParentInside $raw $jail)
}

# A folder a script works in. A link is followed (the target must stay inside the jail) and must be a real folder.
function Resolve-BosunFolderPath([string]$raw, [string]$jail) {
  $real = Resolve-BosunReadPath $raw $jail
  if (-not (Test-BosunIsDir $real)) { throw 'the destination is not a folder' }
  return $real
}

# A volume mount point is a junction to a drive root or to a volume GUID path. Both are refused by the guards.
function Test-BosunMountPoint([string]$path) {
  if (-not (Test-BosunLink $path)) { return $false }
  $info = Get-BosunLinkInfo $path 'C:\'
  if ($info.kind -eq 'mount') { return $true }
  if ($info.target.StartsWith('\\?\Volume{')) { return $true }
  return $false
}

# The roots a destructive operation never changes: the drive roots, the account's profile, the system folders.
function Get-BosunGuardRoots {
  $list = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrEmpty($env:SystemDrive)) { [void]$list.Add($env:SystemDrive + '\') }
  foreach ($v in @($env:SystemRoot, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, $env:USERPROFILE)) {
    if (-not [string]::IsNullOrEmpty($v)) { [void]$list.Add($v) }
  }
  return $list
}

# Refuse a destructive operation on a drive root, the jail root, an ancestor of the jail, the account's profile, the
# Windows/Program Files/ProgramData roots or a volume mount point.
function Refuse-BosunDestructive([string]$path, [string]$jail) {
  $p = $path.TrimEnd('\')
  if ($p.Length -eq 0) { throw 'refusing to change the root folder' }
  if ($p.Length -eq 2 -and $p[1] -eq ':') { throw 'refusing to change a drive root' }
  if ([string]::Equals($p, $jail.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'refusing to change the allowed folder itself' }
  if (Test-BosunInJail $jail $p) { throw 'refusing to change an ancestor of the allowed folder' }
  foreach ($g in (Get-BosunGuardRoots)) {
    $n = $null
    try { $n = ConvertTo-BosunNormalPath $g } catch { continue }
    if ([string]::Equals($p, $n.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { throw ('refusing to change ' + $n) }
  }
  if ((Test-BosunIsDir $path) -and (Test-BosunMountPoint $path)) { throw 'refusing to change a volume mount point' }
}

# One free temporary name in a folder: .bosun-<kind>.<6 random>. It is only a name; New-BosunTempFile creates the file.
function New-BosunTempName([string]$folder, [string]$kind) {
  $alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
  $bytes = New-Object byte[] 6
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  $sb = New-Object System.Text.StringBuilder
  foreach ($b in $bytes) { [void]$sb.Append($alphabet[([int]$b % 36)]) }
  return (Join-BosunPath $folder ('.bosun-' + $kind + '.' + $sb.ToString()))
}

# Create a new temporary file in the folder with CreateNew and FileShare.None, so two jobs can never share one name.
function New-BosunTempFile([string]$folder, [string]$kind) {
  $i = 0
  while ($i -lt 50) {
    $path = New-BosunTempName $folder $kind
    try {
      $fs = [IO.File]::Open((Get-BosunLongPath $path), [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
      $fs.Dispose()
      return $path
    } catch {
      $ex = Get-BosunInnerError $_
      if ($ex -is [System.IO.IOException]) { $i++; continue }
      throw ('cannot write in that folder: ' + (Get-BosunWriteError $ex))
    }
  }
  throw 'cannot write in that folder'
}

# Create a new temporary directory in the folder with a random name, so an archive is built in a folder of its own
# instead of a file another job can replace.
function New-BosunTempDir([string]$folder, [string]$kind) {
  $i = 0
  while ($i -lt 50) {
    $path = New-BosunTempName $folder $kind
    if (Test-BosunExists $path) { $i++; continue }
    try {
      [void][IO.Directory]::CreateDirectory((Get-BosunLongPath $path))
      return $path
    } catch {
      $ex = Get-BosunInnerError $_
      if ($ex -is [System.IO.IOException]) { $i++; continue }
      throw ('cannot write in that folder: ' + (Get-BosunWriteError $ex))
    }
  }
  throw 'cannot write in that folder'
}

# Remove a temporary file a killed job left behind. A name that carries a job id goes as soon as that job's pid file is
# missing or its process is gone; any other .bosun-* temp is removed after a day. A cancel can SIGKILL the script before
# its own cleanup runs, so the next listing, write or upload in the folder reaps it.
function Remove-BosunStaleTemps([string]$folder, [string]$kind) {
  $di = $null
  try { $di = New-Object System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $folder) } catch { return }
  $pattern = '.bosun-*'
  if (-not [string]::IsNullOrEmpty($kind)) { $pattern = '.bosun-' + $kind + '.*' }
  $items = New-Object System.Collections.Generic.List[object]
  try { foreach ($f in $di.GetFiles($pattern)) { [void]$items.Add($f) } } catch { }
  try { foreach ($d in $di.GetDirectories($pattern)) { [void]$items.Add($d) } } catch { }
  $limit = [DateTime]::UtcNow.AddDays(-1)
  foreach ($f in $items) {
    try {
      if (($f.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { continue }
      if (($f.Attributes -band [IO.FileAttributes]::Directory) -ne 0 -and $f.Name -notmatch '^\.bosun-(?:extract|archive|stream)(?:\.[A-Za-z0-9-]{8,64})?\.[a-z0-9]{6}$') { continue }
      $dead = $false
      $m = [regex]::Match($f.Name, '^\.bosun-[a-z]+\.([A-Za-z0-9-]{8,64})\.[a-z0-9]{6}$')
      if ($m.Success) {
        $pidFile = Join-Path $env:TEMP ('bosun-job-' + $m.Groups[1].Value + '.pid')
        if (-not (Test-Path -LiteralPath $pidFile)) { $dead = $true }
        else {
          try {
            $pid = [int](Get-Content -LiteralPath $pidFile -ErrorAction Stop)
            if ($pid -le 0) { $dead = $true }
            else { try { [void][System.Diagnostics.Process]::GetProcessById($pid); $dead = $false } catch { $dead = $true } }
          } catch { $dead = $true }
        }
      }
      if ($dead -or $f.LastWriteTimeUtc -lt $limit) {
        if (($f.Attributes -band [IO.FileAttributes]::Directory) -ne 0) { Remove-BosunItem $f.FullName -Recursive -ForceReadOnly }
        else { [IO.File]::Delete($f.FullName) }
      }
    } catch { }
  }
}

# A free name in a folder for the "keep both" conflict choice: "name (1).ext".
function Get-BosunUniqueName([string]$folder, [string]$name) {
  $base = $name
  $ext = ''
  $dot = $name.LastIndexOf('.')
  if ($dot -gt 0) { $base = $name.Substring(0, $dot); $ext = $name.Substring($dot) }
  $i = 1
  while ($i -le 999) {
    $candidate = $base + ' (' + [string]$i + ')' + $ext
    if (-not (Test-BosunExists (Join-BosunPath $folder $candidate))) { return $candidate }
    $i++
  }
  throw 'cannot choose a free name'
}

# The source paths of a copy, move or delete: one `path` (which may itself hold a newline) or the newline-separated
# `paths` list, exactly like the POSIX scripts' single_source_path.
function Get-BosunSourcePaths([string]$single, [string]$many) {
  $out = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrEmpty($single) -and ([string]::IsNullOrEmpty($many) -or $single -eq $many)) {
    [void]$out.Add($single)
    return $out
  }
  foreach ($line in [regex]::Split($many, '\r?\n')) {
    if ($line.Length -eq 0) { continue }
    [void]$out.Add($line)
  }
  return $out
}

function Get-BosunSha256([string]$path) {
  $stream = $null
  try { $stream = [IO.File]::Open((Get-BosunLongPath $path), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite) }
  catch { throw 'cannot hash the file' }
  try {
    $hasher = [Security.Cryptography.SHA256]::Create()
    try { $digest = $hasher.ComputeHash($stream) } finally { $hasher.Dispose() }
    return [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
  }
}

# The SHA-256 of one regular file, streamed through a 1 MB buffer so a large file is never loaded into memory.
# FileShare.Read lets another reader in but refuses a file a process holds open for writing, so a lock is reported as
# "file is in use by another process" instead of a raw IOException. Used by hash.ps1 and delete_verified.ps1.
function Get-BosunFileSha256([string]$path) {
  $stream = $null
  try {
    $stream = [IO.File]::Open((Get-BosunLongPath $path), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  } catch {
    $ex = Get-BosunInnerError $_
    if ($ex -is [System.IO.IOException] -or $ex -is [System.UnauthorizedAccessException] -or $ex -is [System.Security.SecurityException]) {
      throw ('cannot hash the file: ' + (Get-BosunWriteError $ex))
    }
    throw 'cannot hash the file'
  }
  try {
    $hasher = [Security.Cryptography.SHA256]::Create()
    try {
      $buffer = New-Object byte[] 1048576
      while ($true) {
        $n = $stream.Read($buffer, 0, $buffer.Length)
        if ($n -le 0) { break }
        [void]$hasher.TransformBlock($buffer, 0, $n, $null, 0)
      }
      [void]$hasher.TransformFinalBlock((New-Object byte[] 0), 0, 0)
      $digest = $hasher.Hash
    } finally {
      $hasher.Dispose()
    }
    return [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
  } finally {
    $stream.Dispose()
  }
}

# The text encoding a file already uses, from its byte-order mark; a file with no mark is read as UTF-8.
function Get-BosunFileEncoding([string]$path) {
  $buf = New-Object byte[] 3
  $n = 0
  $stream = $null
  try { $stream = [IO.File]::Open((Get-BosunLongPath $path), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite) }
  catch { return 'utf8' }
  try { $n = $stream.Read($buf, 0, 3) } finally { $stream.Dispose() }
  if ($n -ge 3 -and $buf[0] -eq 0xEF -and $buf[1] -eq 0xBB -and $buf[2] -eq 0xBF) { return 'utf8-bom' }
  if ($n -ge 2 -and $buf[0] -eq 0xFF -and $buf[1] -eq 0xFE) { return 'utf16le' }
  if ($n -ge 2 -and $buf[0] -eq 0xFE -and $buf[1] -eq 0xFF) { return 'utf16be' }
  return 'utf8'
}

# The bytes to write for one encoding. Only utf8-bom and the two UTF-16 encodings carry a byte-order mark.
function Get-BosunEncodedBytes([string]$text, [string]$encoding) {
  if ($encoding -eq 'utf8-bom') { $enc = New-Object System.Text.UTF8Encoding -ArgumentList @($true) }
  elseif ($encoding -eq 'utf16le') { $enc = [Text.Encoding]::Unicode }
  elseif ($encoding -eq 'utf16be') { $enc = [Text.Encoding]::BigEndianUnicode }
  else { $enc = New-Object System.Text.UTF8Encoding -ArgumentList @($false) }
  $body = $enc.GetBytes($text)
  $pre = $enc.GetPreamble()
  if ($null -eq $pre -or $pre.Length -eq 0) { return $body }
  $out = New-Object byte[] ($pre.Length + $body.Length)
  [Array]::Copy($pre, 0, $out, 0, $pre.Length)
  [Array]::Copy($body, 0, $out, $pre.Length, $body.Length)
  return $out
}

# Rewrite every line ending as asked. "keep" writes exactly what was sent, byte for byte.
function ConvertTo-BosunNewlines([string]$text, [string]$style) {
  if ($style -eq 'crlf') { return [regex]::Replace($text, '\r\n|\r|\n', ([string][char]13 + [string][char]10)) }
  if ($style -eq 'lf') { return [regex]::Replace($text, '\r\n|\r|\n', [string][char]10) }
  return $text
}

# Promote a finished temporary file over its target: Replace when the target exists (so a failure never leaves a
# half-written target and the target's ACLs survive), Move for a new file. File.Move(src, dst, overwrite) is .NET
# Core only, so it is never used; when Replace cannot do it (FAT32, another volume) MoveFileEx with
# MOVEFILE_REPLACE_EXISTING still renames in one step, and only a host without that deletes and moves.
function Move-BosunTempIntoPlace([string]$tmp, [string]$target, [switch]$ForceReadOnly) {
  $longTmp = Get-BosunLongPath $tmp
  $longTarget = Get-BosunLongPath $target
  if (Test-BosunExists $target) {
    if (Test-BosunLink $target) { throw 'refusing to write through a link' }
    if (Test-BosunReadOnly $target) {
      if (-not $ForceReadOnly) { throw ('"' + (Get-BosunLeafName $target) + '" is read-only; choose force_readonly to replace it') }
      Clear-BosunReadOnly $target
    }
    Copy-BosunShellAttributes $target $tmp
    # The backup argument must be a real null: PowerShell binds $null to an empty string, which Replace rejects.
    try {
      [IO.File]::Replace($longTmp, $longTarget, [NullString]::Value)
      return
    } catch {
      $ex = Get-BosunInnerError $_
      $code = 0
      if ($ex -is [System.IO.IOException]) { $code = $ex.HResult -band 0xFFFF }
      if ($code -eq 32 -or $code -eq 33) { throw 'file is in use by another process' }
      if ($ex -is [System.UnauthorizedAccessException]) { throw 'permission denied' }
      if ($ex -is [System.IO.PathTooLongException]) { throw 'the path is too long for this host' }
    }
    # Replace refuses a pair on another volume or an unusual filesystem; MoveFileEx still replaces atomically.
    if ('BosunWin32Path' -as [type]) {
      try { [BosunWin32Path]::MoveReplace($longTmp, $longTarget); return }
      catch {
        $ex = Get-BosunInnerError $_
        if ($ex -is [System.ComponentModel.Win32Exception]) {
          $code = $ex.NativeErrorCode
          if ($code -eq 32 -or $code -eq 33) { throw 'file is in use by another process' }
          if ($code -eq 5) { throw 'permission denied' }
          if ($code -eq 206) { throw 'the path is too long for this host' }
        }
        throw (Get-BosunWriteError $ex)
      }
    }
    try {
      [IO.File]::Delete($longTarget)
      [IO.File]::Move($longTmp, $longTarget)
    } catch {
      throw (Get-BosunWriteError (Get-BosunInnerError $_))
    }
    return
  }
  try { [IO.File]::Move($longTmp, $longTarget) }
  catch { throw (Get-BosunWriteError (Get-BosunInnerError $_)) }
}

# Move one item within a volume. The inner exception is rethrown, so the caller can tell a cross-volume move
# (ERROR_NOT_SAME_DEVICE) from a failure and map its own wording.
function Move-BosunPath([string]$from, [string]$to) {
  if (Test-BosunIsDir $from) { [IO.Directory]::Move((Get-BosunLongPath $from), (Get-BosunLongPath $to)) }
  else { [IO.File]::Move((Get-BosunLongPath $from), (Get-BosunLongPath $to)) }
}

# Copy one file through a temporary file in the destination folder, so a failed copy never leaves a half-written file.
# LastWriteTime and the Hidden/System attributes are preserved.
function Copy-BosunFileTo([string]$from, [string]$to, [switch]$ForceReadOnly) {
  $tmp = New-BosunTempFile (Get-BosunParentPath $to) 'copy'
  try {
    $source = [IO.File]::Open((Get-BosunLongPath $from), [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
      $dest = [IO.File]::Open((Get-BosunLongPath $tmp), [IO.FileMode]::Create, [IO.FileAccess]::Write, [IO.FileShare]::None)
      try {
        $buffer = New-Object byte[] 1048576
        while ($true) {
          $n = $source.Read($buffer, 0, $buffer.Length)
          if ($n -le 0) { break }
          $dest.Write($buffer, 0, $n)
        }
      } finally { $dest.Dispose() }
    } finally { $source.Dispose() }
    try {
      [IO.File]::SetLastWriteTimeUtc((Get-BosunLongPath $tmp), [IO.File]::GetLastWriteTimeUtc((Get-BosunLongPath $from)))
    } catch { }
    Copy-BosunShellAttributes $from $tmp
    Move-BosunTempIntoPlace $tmp $to -ForceReadOnly:$ForceReadOnly
  } catch {
    try { [IO.File]::Delete((Get-BosunLongPath $tmp)) } catch { }
    throw
  }
}

# Copy a folder tree. A link inside it is never followed and never copied: it is reported as skipped and the walk
# continues. One file that cannot be copied is recorded and does not stop the rest of the tree. Returns the number of
# failures; every copied path is added to $Touched.
function Copy-BosunTree {
  param([string]$Source, [string]$Destination, $Skipped, $Touched, $Results, [switch]$ForceReadOnly)
  $failures = 0
  $stack = New-Object System.Collections.Stack
  $stack.Push(@($Source, $Destination))
  while ($stack.Count -gt 0) {
    $frame = $stack.Pop()
    $from = [string]$frame[0]
    $to = [string]$frame[1]
    try {
      [void][IO.Directory]::CreateDirectory((Get-BosunLongPath $to))
      [void]$Touched.Add($to)
    } catch {
      $failures++
      [void]$Results.Add([ordered]@{ path = $to; ok = $false; error = (Get-BosunWriteError (Get-BosunInnerError $_)) })
      continue
    }
    $entries = $null
    try {
      $di = New-Object System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $from)
      $entries = @($di.EnumerateFileSystemInfos())
    } catch {
      $failures++
      [void]$Results.Add([ordered]@{ path = $from; ok = $false; error = (Get-BosunWriteError (Get-BosunInnerError $_)) })
      continue
    }
    foreach ($e in $entries) {
      $childFrom = Join-BosunPath $from $e.Name
      $childTo = Join-BosunPath $to $e.Name
      if (($e.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        [void]$Skipped.Add([ordered]@{ path = $childFrom; reason = 'link (not copied)' })
        continue
      }
      if (($e.Attributes -band [IO.FileAttributes]::Directory) -ne 0) {
        $stack.Push(@($childFrom, $childTo))
        continue
      }
      try {
        Copy-BosunFileTo $childFrom $childTo -ForceReadOnly:$ForceReadOnly
        [void]$Touched.Add($childTo)
      } catch {
        $failures++
        [void]$Results.Add([ordered]@{ path = $childFrom; ok = $false; error = (Get-BosunWriteError (Get-BosunInnerError $_)) })
      }
    }
  }
  return $failures
}

# Delete one item. A link is removed as a link (Directory.Delete on a directory link removes the reparse point, never
# the target's contents) and a recursive delete walks into folders, removing each link it meets as a link.
function Remove-BosunItem([string]$path, [switch]$Recursive, [switch]$ForceReadOnly) {
  $long = Get-BosunLongPath $path
  if (Test-BosunLink $path) {
    try {
      if (Test-BosunIsDir $path) { [IO.Directory]::Delete($long) }
      else { [IO.File]::Delete($long) }
    } catch { throw (Get-BosunWriteError (Get-BosunInnerError $_)) }
    return
  }
  if (Test-BosunIsDir $path) {
    if ($Recursive) {
      $entries = $null
      try {
        $di = New-Object System.IO.DirectoryInfo -ArgumentList $long
        $entries = @($di.EnumerateFileSystemInfos())
      } catch { throw (Get-BosunWriteError (Get-BosunInnerError $_)) }
      foreach ($e in $entries) {
        $child = Join-BosunPath $path $e.Name
        if (($e.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
          try {
            if (($e.Attributes -band [IO.FileAttributes]::Directory) -ne 0) { [IO.Directory]::Delete((Get-BosunLongPath $child)) }
            else { [IO.File]::Delete((Get-BosunLongPath $child)) }
          } catch { throw (Get-BosunWriteError (Get-BosunInnerError $_)) }
        } else {
          Remove-BosunItem $child -Recursive -ForceReadOnly:$ForceReadOnly
        }
      }
    }
    try { [IO.Directory]::Delete($long, $false) }
    catch {
      $ex = Get-BosunInnerError $_
      if (($ex.HResult -band 0xFFFF) -eq 145) {
        throw ('Folder "' + (Get-BosunLeafName $path) + '" is not empty. Delete it with its contents to remove it.')
      }
      throw (Get-BosunWriteError $ex)
    }
    return
  }
  if (Test-BosunReadOnly $path) {
    if (-not $ForceReadOnly) { throw ('"' + (Get-BosunLeafName $path) + '" is read-only; choose force_readonly to delete it') }
    Clear-BosunReadOnly $path
  }
  try { [IO.File]::Delete($long) } catch { throw (Get-BosunWriteError (Get-BosunInnerError $_)) }
}

# ---- items -----------------------------------------------------------------------------------------------------

# One listing row: the shape the File Manager contract fixes, plus the Windows flags a row may carry. -FullPath is for
# an entry whose path is not parent + name, such as the folder a search started in.
function New-BosunItemJson($info, [string]$parent, [string]$jail, [switch]$WithPath, [string]$FullPath) {
  try {
    $name = $info.Name
    $attrs = $info.Attributes
    $isReparse = (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0)
    $isDir = (($attrs -band [IO.FileAttributes]::Directory) -ne 0)
    $full = $FullPath
    if ([string]::IsNullOrEmpty($full)) { $full = Join-BosunPath $parent $name }
    $kind = 'file'
    if ($isReparse) { $kind = 'link' }
    elseif ($isDir) { $kind = 'dir' }
    $size = [int64]0
    if ($kind -eq 'file') {
      try { $size = [int64]$info.Length } catch { $size = [int64]0 }
    }
    $modified = [int64]0
    try { $modified = Get-BosunEpoch $info.LastWriteTimeUtc } catch { $modified = [int64]0 }
    $parts = New-Object System.Collections.Generic.List[string]
    [void]$parts.Add('"name":' + (ConvertTo-BosunJsonString $name))
    [void]$parts.Add('"name_b64":' + (ConvertTo-BosunJsonString (Get-BosunNameB64 $name)))
    [void]$parts.Add('"kind":' + (ConvertTo-BosunJsonString $kind))
    [void]$parts.Add('"size":' + ([string]$size))
    [void]$parts.Add('"modified":' + ([string]$modified))
    [void]$parts.Add('"mode":""')
    [void]$parts.Add('"owner":""')
    [void]$parts.Add('"group":""')
    if (Test-BosunInvalidName $name) { [void]$parts.Add('"invalid":true') }
    if (($attrs -band [IO.FileAttributes]::Hidden) -ne 0) { [void]$parts.Add('"hidden":true') }
    if (($attrs -band [IO.FileAttributes]::System) -ne 0) { [void]$parts.Add('"system":true') }
    if (($attrs -band [IO.FileAttributes]::ReadOnly) -ne 0) { [void]$parts.Add('"readonly":true') }
    if ($isReparse) {
      $link = Get-BosunLinkInfo $full $jail
      [void]$parts.Add('"link":' + (ConvertTo-BosunJsonString $link.kind))
      if ($link.target.Length -gt 0) { [void]$parts.Add('"target":' + (ConvertTo-BosunJsonString $link.target)) }
      if ($link.outside) { [void]$parts.Add('"outside":true') }
      if ($link.broken) { [void]$parts.Add('"broken":true') }
    }
    if ($WithPath) { [void]$parts.Add('"path":' + (ConvertTo-BosunJsonString $full)) }
    return '{' + ($parts -join ',') + '}'
  } catch { return $null }
}

# ---- misc ------------------------------------------------------------------------------------------------------

function Get-BosunEpoch($dt) {
  $utc = $dt.ToUniversalTime()
  return [int64][Math]::Floor(($utc - ([datetime]'1970-01-01T00:00:00Z')).TotalSeconds)
}

# A safe Content-Type from the extension. HTML is never served as HTML.
function Get-BosunMimeType([string]$path) {
  $ext = ''
  $dot = $path.LastIndexOf('.')
  if ($dot -ge 0 -and $dot -lt $path.Length - 1) { $ext = $path.Substring($dot + 1).ToLowerInvariant() }
  switch ($ext) {
    'png' { return 'image/png' }
    'jpg' { return 'image/jpeg' }
    'jpeg' { return 'image/jpeg' }
    'gif' { return 'image/gif' }
    'webp' { return 'image/webp' }
    'svg' { return 'text/plain' }
    'pdf' { return 'application/pdf' }
    'txt' { return 'text/plain' }
    'log' { return 'text/plain' }
    'md' { return 'text/plain' }
    'conf' { return 'text/plain' }
    'ini' { return 'text/plain' }
    'cfg' { return 'text/plain' }
    'yml' { return 'text/plain' }
    'yaml' { return 'text/plain' }
    'json' { return 'text/plain' }
    'xml' { return 'text/plain' }
    'csv' { return 'text/plain' }
    'sh' { return 'text/plain' }
    'ps1' { return 'text/plain' }
    'py' { return 'text/plain' }
    'js' { return 'text/plain' }
    'ts' { return 'text/plain' }
    'css' { return 'text/plain' }
    'html' { return 'text/plain' }
    'htm' { return 'text/plain' }
    'tar' { return 'application/x-tar' }
    'gz' { return 'application/gzip' }
    'tgz' { return 'application/gzip' }
    'xz' { return 'application/x-xz' }
    'txz' { return 'application/x-xz' }
    'zip' { return 'application/zip' }
  }
  return 'application/octet-stream'
}

function Get-BosunDriveTypeName($type) {
  $n = [string]$type
  switch ($n) {
    'Fixed' { return 'fixed' }
    'Removable' { return 'removable' }
    'Network' { return 'network' }
    'CDRom' { return 'cdrom' }
    'Ram' { return 'ram' }
  }
  return 'unknown'
}

# The recursive size of a folder, never following a reparse point (a junction loop would never end).
function Get-BosunFolderSize([string]$dir) {
  $total = [int64]0
  $stack = New-Object System.Collections.Stack
  $stack.Push($dir)
  $seen = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $visited = 0
  while ($stack.Count -gt 0) {
    $d = [string]$stack.Pop()
    if (-not $seen.Add($d)) { continue }
    $visited++
    if ($visited -gt 200000) { break }
    try { $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $d) } catch { continue }
    try {
      foreach ($f in $di.EnumerateFiles()) {
        if (($f.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) { $total += [int64]$f.Length }
      }
    } catch { }
    try {
      foreach ($s in $di.EnumerateDirectories()) {
        if (($s.Attributes -band [IO.FileAttributes]::ReparsePoint) -eq 0) { $stack.Push($s.FullName) }
      }
    } catch { }
  }
  return $total
}

# ---- archives --------------------------------------------------------------------------------------------------

# The limits an extract enforces before it writes anything. They mirror the POSIX package's own caps: a listing stops
# at 2000 members and a download at 2 GiB, so an extract accepts no more than that in total and refuses an archive
# whose uncompressed size is 1000 times its compressed size once it is past 64 MiB (a compression bomb).
function Get-BosunArchiveLimits {
  return @{ entries = 2000; total = [int64]2147483648; ratio = 1000; ratioFloor = [int64]67108864 }
}

# tar.exe (bsdtar) ships with Windows 10 1803 and Windows Server 2019. It is the only tool that reads and writes tar.
function Get-BosunTarPath {
  $command = Get-Command 'tar.exe' -ErrorAction SilentlyContinue
  if ($null -ne $command -and -not [string]::IsNullOrEmpty($command.Source)) { return [string]$command.Source }
  if (-not [string]::IsNullOrEmpty($env:SystemRoot)) {
    $candidate = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (Test-Path -LiteralPath $candidate) { return $candidate }
  }
  return $null
}

# The archive kind from its name: zip, tar, tar.gz, or the empty string for a name this package does not read.
function Get-BosunArchiveKind([string]$path) {
  $name = $path.ToLowerInvariant()
  if ($name.EndsWith('.zip')) { return 'zip' }
  if ($name.EndsWith('.tar.gz') -or $name.EndsWith('.tgz')) { return 'tar.gz' }
  if ($name.EndsWith('.tar')) { return 'tar' }
  return ''
}

# System.IO.Compression ships with .NET Framework 4.5; the FileSystem assembly adds ZipFile. Add-Type is used rather
# than LoadWithPartialName, so a host without the assembly reports a clear message instead of a missing type later.
function Add-BosunZipAssembly {
  if ('System.IO.Compression.ZipFile' -as [type]) { return }
  try { Add-Type -AssemblyName 'System.IO.Compression' -ErrorAction Stop } catch { }
  try { Add-Type -AssemblyName 'System.IO.Compression.FileSystem' -ErrorAction Stop } catch { }
  if (-not ('System.IO.Compression.ZipFile' -as [type])) { throw 'zip support is not available on this host' }
}

# One member name as a relative Windows path, or a refusal. It touches no file: every rule a hostile archive breaks is
# checked here, so the caller can validate a whole archive before it extracts one byte. Refuses absolute names, drive
# letters, "..", an alternate-data-stream colon, a reserved device name, a name Windows cannot create, a control
# character, and a component that ends with a dot or a space.
function ConvertTo-BosunMemberPath([string]$name) {
  if ([string]::IsNullOrEmpty($name)) { throw 'the archive contains an empty member name' }
  if ($name.IndexOf([char]0) -ge 0) { throw 'the archive contains a NUL in a member name' }
  $p = $name.Replace('/', '\')
  if ($p.StartsWith('\')) { throw ('the archive contains an absolute path: ' + $name) }
  if ($p -match '^[A-Za-z]:') { throw ('the archive contains a drive path: ' + $name) }
  $parts = $p.Split('\')
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($part in $parts) {
    if ($part.Length -eq 0) { continue }
    if ($part -eq '.') { continue }
    if ($part -eq '..') { throw ('the archive contains an unsafe path: ' + $name) }
    if ($part.IndexOf(':') -ge 0) { throw ('the archive contains an alternate data stream: ' + $name) }
    if (-not (Test-BosunValidName $part)) { throw ('the archive contains a name Windows cannot create: ' + $name) }
    [void]$out.Add($part)
  }
  if ($out.Count -eq 0) {
    if ($name -eq '.' -or $name -eq './' -or $name -eq '\') { return '' }
    throw 'the archive contains an empty member name'
  }
  return ($out -join '\')
}

# The full path a member writes to. It must stay inside the extraction folder and inside the jail; the comparison is
# lexical and case-insensitive, exactly like the jail check the other scripts use.
function Resolve-BosunMemberPath([string]$root, [string]$name, [string]$jail) {
  $relative = ConvertTo-BosunMemberPath $name
  $full = [IO.Path]::GetFullPath((Join-BosunPath $root $relative))
  $rootFull = [IO.Path]::GetFullPath($root).TrimEnd('\')
  if (-not [string]::Equals($full, $rootFull, [StringComparison]::OrdinalIgnoreCase)) {
    if (-not $full.StartsWith($rootFull + '\', [StringComparison]::OrdinalIgnoreCase)) {
      throw ('the archive contains a path outside the extraction folder: ' + $name)
    }
  }
  if (-not (Test-BosunInJail $full $jail)) { throw ('the archive contains a path outside the allowed folder: ' + $name) }
  return $full
}

# One argument of a native command, quoted for CreateProcess. No shell is involved (UseShellExecute is false), so the
# only special character is a quote, which a Windows path cannot contain.
function ConvertTo-BosunArg([string]$value) {
  if ($value.IndexOf('"') -ge 0) { throw 'a path may not contain a quote' }
  $backslashes = 0
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  foreach ($c in $value.ToCharArray()) {
    if ($c -eq '\') { $backslashes++; continue }
    if ($backslashes -gt 0) {
      if ($c -eq '"') { [void]$sb.Append(('\' * (($backslashes * 2) + 1))) }
      else { [void]$sb.Append(('\' * $backslashes)) }
      $backslashes = 0
    }
    if ($c -eq '"') { [void]$sb.Append('\') }
    [void]$sb.Append($c)
  }
  if ($backslashes -gt 0) { [void]$sb.Append(('\' * ($backslashes * 2))) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

# Run tar.exe with one argument line, capturing both streams without a shell. Returns code, stdout and stderr.
function Invoke-BosunTar([string]$tar, [string]$arguments, [string]$workingDirectory, [int]$MaxLines = 0) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $tar
  $psi.Arguments = $arguments
  if (-not [string]::IsNullOrEmpty($workingDirectory)) { $psi.WorkingDirectory = $workingDirectory }
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
  $psi.CreateNoWindow = $true
  $process = [System.Diagnostics.Process]::Start($psi)
  $errTask = $process.StandardError.ReadToEndAsync()
  $truncated = $false
  $stdout = ''
  if ($MaxLines -gt 0) {
    # A listing stops at the cap instead of buffering a hostile archive's millions of names in memory.
    $lines = New-Object System.Collections.Generic.List[string]
    while ($true) {
      $line = $process.StandardOutput.ReadLine()
      if ($null -eq $line) { break }
      [void]$lines.Add($line)
      if ($lines.Count -ge $MaxLines) {
        $truncated = $true
        try { if (-not $process.HasExited) { $process.Kill() } } catch { }
        break
      }
    }
    $process.WaitForExit()
    $stdout = ($lines -join "`n")
  } else {
    $outTask = $process.StandardOutput.ReadToEndAsync()
    $process.WaitForExit()
    $stdout = $outTask.Result
  }
  return @{ code = $process.ExitCode; stdout = $stdout; stderr = $errTask.Result; truncated = $truncated }
}

# Every file and folder below one selected item, with the archive name it gets. A link is never followed: it is added
# to Skipped with a reason and the walk continues. Names use "/" so the archive is the same on any host.
function Get-BosunArchiveItems {
  param([string]$Source, [string]$EntryName, $Items, $Skipped)
  if (Test-BosunLink $Source) {
    [void]$Skipped.Add([ordered]@{ path = $Source; reason = 'link (not archived)' })
    return
  }
  if (Test-BosunIsDir $Source) {
    [void]$Items.Add([ordered]@{ path = $Source; name = $EntryName; dir = $true })
    $di = $null
    try { $di = New-Object -TypeName System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $Source) }
    catch { throw ((Get-BosunWriteError (Get-BosunInnerError $_))) }
    try {
      foreach ($e in $di.EnumerateFileSystemInfos()) {
        $child = Join-BosunPath $Source $e.Name
        Get-BosunArchiveItems $child ($EntryName + '/' + $e.Name) $Items $Skipped
      }
    } catch { throw ((Get-BosunWriteError (Get-BosunInnerError $_))) }
    return
  }
  [void]$Items.Add([ordered]@{ path = $Source; name = $EntryName; dir = $false })
}
# <<< common helpers (paths, jail, JSON, links, budget)
