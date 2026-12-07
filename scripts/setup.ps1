param([switch]$ConnectOnly, [string]$SdkPath)
. (Join-Path $PSScriptRoot 'windows-common.ps1')

try {
    $config = Get-SamConfig
    $preferred = if ($SdkPath) { $SdkPath } else { $config.Sdk }
    $sdk = Find-SamSdk $preferred
    if (-not $sdk) {
        Write-Host 'Install Tizen Studio for Windows from the official Samsung TV SDK guide.'
        Write-Host 'Use a folder you can write to, such as C:\Users\YourName\tizen-studio.'
        Write-Host 'In Package Manager install Web CLI, Samsung TV Extensions and Samsung Certificate Extension.'
        $open = Read-Host 'Open the official Samsung TV SDK guide? [Y/n]'
        if ($open -notmatch '^n') { Start-Process 'https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/installing-tv-sdk.html' }
        $entered = Read-Host 'After installation, enter the SDK folder, or press Enter to check the default locations'
        $sdk = Find-SamSdk $entered
        if (-not $sdk) { throw 'Tizen CLI and SDB were not found. Install Web CLI in Package Manager and run setup again.' }
    }
    $config.Sdk = $sdk.Root
    Save-SamConfig $config
    Write-Host "Tizen Studio: $($sdk.Root)"

    if (-not $ConnectOnly) {
        Write-Host 'Required in Tizen Package Manager: Web CLI, Samsung TV Extensions, and Samsung Certificate Extension.'
        $open = Read-Host 'Open Package Manager if you need to install or check extensions? [y/N]'
        if ($open -match '^y') {
            if ($sdk.Packages -and $sdk.Packages -notlike '*-cli.exe') { Start-Process -FilePath $sdk.Packages }
            else { Write-Host 'Open Tizen Studio > Package Manager from the Windows Start menu.' }
            $null = Read-Host 'Press Enter once the required packages are installed'
        }
        if (-not (Get-SamNode)) {
            Write-Host 'Install the Windows LTS version of Node.js for building SamSUCKS.'
            $open = Read-Host 'Open the official Node.js download page? [Y/n]'
            if ($open -notmatch '^n') { Start-Process 'https://nodejs.org/en/download' }
            Write-Host 'After installing Node.js, close this installer and open it again before installing SamSUCKS.'
        }
    }

    $tv = Select-SamTV $config.TvIP -Discover
    Show-SamTV $tv
    $config.TvIP = $tv.Address
    Save-SamConfig $config
    $serial = Connect-SamTV $sdk $tv
    Write-Host "Connected through SDB to $serial."
    Show-SamTV $tv
    if ($ConnectOnly) { exit 0 }

    Show-SamsungCertificateHelp
    if (-not @(Get-SamProfiles $sdk).Count -and $sdk.Studio) {
        $open = Read-Host 'Open Tizen Studio to set up the certificate now? [Y/n]'
        if ($open -notmatch '^n') {
            Start-Process -FilePath $sdk.Studio
            $null = Read-Host 'Press Enter when the Samsung TV profile is saved'
        }
    }
    $config.Profile = Select-SamProfile $sdk $config.Profile -Choose
    Save-SamConfig $config
    Write-Host 'Setup complete. Choose Install SamSUCKS from the installer menu.'
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
