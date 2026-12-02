#requires -Version 5.1
<#
  AssppWeb one-click launcher (Windows).

  What it does
    1. Verifies Node.js and the ipatool binary.
    2. Makes sure Apple's root CA is trusted (ipatool cannot sign in without it).
    3. Picks up the system proxy so ipatool can reach gsa.apple.com.
    4. Builds backend/frontend when needed, then serves everything on one port.
    5. Opens the browser once the server answers.

  Usage
    start.bat                      normal start (double-click friendly)
    start.bat -Port 9000           use another port
    start.bat -Rebuild             force a fresh build
    start.bat -Proxy http://127.0.0.1:7890   override the detected proxy
    start.bat -NoBrowser           do not open a browser window
#>
[CmdletBinding()]
param(
  [int]$Port = 8080,
  [switch]$Rebuild,
  [switch]$NoBrowser,
  [switch]$SkipCertificateInstall,
  [string]$Proxy = '',
  # Absolute URL used in install manifests / QR codes, e.g. a tunnel address.
  [string]$PublicBaseUrl = ''
)

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot
$backendDir = Join-Path $root 'backend'
$frontendDir = Join-Path $root 'frontend'
$publicDir = Join-Path $backendDir 'public'
$serverLog = Join-Path $root "server-$Port.log"

function Say($message) { Write-Host "[asspp] $message" -ForegroundColor Cyan }
function Warn($message) { Write-Host "[asspp] $message" -ForegroundColor Yellow }
function Stop-WithError($message) {
  Write-Host "[asspp] ERROR: $message" -ForegroundColor Red
  exit 1
}

# --- 1. prerequisites -------------------------------------------------------
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) { Stop-WithError 'Node.js not found. Install it from https://nodejs.org (v20 or newer).' }

$major = [int]((& node -v).TrimStart('v').Split('.')[0])
if ($major -lt 20) { Stop-WithError "Node.js $major is too old; v20 or newer is required." }

if (-not (Test-Path (Join-Path $backendDir 'node_modules'))) {
  Say 'Installing backend dependencies...'
  & npm --prefix $backendDir install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Stop-WithError 'backend npm install failed' }
}

if (-not (Test-Path (Join-Path $frontendDir 'node_modules'))) {
  Say 'Installing frontend dependencies...'
  & npm --prefix $frontendDir install --no-audit --no-fund
  if ($LASTEXITCODE -ne 0) { Stop-WithError 'frontend npm install failed' }
}

$ipatool = Join-Path $backendDir 'bin\ipatool.exe'
if (-not (Test-Path $ipatool)) {
  Warn 'ipatool.exe is missing: only the browser-only mode will work.'
  Warn "Download it from https://github.com/majd/ipatool/releases and save it as backend\bin\ipatool.exe"
}

# --- 2. Apple root CA ------------------------------------------------------
$appleRootThumbprint = '611E5B662C593A08FF58D14AE22452D198DF6C60'
if (Test-Path $ipatool) {
  $trusted = $false
  try {
    $store = (& certutil -user -store Root) -join "`n"
    $trusted = $store.Replace(':', '').Replace(' ', '').ToUpper().Contains($appleRootThumbprint)
  } catch {
    $trusted = $false
  }

  if (-not $trusted) {
    if ($SkipCertificateInstall) {
      Warn 'Apple Root CA is not trusted. Sign-in will fail until it is installed.'
    } else {
      Say 'Trusting Apple Root CA (required to reach Apple during sign-in)...'
      $installer = Join-Path $backendDir 'scripts\install-apple-root.ps1'
      if (Test-Path $installer) {
        & powershell -NoProfile -ExecutionPolicy Bypass -File $installer | Out-Null
        if ($LASTEXITCODE -ne 0) { Warn 'Certificate install failed; run backend\scripts\install-apple-root.ps1 manually.' }
        else { Say 'Apple Root CA trusted.' }
      } else {
        Warn "Installer not found: $installer"
      }
    }
  }
}

# --- 3. proxy --------------------------------------------------------------
if (-not $Proxy) {
  try {
    $settings = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings'
    if ($settings.ProxyEnable -eq 1 -and $settings.ProxyServer) {
      $candidate = $settings.ProxyServer
      if ($candidate -notmatch '^[a-z]+://') { $candidate = "http://$candidate" }
      # "host:port" entries may be per-protocol (http=...;https=...)
      if ($candidate -match 'https?=([^;]+)') { $candidate = "http://$($Matches[1])" }
      $Proxy = $candidate
    }
  } catch {
    $Proxy = ''
  }
}

if ($Proxy) {
  Say "Using proxy $Proxy"
  $env:HTTPS_PROXY = $Proxy
  $env:HTTP_PROXY = $Proxy
  $env:https_proxy = $Proxy
  $env:http_proxy = $Proxy
} else {
  Warn 'No system proxy detected. If Apple endpoints time out, pass -Proxy http://127.0.0.1:7890'
}

# --- 4. build --------------------------------------------------------------
$entry = Join-Path $backendDir 'dist\index.js'
$needsBuild = $Rebuild -or -not (Test-Path $entry) -or -not (Test-Path (Join-Path $publicDir 'index.html'))

if ($needsBuild) {
  Say 'Building backend...'
  & npm --prefix $backendDir run build
  if ($LASTEXITCODE -ne 0) { Stop-WithError 'backend build failed' }

  Say 'Building frontend...'
  & npm --prefix $frontendDir run build
  if ($LASTEXITCODE -ne 0) { Stop-WithError 'frontend build failed' }

  Say 'Publishing frontend into backend/public...'
  if (Test-Path $publicDir) { Remove-Item $publicDir -Recurse -Force }
  Copy-Item (Join-Path $frontendDir 'dist') $publicDir -Recurse
}

# --- 5. run ----------------------------------------------------------------
# iOS installs need an https manifest; generate the local certificate once.
$certFile = Join-Path $backendDir 'certs\server.crt'
if (-not (Test-Path $certFile) -and -not $PublicBaseUrl) {
  $maker = Join-Path $backendDir 'scripts\make-local-cert.ps1'
  if (Test-Path $maker) {
    Say 'Generating a local TLS certificate (needed to install from an iPhone)...'
    & powershell -NoProfile -ExecutionPolicy Bypass -File $maker | Out-Null
  }
}
$scheme = if (Test-Path $certFile) { 'https' } else { 'http' }
$url = "${scheme}://localhost:$Port"

# A second launch used to crash with `node:events:505` because only the main
# port was checked while the certificate bootstrap port was already taken.
# The health probe is authoritative: Get-NetTCPConnection misses listeners in
# some environments (VPN/AV network filters), the HTTP answer never lies.
function Test-AssppWeb([string]$target) {
  if (-not (Get-Command curl.exe -ErrorAction SilentlyContinue)) { return $false }
  for ($attempt = 0; $attempt -lt 3; $attempt++) {
    # --noproxy is required: the launcher exports HTTPS_PROXY a few lines above,
    # and routing a localhost health check through the tunnel always fails.
    $code = (& curl.exe -sk --noproxy '*' -m 3 -o NUL -w '%{http_code}' "$target/api/auth/method") 2>$null
    if ("$code".Trim() -eq '200') { return $true }
    Start-Sleep -Milliseconds 700
  }
  return $false
}

if (Test-AssppWeb $url) {
  Say "AssppWeb is already running on $url"
  if (-not $NoBrowser) { Start-Process $url }
  exit 0
}

$listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($listening) {
  $owners = ($listening | Select-Object -ExpandProperty OwningProcess -Unique) -join ', '
  Stop-WithError "Port $Port is already in use (PID $owners). Stop that process or pass -Port <other>."
}

if ($scheme -eq 'https') {
  $bootstrapBusy = Get-NetTCPConnection -LocalPort ($Port + 1) -State Listen -ErrorAction SilentlyContinue
  if ($bootstrapBusy) {
    Warn "Port $($Port + 1) is busy: the HTTP certificate bootstrap will be disabled (the server keeps running)."
  }
}

# Windows Firewall blocks inbound traffic on "Public" networks, which is how a
# phone hotspot / campus Wi-Fi is usually classified. Without an allow rule the
# phone simply times out, so try to create one per port (needs elevation).
$firewallPorts = @($Port)
if ($scheme -eq 'https') { $firewallPorts += ($Port + 1) }
foreach ($fwPort in $firewallPorts) {
  $ruleName = "AssppWeb TCP $fwPort"
  if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) { continue }
  try {
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP `
      -LocalPort $fwPort -RemoteAddress LocalSubnet -Profile Any `
      -Description 'AssppWeb LAN access for phone installs' -ErrorAction Stop | Out-Null
    Say "Firewall: allowed inbound TCP $fwPort from the local network"
  } catch {
    Warn "Could not add a firewall rule for TCP $fwPort (needs administrator)."
    Warn "Phones will time out until you run this in an elevated PowerShell:"
    Warn "  New-NetFirewallRule -DisplayName '$ruleName' -Direction Inbound -Action Allow -Protocol TCP -LocalPort $fwPort -RemoteAddress LocalSubnet -Profile Any"
  }
}

$env:PORT = "$Port"
if ($PublicBaseUrl) {
  $env:PUBLIC_BASE_URL = $PublicBaseUrl.TrimEnd('/')
  Say "Install links will use $($env:PUBLIC_BASE_URL)"
}

Say "Starting AssppWeb on $url (log: server-$Port.log)"

if (-not $NoBrowser) {
  # curl instead of Invoke-WebRequest: the latter honours the proxy exported
  # above and would never see a localhost-only server.
  $opener = Start-Job -ScriptBlock {
    param($target)
    for ($i = 0; $i -lt 60; $i++) {
      $code = (& curl.exe -sk --noproxy '*' -m 2 -o NUL -w '%{http_code}' "$target/api/auth/method") 2>$null
      if ("$code".Trim() -eq '200') {
        Start-Process $target
        break
      }
      Start-Sleep -Milliseconds 500
    }
  } -ArgumentList $url
}

# Node reports problems on stderr, and with $ErrorActionPreference='Stop' a
# single stderr line aborts the launcher as NativeCommandError — that is what
# turned a busy port into an opaque failure. Relax it for this block only.
$previousEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
$utf8 = New-Object System.Text.UTF8Encoding($false)
"[asspp] --- launcher run $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ---`r`n" |
  ForEach-Object { [System.IO.File]::AppendAllText($serverLog, $_, $utf8) }

Push-Location $backendDir
try {
  # Tee-Object in PowerShell 5.1 writes UTF-16, which makes the log unreadable
  # to grep/tail. Echo to the console and append UTF-8 manually instead.
  & node (Join-Path $backendDir 'dist\index.js') 2>&1 | ForEach-Object {
    $line = [string]$_
    Write-Host $line
    [System.IO.File]::AppendAllText($serverLog, "$line`r`n", $utf8)
  }
} finally {
  Pop-Location
  $ErrorActionPreference = $previousEap
  if ($opener) { Remove-Job $opener -Force -ErrorAction SilentlyContinue }
}
