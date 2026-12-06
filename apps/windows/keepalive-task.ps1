<#
.SYNOPSIS
  Keeps an existing WSL distro running so the systemd user services inside it (the Talos supervisor, the local relay) stay up.
  WSL stops a distro once no Windows process holds it; this registers a per-user logon task that holds it with one idle process.
  For the Talos distro that Setup made, install.ps1 already does this (keepalive.ps1); use this one for a distro you set up
  yourself, such as an Ubuntu where Talos was installed by hand (docs/windows/README.md, "Keeping the distro up").

    powershell -ExecutionPolicy Bypass -File apps\windows\keepalive-task.ps1 -Distro Ubuntu [-Trigger Logon|Startup] [-WhatIf]
    powershell -ExecutionPolicy Bypass -File apps\windows\keepalive-task.ps1 -Distro Ubuntu -Remove

  One task per distro, for this user only, no administrator. It opens the distro by name (never the default distro: with Docker
  Desktop that is docker-desktop), runs `/bin/sh -c` through `--exec` (no login shell, nothing of yours is expanded), and the
  hold is one `sleep infinity` that first writes its pid to /dev/shm/talos-keepalive-<uid>.pid. `talos-app doctor` reads that
  marker, so the distro itself can say whether a Windows process holds it. conhost --headless stops a console window flashing up.
  -Trigger Logon (the default) holds the distro from when you sign in. -Trigger Startup holds it from Windows' own start, before
  anyone signs in, so a PC that restarts by itself (an update, a power cut) is back with nobody there: the task then runs as you
  with S4U (your own account, no password stored), at the lowest run level. Whether Windows lets a non-administrator register a
  startup task, and whether WSL starts under S4U at boot, are not known from here: measure them on the PC (docs/windows/README.md)
  and fall back to Logon when either fails. The trigger is written beside the pid in the marker, so `talos-app doctor` and the
  restart test report which one is holding.
  The task restarts once a minute if WSL ends the hold (wsl --shutdown, a Windows update), up to 999 times.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][string]$Distro,
  [ValidateSet('Logon', 'Startup')][string]$Trigger = 'Logon',
  [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$name = "Talos keep-alive ($Distro)"
$user = "$env:USERDOMAIN\$env:USERNAME"

if ($Remove) {
  if (Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($name, 'Unregister')) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }
  }
  return
}

# the name is checked against what WSL lists: it ends up inside a command line
if ($Distro -notmatch '^[A-Za-z0-9._-]+$') { throw "'$Distro' is not a distro name" }
$installed = (& wsl.exe --list --quiet) -replace "`0", '' | ForEach-Object { $_.Trim() } | Where-Object { $_ }
if ($installed -notcontains $Distro) { throw "WSL has no distro named '$Distro' (it has: $($installed -join ', '))" }

# exec keeps the shell's pid, so the marker names the sleep itself; a marker that cannot be written does not stop the hold
$inside = 'echo $$ @TRIGGER@ > /dev/shm/talos-keepalive-$(id -u).pid; exec sleep infinity'.Replace('@TRIGGER@', $Trigger.ToLower())
$action = New-ScheduledTaskAction -Execute "$env:WINDIR\System32\conhost.exe" `
  -Argument "--headless $env:WINDIR\System32\wsl.exe -d $Distro --exec /bin/sh -c `"$inside`""
# Startup: at Windows' start, as this user without a stored password (S4U, no network credentials, nothing interactive). Logon: as
# before, when this user signs in.
$trigger = if ($Trigger -eq 'Startup') { New-ScheduledTaskTrigger -AtStartup } else { New-ScheduledTaskTrigger -AtLogOn -User $user }
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
$logonType = if ($Trigger -eq 'Startup') { 'S4U' } else { 'Interactive' }
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType $logonType -RunLevel Limited

if ($PSCmdlet.ShouldProcess($name, "Register (wsl -d $Distro, sleep infinity, at $Trigger)")) {
  Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description "Holds the WSL distro $Distro so its Talos services keep running." -Force | Out-Null
  Write-Output "Registered '$name'. It runs at your next $($Trigger.ToLower()); to start it now: Start-ScheduledTask -TaskName '$name'"
}
