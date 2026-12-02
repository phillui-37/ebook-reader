$ErrorActionPreference = "Stop"
$portableArgs = foreach ($arg in $args) {
    switch ($arg) {
        "-Arch" { "--arch" }
        "-TargetDir" { "--target-dir" }
        default { $arg }
    }
}
& node (Join-Path $PSScriptRoot "package-win-portable.mjs") @portableArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
