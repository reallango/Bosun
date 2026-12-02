# Virtual Machines (Windows): one Hyper-V console frame. Prints width/height, the native screen size, RGB565 pixels as
# base64, and the byte order; core turns that into a PNG. The Hyper-V console fragment (hyperv_console.ps1) is included above this comment.
$ErrorActionPreference = 'Stop'
$id = $env:BOSUN_PARAM_id
$width = [int]$env:BOSUN_PARAM_width
try {
  $shot = HVConsoleScreenshot $id $width
  Write-Output "width=$($shot.width)"
  Write-Output "height=$($shot.height)"
  Write-Output "screen_width=$($shot.screen_width)"
  Write-Output "screen_height=$($shot.screen_height)"
  Write-Output 'format=rgb565'
  Write-Output 'endian=le'
  Write-Output "data=$([Convert]::ToBase64String($shot.data))"
} catch {
  Write-Output ('ERROR: ' + $_.Exception.Message)
  exit 1
}
