param(
    [ValidateSet('Install', 'Update', 'Uninstall', 'Build')][string]$Action = 'Install',
    [string]$TvIP,
    [string]$SdkPath,
    [string]$Profile,
    [switch]$NoRun
)
. (Join-Path $PSScriptRoot 'windows-common.ps1')

try {
    if ($Action -ne 'Uninstall') {
        $node = Get-SamNode
        if (-not $node) { throw 'Node.js 20 or newer is required. Use First-Time Setup and reopen the installer after installing Node.js.' }
        Push-Location -LiteralPath $script:ProjectRoot
        try {
            if (-not (Test-Path -LiteralPath 'node_modules\esbuild\package.json')) {
                Write-Host 'Installing the local JavaScript build tools...'
                $npm = Get-Command npm.cmd -CommandType Application -ErrorAction SilentlyContinue
                if (-not $npm) { throw 'npm was not found. Reinstall the official Node.js LTS distribution.' }
                $result = Invoke-SamTool $npm.Source @('ci', '--no-audit', '--no-fund')
                if ($result.ExitCode -ne 0) { throw 'Could not install the build tools. Check your internet connection and npm access.' }
            }
            $result = Invoke-SamTool $node @('scripts/build.mjs')
            if ($result.ExitCode -ne 0) { throw 'The JavaScript build failed. Extract a fresh copy of the repository and retry.' }
            Write-Host 'Built the Chromium 63-compatible application in build\app.'
        } finally { Pop-Location }
        if ($Action -eq 'Build') { exit 0 }
    }

    $config = Get-SamConfig
    $preferred = if ($SdkPath) { $SdkPath } else { $config.Sdk }
    $sdk = Find-SamSdk $preferred
    if (-not $sdk) { throw 'Tizen Studio CLI and SDB were not found. Run First-Time Setup.' }

    if ($TvIP) {
        if (-not (Test-SamIPv4 $TvIP)) { throw 'Enter a valid TV IPv4 address.' }
        $tv = ConvertTo-SamTV $null $TvIP
    } else { $tv = Select-SamTV $config.TvIP }
    $serial = Connect-SamTV $sdk $tv
    Show-SamTV $tv
    $manifest = Get-SamManifest

    if ($Action -eq 'Uninstall') {
        if ((Read-Host 'This can delete the Plex login and settings stored on this TV. Type UNINSTALL to continue') -cne 'UNINSTALL') {
            Write-Host 'Uninstall cancelled.'
            exit 0
        }
        $result = Invoke-SamTool $sdk.Cli @('uninstall', '-s', $serial, '-p', $manifest.AppID)
        Assert-SamResult $result '\b(uninstall completed|successfully uninstalled)\b' 'The TV did not confirm removal. Check that SamSUCKS is installed and the TV remains connected.'
        Write-Host 'SamSUCKS uninstalled.'
        exit 0
    }

    if ($Profile) {
        if (@(Get-SamProfiles $sdk) -notcontains $Profile) { throw 'That certificate profile was not found. Check the profile name in Tizen Studio.' }
    } else { $Profile = Select-SamProfile $sdk $config.Profile }
    if ($Action -eq 'Update') {
        Write-Host 'Installing over the existing app. Use the same Samsung author certificate to retain its data.'
    }
    $build = Join-Path $script:ProjectRoot 'build'
    $output = Join-Path $build ([guid]::NewGuid().ToString('N'))
    $null = New-Item -Path $output -ItemType Directory
    try {
        $result = Invoke-SamTool $sdk.Cli @('package', '-t', 'wgt', '-s', $Profile, '-o', $output, '--', (Join-Path $build 'app'))
        Assert-SamResult $result '' 'Could not sign the widget. Check Web CLI and the selected Samsung TV profile in Tizen Studio.'
        $packages = @(Get-ChildItem -LiteralPath $output -Filter '*.wgt' -File)
        if ($packages.Count -ne 1) { throw 'Tizen Studio did not produce exactly one signed widget.' }
        $name = 'samsucks.wgt'
        if ($packages[0].Name -ne $name) { Rename-Item -LiteralPath $packages[0].FullName -NewName $name }
        Copy-Item -LiteralPath (Join-Path $output $name) -Destination (Join-Path $build $name) -Force

        Write-Host "Installing SamSUCKS $($manifest.Version) on $serial..."
        $result = Invoke-SamTool $sdk.Cli @('install', '-s', $serial, '-n', $name, '--', $output)
        Assert-SamResult $result '\b(install completed|successfully installed)\b' 'The TV did not confirm installation. Check Developer Mode, Permit to install applications, the TV DUID, and the Samsung author certificate for updates.'
        $config.TvIP = $tv.Address
        $config.Sdk = $sdk.Root
        $config.Profile = $Profile
        Save-SamConfig $config
        Write-Host "Installation confirmed. Package saved as build\$name."
        if (-not $NoRun) {
            $result = Invoke-SamTool $sdk.Cli @('run', '-s', $serial, '-p', $manifest.AppID)
            Assert-SamResult $result '\b(successfully launched|launch completed)\b' 'SamSUCKS was installed, but launch was not confirmed. Open it from Home > Apps on the TV.'
            Write-Host 'SamSUCKS launched. Scan the QR code or enter the code at plex.tv/link to sign in.'
        }
    } finally { Remove-Item -LiteralPath $output -Recurse -Force }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
