$cli = Join-Path $PSScriptRoot '..\cli.mjs'
$bootstrap = Join-Path $PSScriptRoot '..\bootstrap.mjs'
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error '需要 Node.js >=20；安装后重新运行：https://nodejs.org/'
  exit 2
}
node $bootstrap --ensure --quiet --no-rpc
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
node $cli @args
