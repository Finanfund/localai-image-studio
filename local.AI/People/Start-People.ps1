param(
    [string]$Python = 'python',
    [switch]$Originals,
    [switch]$MonitorOnly
)
$ErrorActionPreference = 'Stop'
if ($env:LOCALAI_PEOPLE_ENABLE -ne '1' -or -not $env:LOCALAI_PEOPLE_STATE) {
    throw 'Disabled. Read People/SETUP.md and explicitly configure an absolute private state directory.'
}
$script = if ($MonitorOnly) { 'monitor.py' } else { 'guard.py' }
$arguments = @('-B', '-X', 'utf8', (Join-Path $PSScriptRoot $script))
if ($Originals) { $arguments += '--originals' }
# Stay attached to this terminal; no hidden guard or extra console on launch.
& $Python @arguments
exit $LASTEXITCODE
