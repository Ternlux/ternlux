# Run once on the Windows EC2 instance, in PowerShell as Administrator
# (inside the Remote Desktop session).
#
#   Set-ExecutionPolicy -Scope Process Bypass -Force; .\windows-setup.ps1
#
# - OpenSSH server, keyed to the instance's EC2 key pair, PowerShell as the
#   SSH shell (so Claude Code on your Mac can run commands and tunnel the
#   app's debug port)
# - Python 3.12 + pandas/numpy (for the Python skill tests)
# - Downloads the signed installer from the public GitHub release (it does
#   NOT install it: installing by hand is part of the test)
param([string]$Version = "1.1.0")
$ErrorActionPreference = "Stop"

Write-Host "== OpenSSH server"
Add-WindowsCapability -Online -Name OpenSSH.Server~~~~0.0.1.0 | Out-Null
Set-Service sshd -StartupType Automatic
Start-Service sshd
New-ItemProperty -Path "HKLM:\SOFTWARE\OpenSSH" -Name DefaultShell `
  -Value "C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -PropertyType String -Force | Out-Null
if (-not (Get-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -ErrorAction SilentlyContinue)) {
  New-NetFirewallRule -Name "OpenSSH-Server-In-TCP" -DisplayName "OpenSSH Server (sshd)" `
    -Enabled True -Direction Inbound -Protocol TCP -Action Allow -LocalPort 22 | Out-Null
}

# Authorise the EC2 key pair's public key for Administrator (IMDSv2).
$token = Invoke-RestMethod -Method Put -Uri "http://169.254.169.254/latest/api/token" `
  -Headers @{ "X-aws-ec2-metadata-token-ttl-seconds" = "300" }
$pub = Invoke-RestMethod -Uri "http://169.254.169.254/latest/meta-data/public-keys/0/openssh-key" `
  -Headers @{ "X-aws-ec2-metadata-token" = $token }
$keys = "C:\ProgramData\ssh\administrators_authorized_keys"
Set-Content -Path $keys -Value $pub.Trim() -Encoding ascii
icacls.exe $keys /inheritance:r /grant "Administrators:F" /grant "SYSTEM:F" | Out-Null
Restart-Service sshd

Write-Host "== Python 3.12"
# Ignore the Microsoft Store stub in WindowsApps: it answers to "python" but isn't one.
$realPython = Get-Command python -All -ErrorAction SilentlyContinue | Where-Object { $_.Source -notlike "*\WindowsApps\*" }
if (-not $realPython) {
  $py = "$env:TEMP\python-3.12.8-amd64.exe"
  Invoke-WebRequest "https://www.python.org/ftp/python/3.12.8/python-3.12.8-amd64.exe" -OutFile $py
  Start-Process $py -ArgumentList "/quiet InstallAllUsers=1 PrependPath=1 Include_launcher=1" -Wait
  $env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + $env:Path
}
python -m pip install --quiet --upgrade pip pandas numpy

Write-Host "== Explorer: show file extensions (makes file tests easier to read)"
Set-ItemProperty "HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Advanced" HideFileExt 0

Write-Host "== Download the signed installer"
$dl = "$env:USERPROFILE\Downloads\Ternlux-Setup-$Version.exe"
Invoke-WebRequest "https://github.com/Ternlux/ternlux/releases/download/v$Version/Ternlux-Setup-$Version.exe" -OutFile $dl
$sig = Get-AuthenticodeSignature $dl
Write-Host ("Signature: {0}  Signer: {1}" -f $sig.Status, $sig.SignerCertificate.Subject)
Write-Host ""
Write-Host "Done. Next: double-click $dl and install it the way a user would."
