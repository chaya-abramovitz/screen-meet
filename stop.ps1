# Stops everything ScreenMeet left running in the background: its public tunnel, its server, and ScreenMeet.exe.
# It only touches ScreenMeet's own processes, never other programs.
$found = @()
$found += @(Get-Process cloudflared -ErrorAction SilentlyContinue | Where-Object { $_.Path -match '\\tools\\cloudflared\.exe$|\\screenmeet-[0-9a-f]+\\cloudflared\.exe$' })
$found += @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match '--screenmeet' } | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
$found += @(Get-Process ScreenMeet -ErrorAction SilentlyContinue)
if (-not $found.Count) { Write-Host 'Nothing to stop: ScreenMeet is not running.' }
else {
  foreach ($p in $found) { Write-Host "Stopping $($p.ProcessName) (id $($p.Id))"; Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue }
  Write-Host "Stopped $($found.Count) process(es). The public address no longer works."
}
