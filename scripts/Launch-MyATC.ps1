$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$Port = if ($env:MYATC_PORT) { $env:MYATC_PORT } else { 8787 }
$Url = "http://127.0.0.1:$Port/myatc.html"
$HealthUrl = "http://127.0.0.1:$Port/api/health"
$ServerScript = Join-Path $Root "server\myatc-server.mjs"
$DistHtml = Join-Path $Root "dist\myatc.html"

if (-not (Test-Path $DistHtml)) {
  Write-Host "Building MyATC..."
  Push-Location $Root
  npm run build
  Pop-Location
}

function Test-MyAtcServer {
  try {
    $response = Invoke-WebRequest -Uri $HealthUrl -Method GET -TimeoutSec 2 -UseBasicParsing
    return $response.StatusCode -eq 200
  } catch {
    return $false
  }
}

if (-not (Test-MyAtcServer)) {
  Write-Host "Starting MyATC local server on port $Port..."
  Start-Process `
    -FilePath "node" `
    -ArgumentList "`"$ServerScript`"" `
    -WorkingDirectory $Root `
    -WindowStyle Hidden

  $attempts = 0
  while (-not (Test-MyAtcServer) -and $attempts -lt 30) {
    Start-Sleep -Milliseconds 200
    $attempts++
  }

  if (-not (Test-MyAtcServer)) {
    Write-Error "MyATC server did not start. Check that Node.js is installed."
  }
}

Write-Host "Opening $Url"
Start-Process $Url
