# Run with Windows PowerShell 5.1 from the repository root.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
foreach ($file in Get-ChildItem (Join-Path $root 'scripts\*.ps1')) {
    $tokens = $null
    $errors = $null
    $null = [Management.Automation.Language.Parser]::ParseFile($file.FullName, [ref]$tokens, [ref]$errors)
    if ($errors) { throw ($errors | Out-String) }
}
. (Join-Path $root 'scripts\windows-common.ps1')
if (-not (Test-SamIPv4 '192.0.2.20') -or (Test-SamIPv4 '0127.0.0.1') -or (Test-SamIPv4 'https://example.org')) {
    throw 'IPv4 validation failed.'
}
$manifest = Get-SamManifest
if ($manifest.AppID -ne 'SamSucks01.samsucks') { throw 'Package identity changed.' }

$temp = Join-Path ([IO.Path]::GetTempPath()) ('SamSUCKS fixture ' + [guid]::NewGuid())
$env:SAM_TEST_LAUNCH = Join-Path $temp 'launched'
$sdk = Join-Path $temp 'Sample SDK'
$cli = Join-Path $sdk 'tools\ide\bin'
$null = New-Item -ItemType Directory -Path $cli -Force
try {
    Add-Type -OutputType ConsoleApplication -OutputAssembly (Join-Path $sdk 'tools\sdb.exe') -TypeDefinition @'
using System;
public class FakeSdb {
    public static void Main(string[] args) {
        if (args[0] == "devices") Console.WriteLine("192.0.2.20:26101\tdevice\tSamsungTV");
        if (args[0] == "-s") Console.WriteLine("platform_version:5.0");
    }
}
'@
    @'
@echo off
if "%1"=="security-profiles" (
  if "%2"=="list" if "%3"=="-n" (
    if "%~4"=="Generic SDK" echo distributor1 path: C:\sdk\tizen-distributor-signer.p12
    exit /b 0
  )
  if "%SAM_TEST_PROFILE_TABLE%"=="yes" (
    echo Loaded in 'C:\tizen-studio-data\profile\profiles.xml'.
    echo [Profile Name]      [Active]
    echo TV Profile          O
    echo Generic SDK         X
    exit /b 0
  )
  echo Loaded profiles
  echo =================
  echo Name
  echo =================
  echo TV Profile
  exit /b 0
)
if "%1"=="package" (
  if not "%~5"=="TV Profile" exit /b 4
  if not exist "%~9\samsucks.js" exit /b 3
  echo mocked widget>"%~7\SamSUCKS - Better Plex.wgt"
  exit /b 0
)
if "%1"=="install" (
  if not "%3"=="192.0.2.20:26101" exit /b 4
  if not exist "%~7\%5" exit /b 3
  if "%SAM_TEST_FAIL%"=="yes" (
    echo install error[118, -21], reason: failed
    exit /b 0
  )
  echo install completed
  exit /b 0
)
if "%1"=="run" (
  echo launched>"%SAM_TEST_LAUNCH%"
  echo successfully launched
  exit /b 0
)
exit /b 2
'@ | Set-Content -Encoding ASCII -LiteralPath (Join-Path $cli 'tizen.bat')
    $configPath = Join-Path $root '.env.windows.json'
    if (Test-Path -LiteralPath $configPath) { throw 'Run this test against a clean checkout without local setup.' }
    $deploy = Join-Path $root 'scripts\deploy.ps1'
    $ps = Join-Path $PSHOME 'powershell.exe'
    $env:SAM_TEST_FAIL = 'yes'
    $result = & $ps -NoProfile -ExecutionPolicy Bypass -File $deploy -Action Install -TvIP 192.0.2.20 -SdkPath $sdk -Profile 'TV Profile'
    if ($LASTEXITCODE -eq 0 -or (Test-Path $env:SAM_TEST_LAUNCH) -or ($result -join ' ') -notmatch 'did not confirm installation') {
        throw ('Expected a rejected Windows install with no launch. Exit {0}. Output: {1}' -f $LASTEXITCODE, ($result -join ' '))
    }
    $env:SAM_TEST_FAIL = ''
    $env:SAM_TEST_PROFILE_TABLE = 'yes'
    $listedProfiles = @(Get-SamProfiles (Find-SamSdk $sdk))
    if (($listedProfiles -join ',') -ne 'TV Profile') { throw 'Profile table parsing or Samsung distributor filtering failed.' }
    $result = & $ps -NoProfile -ExecutionPolicy Bypass -File $deploy -Action Update -TvIP 192.0.2.20 -SdkPath $sdk -Profile 'TV Profile'
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $env:SAM_TEST_LAUNCH)) { throw ($result | Out-String) }
    $menu = & cmd.exe /d /c ('echo 7|call "{0}"' -f (Join-Path $root 'install-windows.bat'))
    if ($LASTEXITCODE -ne 0 -or ($menu -join ' ') -notmatch 'First-Time Setup.*Run Diagnostics.*Select an option') {
        throw 'Batch menu did not display or exit as expected.'
    }
    Write-Host 'Windows deployment and batch menu tests passed.'
} finally {
    $env:SAM_TEST_PROFILE_TABLE = ''
    if ($configPath -and (Test-Path -LiteralPath $configPath) -and (Get-Content -Raw -LiteralPath $configPath).Contains('192.0.2.20')) {
        Remove-Item -LiteralPath $configPath
    }
    Remove-Item -LiteralPath $temp -Recurse -Force
    Remove-Item Env:\SAM_TEST_LAUNCH, Env:\SAM_TEST_FAIL -ErrorAction SilentlyContinue
}
