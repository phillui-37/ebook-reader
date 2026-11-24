$ErrorActionPreference = "Stop"

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$releaseExe = Join-Path $repoRoot "src-tauri\target\release\yean-reader.exe"
$artifactDir = Join-Path $repoRoot "artifacts"
$stageDir = Join-Path $artifactDir "yean-reader-win-x64-portable"
$zipPath = Join-Path $artifactDir "yean-reader-win-x64-portable.zip"

if (-not (Test-Path -LiteralPath $releaseExe -PathType Leaf)) {
    throw "Release executable not found: $releaseExe"
}

New-Item -ItemType Directory -Path $artifactDir -Force | Out-Null
if (Test-Path -LiteralPath $stageDir) {
    Remove-Item -LiteralPath $stageDir -Recurse -Force
}
New-Item -ItemType Directory -Path $stageDir | Out-Null
Copy-Item -LiteralPath $releaseExe -Destination $stageDir
New-Item -ItemType File -Path (Join-Path $stageDir "portable.marker") | Out-Null
New-Item -ItemType Directory -Path (Join-Path $stageDir "site-profiles") | Out-Null
Copy-Item -Path (Join-Path $repoRoot "site-profiles\*.json") -Destination (Join-Path $stageDir "site-profiles")

@'
Yean Reader portable edition

Run yean-reader.exe. The portable data directory and external WebView profile are stored beside this file.
Site profiles are included in site-profiles/.
'@ | Set-Content -LiteralPath (Join-Path $stageDir "README-portable.txt") -Encoding utf8

if (Test-Path -LiteralPath $zipPath) {
    Remove-Item -LiteralPath $zipPath -Force
}
Compress-Archive -Path (Join-Path $stageDir "*") -DestinationPath $zipPath -CompressionLevel Optimal
Remove-Item -LiteralPath $stageDir -Recurse -Force
Write-Output $zipPath
