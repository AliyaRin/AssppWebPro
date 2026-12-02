#requires -Version 5.1
<#
  Generates a local CA and a server certificate for AssppWeb.

  Why: iOS refuses to install an app from an http:// manifest, and it rejects
  any https certificate it does not trust. This script creates a small local CA
  plus a server certificate whose SANs cover every LAN address of this machine,
  so the phone only needs to trust the CA once.

  Output (backend/certs):
    ca.crt / ca.key        local CA — ca.crt is served at /ca.crt for the phone
    server.crt / server.key  certificate the backend loads for HTTPS

  Re-run with -Force to regenerate. The CA itself is kept when it already
  exists, so a phone that trusts it stays trusted; only the server certificate
  is reissued (its SANs follow the current LAN addresses).

  The server certificate is deliberately valid for 397 days: iOS rejects TLS
  server certificates with a lifetime longer than 398 days, even when the
  issuing CA is trusted manually.
#>
[CmdletBinding()]
param(
  [switch]$Force
)

# Native tools write progress to stderr; keep going and check $LASTEXITCODE instead.
$ErrorActionPreference = 'Continue'
$backendDir = Split-Path $PSScriptRoot -Parent
$certDir = Join-Path $backendDir 'certs'

function Find-OpenSsl {
  $cmd = Get-Command openssl -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }

  $candidates = @(
    'C:\Program Files\Git\usr\bin\openssl.exe',
    'C:\Program Files\Git\mingw64\bin\openssl.exe',
    'C:\Program Files (x86)\Git\usr\bin\openssl.exe',
    'C:\Windows\System32\OpenSSH\openssl.exe'
  )
  foreach ($path in $candidates) {
    if (Test-Path $path) { return $path }
  }
  return $null
}

$openssl = Find-OpenSsl
if (-not $openssl) {
  Write-Host 'openssl was not found. Install Git for Windows (it bundles openssl) and re-run.' -ForegroundColor Red
  exit 1
}

if ((Test-Path (Join-Path $certDir 'server.crt')) -and -not $Force) {
  Write-Host "Certificates already exist in $certDir (use -Force to regenerate)." -ForegroundColor Yellow
  exit 0
}

New-Item -ItemType Directory -Force -Path $certDir | Out-Null

# Every IPv4 address of this machine goes into the SAN list: the phone might use
# a different adapter than the one we would pick as "primary".
$ips = @('127.0.0.1')
foreach ($address in [System.Net.NetworkInformation.NetworkInterface]::GetAllNetworkInterfaces()) {
  if ($address.OperationalStatus -ne 'Up') { continue }
  foreach ($info in $address.GetIPProperties().UnicastAddresses) {
    if ($info.Address.AddressFamily -ne [System.Net.Sockets.AddressFamily]::InterNetwork) { continue }
    $ip = $info.Address.ToString()
    if ($ip -notlike '169.254.*' -and $ips -notcontains $ip) { $ips += $ip }
  }
}

$primary = $ips | Where-Object { $_ -ne '127.0.0.1' } | Select-Object -First 1
if (-not $primary) { $primary = '127.0.0.1' }

$san = (@('DNS:localhost') + ($ips | ForEach-Object { "IP:$_" })) -join ','
Write-Host "Certificate SAN: $san" -ForegroundColor Cyan

$caKey = Join-Path $certDir 'ca.key'
$caCrt = Join-Path $certDir 'ca.crt'
$srvKey = Join-Path $certDir 'server.key'
$srvCsr = Join-Path $certDir 'server.csr'
$srvCrt = Join-Path $certDir 'server.crt'
$extFile = Join-Path $certDir 'server.ext'
$srlFile = Join-Path $certDir 'ca.srl'

# --- CA ---------------------------------------------------------------------
# Reuse an existing CA when regenerating: phones already trust it, and only the
# leaf certificate needs to be replaced.
if ($Force -and (Test-Path $caKey) -and (Test-Path $caCrt)) {
  Write-Host 'Reusing the existing CA (phones stay trusted); reissuing the server certificate.' -ForegroundColor Cyan
} else {
  & $openssl req -x509 -newkey rsa:2048 -sha256 -days 3650 -nodes `
    -keyout $caKey -out $caCrt `
    -subj '/CN=AssppWeb Local CA/O=AssppWeb' `
    -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' `
    -addext 'keyUsage=critical,keyCertSign,cRLSign' 2>$null
  if ($LASTEXITCODE -ne 0) { throw 'failed to create the CA certificate' }
}

# --- server key + CSR -------------------------------------------------------
& $openssl req -newkey rsa:2048 -nodes -keyout $srvKey -out $srvCsr -subj "/CN=$primary" 2>$null
if ($LASTEXITCODE -ne 0) { throw 'failed to create the server key' }

@"
basicConstraints=CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=$san
"@ | Set-Content -Path $extFile -Encoding ascii

& $openssl x509 -req -in $srvCsr -CA $caCrt -CAkey $caKey -CAcreateserial `
  -out $srvCrt -days 397 -sha256 -extfile $extFile 2>$null
if ($LASTEXITCODE -ne 0) { throw 'failed to sign the server certificate' }

Remove-Item $srvCsr, $extFile -Force -ErrorAction SilentlyContinue

# Trusting the CA on Windows too removes the browser warning on this machine.
try {
  certutil -user -addstore Root $caCrt | Out-Null
  Write-Host 'CA added to the Windows user trust store.' -ForegroundColor Green
} catch {
  Write-Host 'Could not add the CA to the Windows trust store; the browser will warn once.' -ForegroundColor Yellow
}

Write-Host ''
Write-Host 'Certificates created:' -ForegroundColor Green
Write-Host "  CA      $caCrt"
Write-Host "  Server  $srvCrt"
Write-Host ''
Write-Host 'On the iPhone:' -ForegroundColor Cyan
Write-Host "  1. Open http://${primary}:8081/ca in Safari (plain http, no trust needed yet)"
Write-Host '  2. Tap the download link, then Settings -> (downloaded profile) -> Install'
Write-Host '  3. Settings -> General -> About -> Certificate Trust Settings -> enable full trust for "AssppWeb Local CA"'
Write-Host "  4. Open https://${primary}:8080"
Write-Host ''
Write-Host 'Restart the backend afterwards so it picks up the certificate.'
