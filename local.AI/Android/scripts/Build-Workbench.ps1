param(
    [Parameter(Mandatory = $true)]
    [string]$OutputDirectory
)

$ErrorActionPreference = 'Stop'
$androidRoot = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..')).ProviderPath
$webRoot = Join-Path (Split-Path -Parent $androidRoot) 'Web'
$nativeMaskSource = Join-Path (Split-Path -Parent (Split-Path -Parent $androidRoot)) 'ComfyUI\app\custom_nodes\LocalAI-CreativeTools\web'
$workbenchSource = Join-Path $androidRoot 'workbench\src'
$buildRoot = Join-Path $androidRoot 'build'
$outputPath = [IO.Path]::GetFullPath($OutputDirectory)
$nodeModules = Join-Path $webRoot 'node_modules'
$vite = Join-Path $nodeModules 'vite\bin\vite.js'

if (-not $outputPath.StartsWith("$buildRoot\", [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The Android workbench output must be a subdirectory of Android\build.'
}

$directory = $outputPath
while ($directory -ne $androidRoot) {
    if (Test-Path -LiteralPath $directory) {
        $item = Get-Item -LiteralPath $directory -Force
        if (-not $item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Invalid Android workbench build directory: $directory"
        }
    }
    $directory = Split-Path -Parent $directory
}

if (-not (Get-Command node -CommandType Application -ErrorAction SilentlyContinue) -or
    -not (Test-Path -LiteralPath $vite -PathType Leaf)) {
    throw 'Android frontend builds require Node and the installed Web\node_modules dependencies.'
}
if (-not (Test-Path -LiteralPath $workbenchSource -PathType Container)) {
    throw 'The Android workbench source directory is missing.'
}

$stage = Join-Path $buildRoot ('workbench-stage-' + [Guid]::NewGuid().ToString('N'))
$dependencies = Join-Path $stage 'node_modules'
[void](New-Item -ItemType Directory -Path $stage -Force)
try {
    foreach ($name in @('index.html', 'package.json', 'package-lock.json', 'vite.config.js', 'src', 'public')) {
        $source = Join-Path $webRoot $name
        if ($name -eq 'public' -and -not (Test-Path -LiteralPath $source)) {
            continue
        }
        Copy-Item -LiteralPath $source -Destination $stage -Recurse
    }
    # Keep the shared request implementation available to the Android route adapter.
    Copy-Item -LiteralPath (Join-Path $webRoot 'src\api.js') -Destination (Join-Path $stage 'src\sharedApi.js')
    Get-ChildItem -LiteralPath $workbenchSource -Force |
        Copy-Item -Destination (Join-Path $stage 'src') -Recurse -Force

    [void](New-Item -ItemType Junction -Path $dependencies -Target $nodeModules)
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'touch-hover.mjs') -Destination $stage
    @'
import webConfig from "./vite.config.js";
import touchHover from "./touch-hover.mjs";

export default {
    ...webConfig,
    cacheDir: ".vite-cache",
    css: { ...webConfig.css, postcss: { plugins: [touchHover] } }
};
'@ | Set-Content -LiteralPath (Join-Path $stage 'vite.android.mjs') -Encoding Ascii

    Push-Location -LiteralPath $stage
    $previousMaskSource = $env:LOCALAI_COMFY_MASK_DIR
    try {
        $env:LOCALAI_COMFY_MASK_DIR = $nativeMaskSource
        # The runner avoids Vite writing bundled config files into the shared dependency directory.
        & node $vite build --config vite.android.mjs --configLoader runner --outDir $outputPath --emptyOutDir
        if ($LASTEXITCODE -ne 0) {
            throw "Android workbench build failed with exit code $LASTEXITCODE."
        }
    }
    finally {
        $env:LOCALAI_COMFY_MASK_DIR = $previousMaskSource
        Pop-Location
    }
}
finally {
    if (Test-Path -LiteralPath $dependencies) {
        # Delete only the junction before recursing through the temporary stage directory.
        [IO.Directory]::Delete($dependencies)
    }
    $resolvedStage = (Resolve-Path -LiteralPath $stage).ProviderPath
    if ($resolvedStage -eq $stage -and $resolvedStage.StartsWith("$buildRoot\workbench-stage-")) {
        Remove-Item -LiteralPath $resolvedStage -Recurse -Force
    }
}
