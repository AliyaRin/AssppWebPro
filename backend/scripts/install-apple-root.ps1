# Installs Apple's public root CA into the current user's trust store.
#
# Why: Apple authentication is rooted at "Apple Root CA". Windows does not ship
# it, and ipatool's fallback download from www.apple.com/appleca returns 403,
# which aborts login before any credential is sent. Trusting the root locally
# makes the TLS chain validate without that download.
#
# Safe to re-run: certutil reports "already exists" and exits 0.

$ErrorActionPreference = 'Stop'

$certPath = Join-Path $PSScriptRoot '..\bin\apple-root-ca.cer' | Resolve-Path
$expected = '611E5B662C593A08FF58D14AE22452D198DF6C60'

$cert = [System.Security.Cryptography.X509Certificates.X509Certificate2]::new($certPath.Path)
$actual = $cert.Thumbprint

if ($actual -ne $expected) {
  throw "Certificate thumbprint mismatch: got $actual, expected $expected"
}

Write-Host "Installing Apple Root CA ($actual) into CurrentUser\Root ..."
certutil -user -addstore Root $certPath.Path | Out-Null

$installed = certutil -user -store Root | Select-String -SimpleMatch $actual
if (-not $installed) {
  throw 'Apple Root CA is still missing from the trust store'
}

Write-Host 'Apple Root CA is trusted. Restart the backend so ipatool picks it up.'
