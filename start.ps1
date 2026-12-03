param(
  [switch]$Public,      # also open a temporary public HTTPS address (Cloudflare quick tunnel)
  [int]$Port = 3000,
  [switch]$NoBrowser
)
$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
Set-Location $root

# ---- find Node.js: PATH first, then a portable copy in Downloads (only if it is signed by the OpenJS Foundation)
function Find-Node {
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $cands = Get-ChildItem (Join-Path $env:USERPROFILE 'Downloads') -Filter node.exe -Recurse -Depth 3 -ErrorAction SilentlyContinue
  foreach ($c in $cands) {
    $sig = Get-AuthenticodeSignature $c.FullName
    if ($sig.Status -eq 'Valid' -and $sig.SignerCertificate.Subject -like '*OpenJS Foundation*') { return $c.FullName }
  }
  return $null
}
$node = Find-Node
if (-not $node) { Write-Host 'Node.js was not found. Install it from https://nodejs.org and run this again.'; Read-Host 'Press Enter to close'; exit 1 }
$env:Path = (Split-Path $node) + ';' + $env:Path
if (-not (Test-Path (Join-Path $root 'node_modules\ws'))) { Write-Host 'Installing the one dependency (ws)...'; & npm install --no-audit --no-fund --omit=dev | Out-Null }

# Use the wanted port, or the next free one (some PCs reserve certain ports, e.g. for Hyper-V or other apps).
function Test-PortFree([int]$p) {
  try { $l = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, $p); $l.Start(); $l.Stop(); return $true } catch { return $false }
}
if (-not (Test-PortFree $Port)) {
  $alt = ($Port + 1)..($Port + 50) | Where-Object { Test-PortFree $_ } | Select-Object -First 1
  if (-not $alt) { Write-Host "Port $Port is in use and no nearby port is free. Try: start.ps1 -Port 8080"; Read-Host 'Press Enter to close'; exit 1 }
  Write-Host "Port $Port is not available, using $alt instead."
  $Port = $alt
}
$env:PORT = "$Port"
$env:HOST = '127.0.0.1'   # only this PC (and the tunnel, if you use it) can reach the server directly

if (-not $Public) {
  if (-not $NoBrowser) { Start-Process "http://localhost:$Port" }
  Write-Host "ScreenMeet is running at http://localhost:$Port  (Ctrl+C to stop). Only this PC can reach it."
  & $node server.js
  exit
}

# ---- public mode: temporary Cloudflare tunnel, no account needed
$exe = Join-Path $root 'tools\cloudflared.exe'
if (-not (Test-Path $exe)) {
  $old = Join-Path (Split-Path $root) 'tools\cloudflared.exe'
  if (Test-Path $old) { New-Item -ItemType Directory -Force (Split-Path $exe) | Out-Null; Copy-Item $old $exe }
  else { Write-Host 'tools\cloudflared.exe is missing. Download it from https://github.com/cloudflare/cloudflared/releases and put it in the tools folder.'; Read-Host 'Press Enter to close'; exit 1 }
}
# A window that was closed with the X (instead of Enter) can leave its tunnel and server running in the background.
# Stop only ScreenMeet's own leftovers (never other programs) so a new start always works.
$left = @(Get-Process cloudflared -ErrorAction SilentlyContinue | Where-Object { $_.Path -match '\\tools\\cloudflared\.exe$|\\screenmeet-[0-9a-f]+\\cloudflared\.exe$' })
$left += @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match '--screenmeet' } | ForEach-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue })
if ($left.Count) {
  Write-Host "Stopping $($left.Count) leftover ScreenMeet process(es) from an earlier run..."
  $left | ForEach-Object { Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 2
}

$log = Join-Path $env:TEMP 'screenmeet-tunnel.log'
Remove-Item $log -ErrorAction SilentlyContinue
$tunnel = Start-Process $exe -WindowStyle Hidden -PassThru -RedirectStandardError $log -ArgumentList 'tunnel', '--url', "http://localhost:$Port", '--no-autoupdate'
$server = $null
try {
  $url = $null
  for ($i = 0; $i -lt 60 -and -not $url; $i++) {
    Start-Sleep -Seconds 1
    try {
      $m = Select-String -Path $log -Pattern 'https://[a-z0-9-]+\.trycloudflare\.com' -ErrorAction Stop | Select-Object -First 1
      if ($m) { $url = $m.Matches[0].Value }
      $f = Select-String -Path $log -Pattern 'provisioning failed.*' -ErrorAction Stop | Select-Object -First 1
      if ($f) { Write-Host "Cloudflare refused the tunnel: $($f.Matches[0].Value)"; Write-Host 'A 429 means too many requests from this network. Wait a few minutes and try once more.'; break }
    } catch {}
  }
  if (-not $url) { Write-Host 'The tunnel did not start.'; Read-Host 'Press Enter to close'; exit 1 }

  # Invite links use the public address; 'cloudflare' makes the server read each guest's real address from
  # Cloudflare's own header (used for the per-person limits). Only safe because the server listens on 127.0.0.1.
  $env:PUBLIC_URL = $url
  $env:TRUST_PROXY = 'cloudflare'
  $server = Start-Process $node -ArgumentList 'server.js', '--screenmeet' -WorkingDirectory $root -WindowStyle Hidden -PassThru  # the marker lets stop.bat find it
  Start-Sleep -Seconds 2

  Write-Host ''
  Write-Host "Public address for your guests: $url"
  Write-Host 'Your browser opens on localhost (it always works, even if this PC has not learned the new address yet).'
  Write-Host 'Click "Copy invite link" in the meeting and send it only to the people you want to join.'
  Write-Host ''
  if (-not $NoBrowser) { Start-Process "http://localhost:$Port" }
  Read-Host 'Press Enter to stop the meeting server and close the tunnel'
}
finally {
  Stop-Process -Id $tunnel.Id -Force -ErrorAction SilentlyContinue
  if ($server) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
}
