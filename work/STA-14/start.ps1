param(
  [int]$Port = 3210
)
$ErrorActionPreference = 'Stop'
$env:PORT = "$Port"
node (Join-Path $PSScriptRoot 'server.mjs') --port $Port
