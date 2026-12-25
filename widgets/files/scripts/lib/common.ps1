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

# The same last-resort failure for the NTFS permission edits: the refusal is in both `error` (the usual field) and
# `message` (the field every other answer of these actions carries), so a caller can show either one.
function Exit-BosunAclFailure($errorRecord) {
  $ex = Get-BosunInnerError $errorRecord
  $message = $ex.Message
  if ([string]::IsNullOrWhiteSpace($message)) { $message = $ex.GetType().Name }
  Write-BosunJson ('{"ok":false,"error":' + (ConvertTo-BosunJsonString $message) + ',"message":' + (ConvertTo-BosunJsonString $message) + '}')
  [Console]::Error.WriteLine('ERROR: ' + $message)
  exit 1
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
  [DllImport("kernel32.dll", SetLastError = true)]
  private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out BosunFileInformation info);
  [StructLayout(LayoutKind.Sequential)]
  public struct BosunFileTime { public uint Low; public uint High; }
  [StructLayout(LayoutKind.Sequential)]
  public struct BosunFileInformation {
    public uint FileAttributes;
    public BosunFileTime CreationTime;
    public BosunFileTime LastAccessTime;
    public BosunFileTime LastWriteTime;
    public uint VolumeSerialNumber;
    public uint FileSizeHigh;
    public uint FileSizeLow;
    public uint NumberOfLinks;
    public uint FileIndexHigh;
    public uint FileIndexLow;
  }
  // The volume and file index that identify one file, so a hard link is recognised as the same item.
  public static string FileId(string path) {
    SafeFileHandle h = CreateFileW(path, 0, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
    if (h.IsInvalid) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
    using (h) {
      BosunFileInformation info;
      if (!GetFileInformationByHandle(h, out info)) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
      return info.VolumeSerialNumber.ToString("x8") + ":" + info.FileIndexHigh.ToString("x8") + ":" + info.FileIndexLow.ToString("x8");
    }
  }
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

# ---- NTFS permissions ------------------------------------------------------------------------------------------

# Windows PowerShell 5.1 exposes the mask on FileSystemAccessRule through the public FileSystemRights property. The
# AccessMask property is protected there and reads as $null, so every caller uses this one helper.
function Get-BosunAceMask($ace) {
  return [int]$ace.FileSystemRights
}

# NTFS stores SYNCHRONIZE (0x100000) on many standard rights, while Get-BosunAclRightsMask names the standard mask
# without it (Read is stored as 0x120089, not 0x20089). Every comparison clears that bit on both sides.
function Get-BosunAclNormalizedMask([int]$mask) {
  return ([int]$mask -band (-bnot 0x100000))
}

# The human flags one access mask stands for. The widest standard right wins, so a Modify rule is not also called Read.
# The mask is normalised first so both 197055 and 1245631 name Modify, and both 131209 and 1179785 name Read.
function Get-BosunAceRights([int]$mask) {
  $mask = Get-BosunAclNormalizedMask $mask
  if (($mask -band 0xF01FF) -eq 0xF01FF) { return @('FullControl') }
  if (($mask -band 0x301BF) -eq 0x301BF) { return @('Modify') }
  if (($mask -band 0x200A9) -eq 0x200A9) { return @('ReadAndExecute') }
  if (($mask -band 0x20089) -eq 0x20089) { return @('Read') }
  if (($mask -band 0x116) -eq 0x116) { return @('Write') }
  return @('Special')
}

# The inheritance and propagation flags of one rule, as words.
function Get-BosunAceAppliesTo($ace) {
  $flags = New-Object System.Collections.Generic.List[string]
  $inherit = [Security.AccessControl.InheritanceFlags]$ace.InheritanceFlags
  $propagate = [Security.AccessControl.PropagationFlags]$ace.PropagationFlags
  if (($inherit -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne 0) { [void]$flags.Add('Subfolders') }
  if (($inherit -band [Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne 0) { [void]$flags.Add('Files') }
  if ($flags.Count -eq 0) { [void]$flags.Add('ThisFolderOnly') }
  if (($propagate -band [Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { [void]$flags.Add('InheritOnly') }
  if (($propagate -band [Security.AccessControl.PropagationFlags]::NoPropagateInherit) -ne 0) { [void]$flags.Add('NoPropagateInherit') }
  return $flags.ToArray()
}

# The seven names an edit action uses, from one rule's flags. NoPropagateInherit has no name here, so it is "Special".
function Get-BosunAclAppliesName($ace) {
  $inherit = [int]$ace.InheritanceFlags
  $propagate = [int]$ace.PropagationFlags
  if (($propagate -band [int][Security.AccessControl.PropagationFlags]::NoPropagateInherit) -ne 0) { return 'Special' }
  $container = (($inherit -band [int][Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne 0)
  $object = (($inherit -band [int][Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne 0)
  $only = (($propagate -band [int][Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0)
  if ($only) {
    if ($container -and $object) { return 'SubfoldersFilesOnly' }
    if ($container) { return 'SubfoldersOnly' }
    if ($object) { return 'FilesOnly' }
    return 'Special'
  }
  if ($container -and $object) { return 'ThisFolderSubfoldersFiles' }
  if ($container) { return 'ThisFolderSubfolders' }
  if ($object) { return 'ThisFolderFiles' }
  return 'ThisFolderOnly'
}

# The flags one applies_to name asks for.
function Get-BosunAclAppliesFlags([string]$appliesTo) {
  $inherit = [Security.AccessControl.InheritanceFlags]::None
  $propagate = [Security.AccessControl.PropagationFlags]::None
  switch ($appliesTo) {
    'ThisFolderOnly' { }
    'ThisFolderSubfoldersFiles' { $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit }
    'ThisFolderSubfolders' { $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit }
    'ThisFolderFiles' { $inherit = [Security.AccessControl.InheritanceFlags]::ObjectInherit }
    'SubfoldersFilesOnly' { $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit; $propagate = [Security.AccessControl.PropagationFlags]::InheritOnly }
    'SubfoldersOnly' { $inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit; $propagate = [Security.AccessControl.PropagationFlags]::InheritOnly }
    'FilesOnly' { $inherit = [Security.AccessControl.InheritanceFlags]::ObjectInherit; $propagate = [Security.AccessControl.PropagationFlags]::InheritOnly }
    default { throw 'applies_to must be ThisFolderOnly, ThisFolderSubfoldersFiles, ThisFolderSubfolders, ThisFolderFiles, SubfoldersFilesOnly, SubfoldersOnly or FilesOnly' }
  }
  return [ordered]@{ inherit = $inherit; propagate = $propagate }
}

# The mask one rights name stands for.
function Get-BosunAclRightsMask([string]$rights) {
  switch ($rights) {
    'FullControl' { return 0x1F01FF }
    'Modify' { return 0x1301BF }
    'ReadAndExecute' { return 0x200A9 }
    'Read' { return 0x20089 }
    'Write' { return 0x116 }
  }
  throw 'rights must be FullControl, Modify, ReadAndExecute, Read or Write'
}

# A principal as the canonical DOMAIN\name and its SID. A SID string, a DOMAIN\name, a bare name, BUILTIN\Users and
# the well-known aliases are accepted; a name that does not resolve is refused.
function Resolve-BosunPrincipal([string]$raw) {
  $text = $raw.Trim()
  if ($text.Length -eq 0) { throw 'a principal is required' }
  $aliases = @{
    'SYSTEM' = 'S-1-5-18'
    'NT AUTHORITY\SYSTEM' = 'S-1-5-18'
    'ADMINISTRATORS' = 'S-1-5-32-544'
    'BUILTIN\ADMINISTRATORS' = 'S-1-5-32-544'
    'EVERYONE' = 'S-1-1-0'
    'AUTHENTICATED USERS' = 'S-1-5-11'
    'USERS' = 'S-1-5-32-545'
    'BUILTIN\USERS' = 'S-1-5-32-545'
  }
  $upper = $text.ToUpperInvariant()
  $sid = $null
  try {
    if ($text -match '^[Ss]-1-[0-9-]+$') {
      $sid = New-Object -TypeName System.Security.Principal.SecurityIdentifier -ArgumentList $text
    } elseif ($aliases.ContainsKey($upper)) {
      $sid = New-Object -TypeName System.Security.Principal.SecurityIdentifier -ArgumentList $aliases[$upper]
    } else {
      $account = New-Object -TypeName System.Security.Principal.NTAccount -ArgumentList $text
      $sid = $account.Translate([System.Security.Principal.SecurityIdentifier])
    }
  } catch {
    throw ('the principal "' + $text + '" does not resolve on this host')
  }
  $name = $sid.Value
  try { $name = $sid.Translate([System.Security.Principal.NTAccount]).Value } catch { }
  return [ordered]@{ name = $name; sid = $sid.Value }
}

function Test-BosunAclProtectedSid([string]$sid) {
  return ($sid -eq 'S-1-5-18' -or $sid -eq 'S-1-5-32-544')
}

function Test-BosunAclBroadSid([string]$sid) {
  return ($sid -eq 'S-1-1-0' -or $sid -eq 'S-1-5-11' -or $sid -eq 'S-1-5-32-545')
}

# The SIDs the acting account holds: its own and the groups in its token. A Deny for one of them can lock it out.
function Get-BosunCurrentSids {
  $out = New-Object System.Collections.Generic.List[string]
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    if ($null -ne $id.User) { [void]$out.Add($id.User.Value) }
    foreach ($g in $id.Groups) { [void]$out.Add($g.Value) }
  } catch { }
  return $out.ToArray()
}

function Get-BosunAclEtag($acl) {
  $sddl = [string]$acl.Sddl
  if ([string]::IsNullOrEmpty($sddl)) { return '' }
  $sha = [Security.Cryptography.SHA256]::Create()
  try { $digest = $sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($sddl)) } finally { $sha.Dispose() }
  return [BitConverter]::ToString($digest).Replace('-', '').ToLowerInvariant()
}

# The security descriptor of one item, through Get-Acl first and the .NET accessor for a long path Get-Acl refuses.
function Get-BosunAclObject([string]$path) {
  try { return Get-Acl -LiteralPath (Get-BosunLongPath $path) -ErrorAction Stop }
  catch {
    try {
      if (Test-BosunIsDir $path) { return [System.IO.Directory]::GetAccessControl((Get-BosunLongPath $path)) }
      return [System.IO.File]::GetAccessControl((Get-BosunLongPath $path))
    } catch {
      $ex = Get-BosunInnerError $_
      $message = $ex.Message
      if ([string]::IsNullOrWhiteSpace($message)) { $message = $ex.GetType().Name }
      throw ('cannot read the permissions: ' + $message)
    }
  }
}

# Apply a whole security descriptor in one call: the change either happens or it does not.
function Set-BosunAclObject([string]$path, $acl) {
  try {
    if (Test-BosunIsDir $path) { [System.IO.Directory]::SetAccessControl((Get-BosunLongPath $path), $acl) }
    else { [System.IO.File]::SetAccessControl((Get-BosunLongPath $path), $acl) }
  } catch {
    $ex = Get-BosunInnerError $_
    if ($ex -is [System.UnauthorizedAccessException] -or $ex -is [System.Security.SecurityException]) { throw 'permission denied while changing the permissions' }
    if ($ex -is [System.Security.AccessControl.PrivilegeNotHeldException]) { throw 'the account does not hold the privilege this change needs' }
    throw ('cannot change the permissions: ' + $ex.Message)
  }
}

# Every access rule as the read-only `acl` dataset reports it, plus the SID and the seven-name applies_to.
function Get-BosunAclRules($acl, [switch]$ExplicitOnly, [switch]$InheritedOnly, [switch]$AsExplicit) {
  $aces = New-Object System.Collections.Generic.List[object]
  foreach ($ace in $acl.Access) {
    if ($ExplicitOnly -and [bool]$ace.IsInherited) { continue }
    if ($InheritedOnly -and (-not [bool]$ace.IsInherited)) { continue }
    $type = 'other'
    if ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow) { $type = 'allow' }
    elseif ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny) { $type = 'deny' }
    $mask = Get-BosunAceMask $ace
    $sid = ''
    try { $sid = $ace.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { }
    [void]$aces.Add([ordered]@{
      principal = [string]$ace.IdentityReference.Value
      sid = $sid
      type = $type
      rights = @(Get-BosunAceRights $mask)
      mask = $mask
      inherited = ([bool]$ace.IsInherited -and (-not $AsExplicit))
      appliesTo = @(Get-BosunAceAppliesTo $ace)
      applies_to = (Get-BosunAclAppliesName $ace)
    })
  }
  return $aces.ToArray()
}

# The rules a parent folder would pass down to one item when inheritance is turned on. It is a preview only: the system
# materializes the real inherited ACEs when the descriptor is applied. A parent that cannot be read adds nothing.
function Get-BosunInheritedAclRules([string]$path, [bool]$isDir) {
  $out = New-Object System.Collections.Generic.List[object]
  $parent = Get-BosunParentPath $path
  if ([string]::Equals($parent.TrimEnd('\'), $path.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { return $out.ToArray() }
  $pac = $null
  try { $pac = Get-BosunAclObject $parent } catch { return $out.ToArray() }
  foreach ($ace in $pac.Access) {
    $inherit = [int]$ace.InheritanceFlags
    $propagate = [int]$ace.PropagationFlags
    if (($propagate -band [int][Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
    $applies = $false
    if ($isDir -and (($inherit -band [int][Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne 0)) { $applies = $true }
    if ((-not $isDir) -and (($inherit -band [int][Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne 0)) { $applies = $true }
    if (-not $applies) { continue }
    $type = 'other'
    if ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow) { $type = 'allow' }
    elseif ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny) { $type = 'deny' }
    $mask = Get-BosunAceMask $ace
    $sid = ''
    try { $sid = $ace.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { }
    [void]$out.Add([ordered]@{
      principal = [string]$ace.IdentityReference.Value
      sid = $sid
      type = $type
      rights = @(Get-BosunAceRights $mask)
      mask = $mask
      inherited = $true
      appliesTo = @(Get-BosunAceAppliesTo $ace)
      applies_to = (Get-BosunAclAppliesName $ace)
    })
  }
  return $out.ToArray()
}

# One explicit rule with these exact fields. The caller has already checked applies_to.
function New-BosunAclRule([string]$sid, [string]$type, [int]$mask, [string]$appliesTo) {
  $flags = Get-BosunAclAppliesFlags $appliesTo
  $identity = New-Object -TypeName System.Security.Principal.SecurityIdentifier -ArgumentList $sid
  $kind = [Security.AccessControl.AccessControlType]::Allow
  if ($type -eq 'deny') { $kind = [Security.AccessControl.AccessControlType]::Deny }
  return New-Object -TypeName System.Security.AccessControl.FileSystemAccessRule -ArgumentList @(
    $identity, [Security.AccessControl.FileSystemRights]$mask,
    [Security.AccessControl.InheritanceFlags]$flags.inherit,
    [Security.AccessControl.PropagationFlags]$flags.propagate,
    $kind
  )
}

# True when one rule has these fields, inherited or not. A file cannot carry inheritance or propagation flags, so a
# file target compares both flag sets with None no matter which applies_to the caller asked for.
function Test-BosunAclRuleFields($ace, [string]$sid, [string]$type, [int]$mask, [string]$appliesTo, [bool]$isFile) {
  $aceSid = ''
  try { $aceSid = $ace.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { return $false }
  if (-not [string]::Equals($aceSid, $sid, [StringComparison]::OrdinalIgnoreCase)) { return $false }
  $aceType = 'other'
  if ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow) { $aceType = 'allow' }
  elseif ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny) { $aceType = 'deny' }
  if ($aceType -ne $type) { return $false }
  if ((Get-BosunAclNormalizedMask (Get-BosunAceMask $ace)) -ne (Get-BosunAclNormalizedMask $mask)) { return $false }
  if ($isFile) {
    if ([int]$ace.InheritanceFlags -ne 0) { return $false }
    if ([int]$ace.PropagationFlags -ne 0) { return $false }
    return $true
  }
  $flags = Get-BosunAclAppliesFlags $appliesTo
  if ([int]$ace.InheritanceFlags -ne [int]$flags.inherit) { return $false }
  if ([int]$ace.PropagationFlags -ne [int]$flags.propagate) { return $false }
  return $true
}

# True when one rule with these fields is in the descriptor, inherited or explicit.
function Test-BosunAclRulePresent($acl, [string]$sid, [string]$type, [int]$mask, [string]$appliesTo, [bool]$explicitOnly, [bool]$isFile) {
  foreach ($ace in $acl.Access) {
    if ($explicitOnly -and [bool]$ace.IsInherited) { continue }
    if (Test-BosunAclRuleFields $ace $sid $type $mask $appliesTo $isFile) { return $true }
  }
  return $false
}

# The difference between the rule asked for and the rules the descriptor actually has for that principal and type.
# A verification failure reports this instead of a bare "not applied".
function Get-BosunAclRuleDiff($acl, [string]$sid, [string]$type, [int]$mask, [string]$appliesTo, [bool]$isFile) {
  $wantFlags = $appliesTo
  if ($isFile) { $wantFlags = 'ThisFolderOnly' }
  $want = ((Get-BosunAceRights $mask) -join ',') + ' / ' + $wantFlags
  $seen = New-Object System.Collections.Generic.List[string]
  foreach ($ace in $acl.Access) {
    $aceSid = ''
    try { $aceSid = $ace.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { continue }
    if (-not [string]::Equals($aceSid, $sid, [StringComparison]::OrdinalIgnoreCase)) { continue }
    $aceType = 'other'
    if ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Allow) { $aceType = 'allow' }
    elseif ($ace.AccessControlType -eq [Security.AccessControl.AccessControlType]::Deny) { $aceType = 'deny' }
    if ($aceType -ne $type) { continue }
    [void]$seen.Add(((Get-BosunAceRights (Get-BosunAceMask $ace)) -join ',') + ' / ' + (Get-BosunAclAppliesName $ace))
  }
  if ($seen.Count -eq 0) { return ('expected ' + $want + '; no ' + $type + ' rule for that principal is present') }
  return ('expected ' + $want + '; found ' + ($seen -join '; '))
}

# At least one Allow rule still applies to the item itself for one of these SIDs.
function Test-BosunAclAllowsAny($acl, $sids) {
  foreach ($ace in $acl.Access) {
    if ($ace.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow) { continue }
    if (([int]$ace.PropagationFlags -band [int][Security.AccessControl.PropagationFlags]::InheritOnly) -ne 0) { continue }
    if ((Get-BosunAclNormalizedMask (Get-BosunAceMask $ace)) -eq 0) { continue }
    $aceSid = ''
    try { $aceSid = $ace.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value } catch { continue }
    foreach ($s in $sids) { if ([string]::Equals($aceSid, $s, [StringComparison]::OrdinalIgnoreCase)) { return $true } }
  }
  return $false
}

# Refuse a change that takes away the last Allow access of SYSTEM, the local Administrators group or the acting account.
# A rule that did not exist before is not "taken away", so the check compares the old descriptor with the new one.
function Assert-BosunAclLockout($before, $after, [string]$what) {
  $currentName = ''
  try { $currentName = [Security.Principal.WindowsIdentity]::GetCurrent().Name } catch { }
  $targets = @(
    @{ label = 'SYSTEM'; sids = @('S-1-5-18') },
    @{ label = 'the local Administrators group'; sids = @('S-1-5-32-544') },
    @{ label = ('the account running the script (' + $currentName + ')'); sids = (Get-BosunCurrentSids) }
  )
  foreach ($t in $targets) {
    if ((Test-BosunAclAllowsAny $before $t.sids) -and (-not (Test-BosunAclAllowsAny $after $t.sids))) {
      throw ('refusing to ' + $what + ': it would leave no Allow access for ' + $t.label + ' on this item')
    }
  }
}

# An ACL-like object over an explicit rule list, so the lock-out check can run against the predicted result rather
# than a mutated in-memory descriptor. SetAccessRuleProtection only materialises its effect when Windows writes it.
function New-BosunAclSnapshot($rules) {
  return [pscustomobject]@{ Access = @($rules) }
}

# Apply one descriptor, re-read it and check the lock-out guard against the real result. If the real result lost the
# last Allow access of a protected account, put the saved SDDL back and say the change was rolled back.
function Set-BosunAclObjectGuarded([string]$path, $before, $after, [string]$what) {
  $sddl = [string]$before.Sddl
  Set-BosunAclObject $path $after
  $check = Get-BosunAclObject $path
  try { Assert-BosunAclLockout $before $check $what } catch {
    $message = (Get-BosunInnerError $_).Message
    try { Restore-BosunAclObject $path $sddl } catch {
      $restore = (Get-BosunInnerError $_).Message
      throw ('the change could not be rolled back: ' + $message + '; restoring the original permissions failed: ' + $restore)
    }
    throw ('the change was rolled back: ' + $message)
  }
  return $check
}

# Put a saved SDDL back on one item. The caller only does this after it has just changed that item.
function Restore-BosunAclObject([string]$path, [string]$sddl) {
  $acl = Get-BosunAclObject $path
  $acl.SetSecurityDescriptorSddlForm($sddl, [System.Security.AccessControl.AccessControlSections]::Access)
  Set-BosunAclObject $path $acl
}

# An item whose permissions may be edited: inside the jail, not the allowed folder or an ancestor, not a volume mount
# point, and not a link or junction anywhere in the path.
function Resolve-BosunAclPath([string]$raw, [string]$jail) {
  $normal = ConvertTo-BosunNormalPath $raw
  $path = Resolve-BosunItemPath $raw $jail
  Refuse-BosunDestructive $path $jail
  $real = $null
  try { $real = Resolve-BosunFinalPath $normal }
  catch {
    if (Test-BosunLink $path) { throw 'refusing to change permissions through a link or junction' }
    throw
  }
  if (-not [string]::Equals($normal.TrimEnd('\'), $real.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) {
    throw 'refusing to change permissions through a link or junction'
  }
  if (Test-BosunLink $path) { throw 'refusing to change permissions through a link or junction' }
  return $path
}

# The item and, with recursive, every item inside it, never following a link or junction. The whole list is built
# before anything is changed, so a tree over the cap is refused without a partial change.
function Get-BosunAclTargets([string]$path, [bool]$recursive) {
  $targets = New-Object System.Collections.Generic.List[string]
  $skipped = New-Object System.Collections.Generic.List[object]
  [void]$targets.Add($path)
  if (-not $recursive) { return [ordered]@{ targets = $targets.ToArray(); skipped = $skipped.ToArray() } }
  if (-not (Test-BosunIsDir $path)) { throw 'recursive applies to a folder only' }
  $stack = New-Object System.Collections.Stack
  $stack.Push($path)
  while ($stack.Count -gt 0) {
    $dir = [string]$stack.Pop()
    $entries = $null
    try {
      $di = New-Object System.IO.DirectoryInfo -ArgumentList (Get-BosunLongPath $dir)
      $entries = @($di.EnumerateFileSystemInfos())
    } catch {
      $message = (Get-BosunInnerError $_).Message
      if ([string]::Equals($dir, $path, [StringComparison]::OrdinalIgnoreCase)) { throw ('cannot list the folder: ' + $message) }
      [void]$skipped.Add([ordered]@{ path = $dir; reason = ('cannot list this folder: ' + $message) })
      continue
    }
    foreach ($e in $entries) {
      $child = Join-BosunPath $dir $e.Name
      $attrs = $null
      try { $attrs = $e.Attributes } catch {
        [void]$skipped.Add([ordered]@{ path = $child; reason = 'cannot read this item' })
        continue
      }
      if (($attrs -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        [void]$skipped.Add([ordered]@{ path = $child; reason = 'link or junction (not followed)' })
        continue
      }
      if ($targets.Count -ge 100000) { throw 'refusing to change more than 100000 items at once; choose a smaller folder' }
      [void]$targets.Add($child)
      if (($attrs -band [IO.FileAttributes]::Directory) -ne 0) { $stack.Push($child) }
    }
  }
  return [ordered]@{ targets = $targets.ToArray(); skipped = $skipped.ToArray() }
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
# An SSH login is a network logon, so a parent such as C:\Users\Public (INTERACTIVE, SERVICE and BATCH only) is refused
# while a child it may reach still opens. For that one access-denied case an existing item that is not a link is proven
# by its own final path, which resolves every link in it, so the jail check is as strong as the parent's.
function Get-BosunParentInside([string]$raw, [string]$jail) {
  $normal = ConvertTo-BosunNormalPath $raw
  $parent = Get-BosunParentPath $normal
  $name = Get-BosunLeafName $normal
  if (-not (Test-BosunValidName $name)) { throw 'invalid name' }
  try {
    $realParent = Resolve-BosunFinalPath $parent
  } catch {
    $denied = Get-BosunInnerError $_
    if ($denied.Message -ne 'permission denied') { throw }
    $real = Resolve-BosunItemWithoutParent $normal $name $jail
    if ($null -eq $real) { throw $denied }
    return $real
  }
  if (-not (Test-BosunInJail $realParent $jail)) { throw ($raw + ' is outside the allowed folder') }
  return (Join-BosunPath $realParent $name)
}

# The final path of an item whose parent cannot be opened, or $null when the item's own path does not prove that it is
# the name asked for, inside the jail. A link is refused: only the item itself is resolved. An 8.3 short name resolves
# to a different leaf and cannot be confirmed without opening the parent, so it is refused rather than guessed.
function Resolve-BosunItemWithoutParent([string]$path, [string]$name, [string]$jail) {
  if (Test-BosunLink $path) { return $null }
  if (-not (Test-BosunExists $path)) { return $null }
  $real = $null
  try { $real = Resolve-BosunFinalPath $path } catch { return $null }
  if (-not (Test-BosunInJail $real $jail)) { return $null }
  if (-not [string]::Equals((Get-BosunLeafName $real), $name, [StringComparison]::OrdinalIgnoreCase)) { return $null }
  return $real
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

# True when two names reach the same item: the same path (Windows compares case-insensitively), a link resolved to
# the same target, or a hard link, whose volume serial number and file index match.
function Test-BosunSameFile([string]$a, [string]$b) {
  if ([string]::Equals($a, $b, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  $ra = $null
  $rb = $null
  try { $ra = Resolve-BosunFinalPath $a } catch { }
  try { $rb = Resolve-BosunFinalPath $b } catch { }
  if ($null -ne $ra -and $null -ne $rb -and [string]::Equals($ra, $rb, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  if ('BosunWin32Path' -as [type]) {
    try {
      $ia = [BosunWin32Path]::FileId((Get-BosunLongPath $a))
      $ib = [BosunWin32Path]::FileId((Get-BosunLongPath $b))
      if ([string]::Equals($ia, $ib, [StringComparison]::Ordinal)) { return $true }
    } catch { }
  }
  return $false
}

# Refuse a destination that would replace the source itself: the same item, an ancestor of it (the destination
# contains the source), a path inside it, or another name for the same file. Call before anything is removed.
function Refuse-BosunSelfReplace([string]$source, [string]$destination, [string]$verb) {
  if ([string]::Equals($source, $destination, [StringComparison]::OrdinalIgnoreCase)) {
    throw ('an item cannot be ' + $verb + ' onto itself')
  }
  $rs = $source
  $rd = $destination
  try { $rs = Resolve-BosunFinalPath $source } catch { }
  try { $rd = Resolve-BosunFinalPath $destination } catch { }
  if ([string]::Equals($rs, $rd, [StringComparison]::OrdinalIgnoreCase)) { throw 'the destination is the same file as the source' }
  if (Test-BosunInJail $rd $rs) { throw ('a folder cannot be ' + $verb + ' into itself') }
  if (Test-BosunInJail $rs $rd) { throw ('the destination contains the item being ' + $verb) }
  if ((Test-BosunExists $destination) -or (Test-BosunLink $destination)) {
    if (Test-BosunSameFile $source $destination) { throw 'the destination is the same file as the source' }
  }
}

# Rename an existing destination aside in its own folder, so the new item takes its place without the old one being
# deleted first. Returns the aside path; the caller removes it after success or restores it on failure.
function Move-BosunDestAside([string]$path) {
  $dir = Get-BosunParentPath $path
  $aside = $null
  for ($i = 1; $i -le 100; $i++) {
    $candidate = Join-BosunPath $dir ('.bosun-replace.' + [string]$PID + '.' + [string]$i)
    if (-not (Test-BosunExists $candidate) -and -not (Test-BosunLink $candidate)) { $aside = $candidate; break }
  }
  if ($null -eq $aside) { throw 'cannot replace the destination' }
  Move-BosunPath $path $aside
  return $aside
}

function Remove-BosunDestAside([string]$aside, [switch]$ForceReadOnly) {
  if ($null -eq $aside -or $aside.Length -eq 0) { return }
  try { Remove-BosunItem $aside -Recursive -ForceReadOnly:$ForceReadOnly } catch { }
}

function Get-BosunFreeSibling([string]$path, [string]$label) {
  $dir = Get-BosunParentPath $path
  $base = Get-BosunLeafName $path
  $name = $base + ' (' + $label + ')'
  for ($i = 1; $i -le 1000; $i++) {
    $candidate = Join-BosunPath $dir $name
    if (-not (Test-BosunExists $candidate) -and -not (Test-BosunLink $candidate)) { return $candidate }
    $name = $base + ' (' + $label + ' ' + [string]$i + ')'
  }
  return $null
}

function New-BosunUndoNote([string]$partial, [string]$old) {
  $parts = New-Object System.Collections.Generic.List[string]
  if (-not [string]::IsNullOrEmpty($partial)) { [void]$parts.Add('the partial copy was kept at ' + $partial) }
  if (-not [string]::IsNullOrEmpty($old)) { [void]$parts.Add('the old item was ' + $old) }
  return ($parts -join '; ')
}

# A failed move may have copied everything and then failed while removing the source, so the destination is never
# deleted: it is renamed to a free "(partial)" name when the old item must go back to its name. A failed copy only
# undoes its destination when an old item was moved aside; with nothing aside, what was copied is left in place.
function Undo-BosunFailedMove([string]$Destination, [string]$Aside, [switch]$ForceReadOnly) {
  $partial = $null
  $old = ''
  try {
    $hasDest = ((Test-BosunExists $Destination) -or (Test-BosunLink $Destination))
    if ($hasDest) {
      $partial = $Destination
      if (-not [string]::IsNullOrEmpty($Aside)) {
        $candidate = Get-BosunFreeSibling $Destination 'partial'
        if ($null -ne $candidate) {
          try { Move-BosunPath $Destination $candidate; $partial = $candidate } catch { $partial = $Destination }
        }
      }
    }
    if (-not [string]::IsNullOrEmpty($Aside)) {
      if ([string]::IsNullOrEmpty($Destination) -or $partial -eq $Destination) {
        $old = 'kept at ' + $Aside
      } else {
        try { Move-BosunPath $Aside $Destination; $old = 'restored to ' + $Destination }
        catch { $old = 'kept at ' + $Aside }
      }
    }
  } catch {
    if (-not [string]::IsNullOrEmpty($Aside)) { $old = 'kept at ' + $Aside }
    if ($null -eq $partial -and (Test-BosunExists $Destination)) { $partial = $Destination }
  }
  return (New-BosunUndoNote $partial $old)
}

function Undo-BosunFailedCopy([string]$Destination, [string]$Aside, [switch]$ForceReadOnly) {
  if ([string]::IsNullOrEmpty($Aside)) { return '' }
  $partial = $null
  $old = ''
  try {
    if ((Test-BosunExists $Destination) -or (Test-BosunLink $Destination)) {
      try { Remove-BosunItem $Destination -Recursive -ForceReadOnly:$ForceReadOnly } catch { $partial = $Destination }
    }
    if ($partial -eq $Destination) {
      $old = 'kept at ' + $Aside
    } else {
      try { Move-BosunPath $Aside $Destination; $old = 'restored to ' + $Destination }
      catch { $old = 'kept at ' + $Aside }
    }
  } catch {
    $old = 'kept at ' + $Aside
  }
  return (New-BosunUndoNote $partial $old)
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
