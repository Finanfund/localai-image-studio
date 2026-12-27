@echo off
setlocal
pushd "%~dp0Web" || exit /b 1
if not exist ".venv\Scripts\python.exe" (
    echo First follow Web\SETUP.md to create the virtual environment.
    exit /b 1
)
if not exist "dist\index.html" (
    echo Build the desktop client first. See Web\SETUP.md.
    exit /b 1
)
".venv\Scripts\python.exe" -B -X utf8 server.py --standby --open-workspace %*
set "result=%ERRORLEVEL%"
popd
exit /b %result%
