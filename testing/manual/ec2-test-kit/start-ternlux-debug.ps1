# Windows: start the INSTALLED Ternlux with the DevTools port open, so Claude
# Code on your Mac can drive it through an SSH tunnel. Run this from the Remote
# Desktop session (a GUI app started over SSH has no desktop to draw on).
# The port listens on 127.0.0.1 only; never open 9333 in the security group.
#
#   powershell -ExecutionPolicy Bypass -File start-ternlux-debug.ps1
# Where the installer put it (the folder can be changed during install).
$entry = Get-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*", `
  "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*" -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -like "Ternlux*" } | Select-Object -First 1
# InstallLocation is left empty by the installer, so use the uninstaller's folder.
$dir = if ($entry.InstallLocation) { $entry.InstallLocation }
       elseif ($entry.UninstallString -match '^"([^"]+)"') { Split-Path $Matches[1] }
$exe = if ($dir) { Join-Path $dir "Ternlux.exe" } else { $null }
if (-not $exe -or -not (Test-Path $exe)) { $exe = Join-Path $env:LOCALAPPDATA "Programs\ternlux\Ternlux.exe" }
if (-not (Test-Path $exe)) { Write-Error "Ternlux is not installed"; exit 1 }
Get-Process Ternlux -ErrorAction SilentlyContinue | Stop-Process -Force
$log = Join-Path $env:USERPROFILE "ternlux-main.log"
Start-Process $exe -ArgumentList "--remote-debugging-port=9333" `
  -RedirectStandardOutput $log -RedirectStandardError "$log.err"
Write-Host "Started $exe with port 9333. Main-process log: $log"
