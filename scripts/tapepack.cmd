@echo off
where node >nul 2>nul
if errorlevel 1 (
  echo 需要 Node.js ^>=20；安装后重新运行：https://nodejs.org/ 1>&2
  exit /b 2
)
node "%~dp0..\bootstrap.mjs" --ensure --quiet --no-rpc
if errorlevel 1 exit /b %errorlevel%
node "%~dp0..\cli.mjs" %*
