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
function Write-BosunJson([string]$text) {
  try { [Console]::OutputEncoding = New-Object -TypeName System.Text.UTF8Encoding -ArgumentList @($false) } catch { }
  Write-Output $text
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

# A failed stream script, before the body started: one {"error":"..."} line on $out, UTF-8 without a BOM.
function Write-BosunStreamError($stream, [string]$message) {
  $line = '{"error":' + (ConvertTo-BosunJsonString $message) + '}' + [char]10
  $bytes = [Text.Encoding]::UTF8.GetBytes($line)
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush()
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
  foreach ($n in @('CON', 'PRN', 'AUX', 'NUL')) { if ($upper -eq $n) { return $true } }
  if ($upper -match '^(COM[1-9]|LPT[1-9])$') { return $true }
  return $false
}

function Get-BosunParentPath([string]$path) {
  $p = $path.TrimEnd('\')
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
# <<< common helpers (paths, jail, JSON, links, budget)
