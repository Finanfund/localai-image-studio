param([switch]$Offline)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
if (-not $env:JAVA_HOME -or -not $env:ANDROID_HOME) {
    throw 'Set JAVA_HOME and ANDROID_HOME as described in BUILD.md.'
}
if (-not (Get-Command gradle.bat -CommandType Application -ErrorAction SilentlyContinue)) {
    throw 'Put Gradle 8.14.8 on PATH. See BUILD.md.'
}
$env:JAVA_TOOL_OPTIONS += ' -XX:ActiveProcessorCount=2 -XX:+UseSerialGC'
$env:GOMAXPROCS = '1'
$env:UV_THREADPOOL_SIZE = '1'
$options = @()
if ($Offline) { $options += '--offline' }
& gradle.bat -p $root --no-daemon --max-workers=1 --console=plain :app:assembleRelease @options
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Write-Host (Join-Path $root 'app\build\outputs\apk\release\app-release-unsigned.apk')
