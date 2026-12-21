# File Manager (Windows): create one folder. Parameters: dir, name, jail. One new folder only: the parent must exist and
# resolve inside the jail, the name must be a valid Windows name (no reserved device name, no trailing dot or space, no
# < > : " / \ | ? *) and nothing may already have that name.
$ErrorActionPreference = 'Stop'
try {
  $jail = Get-BosunJailPath
  $dir = Get-BosunParam 'dir' ''
  $name = Get-BosunParam 'name' ''
  if (-not (Test-BosunValidName $name)) { throw 'invalid folder name' }
  $folder = Resolve-BosunFolderPath $dir $jail
  $dest = Resolve-BosunDestPath (Join-BosunPath $folder $name) $jail
  if (Test-BosunExists $dest) { throw 'a file or folder with that name exists' }
  try {
    [void][IO.Directory]::CreateDirectory((Get-BosunLongPath $dest))
  } catch {
    throw ('cannot create the folder: ' + (Get-BosunWriteError (Get-BosunInnerError $_)))
  }
  $body = [ordered]@{
    ok = $true
    path = $dest
    touched = @($dest)
    message = ('Created folder ' + $name)
  }
  Write-BosunJson (ConvertTo-BosunJson $body)
} catch {
  Exit-BosunFailure $_
}
