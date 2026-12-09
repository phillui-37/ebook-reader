param(
    [ValidateSet("x64", "arm64")]
    [string]$Arch = "x64",

    [ValidateSet("all", "msi", "portable", "none")]
    [string]$Bundle = "all",

    [switch]$DevChecks,
    [switch]$NoDevChecks,
    [string]$TargetDir,
    [switch]$Ci
)

$ErrorActionPreference = "Stop"

if ($DevChecks -and $NoDevChecks) {
    throw "Cannot specify both -DevChecks and -NoDevChecks."
}

$buildArgs = @("--arch", $Arch, "--bundle", $Bundle)
if ($DevChecks) { $buildArgs += "--dev-checks" }
if ($NoDevChecks) { $buildArgs += "--no-dev-checks" }
if ($TargetDir) { $buildArgs += @("--target-dir", $TargetDir) }
if ($Ci) { $buildArgs += "--ci" }

& node (Join-Path $PSScriptRoot "build-win.mjs") @buildArgs
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
