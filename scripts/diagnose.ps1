param([string]$TvIP, [string]$SdkPath)
. (Join-Path $PSScriptRoot 'windows-common.ps1')

function Test-SamPort($Address, $Port) {
    $socket = New-Object Net.Sockets.TcpClient
    try { return ($socket.ConnectAsync($Address, $Port).Wait(2000) -and $socket.Connected) }
    catch { return $false }
    finally { $socket.Dispose() }
}

try {
    $config = Get-SamConfig
    $preferred = if ($SdkPath) { $SdkPath } else { $config.Sdk }
    $sdk = Find-SamSdk $preferred
    $node = Get-SamNode
    Write-Host "Windows PowerShell $($PSVersionTable.PSVersion)"
    if ($node) { Write-Host "Node.js: $node" }
    else { Write-Host 'Node.js 20+ is missing from PATH.' }
    if ($sdk) {
        Write-Host "Tizen Studio: $($sdk.Root)"
        $cli = Invoke-SamTool $sdk.Cli @('version')
        Write-Host "Tizen CLI version command exit code: $($cli.ExitCode)"
        Write-Host "Certificate profiles visible to Tizen CLI: $(@(Get-SamProfiles $sdk).Count)"
    } else { Write-Host 'Tizen CLI or SDB is missing. Run First-Time Setup.' }
    Write-Host 'Local IPv4 addresses:'
    Get-LocalIPv4 | ForEach-Object { Write-Host "  $($_.InterfaceAlias): $($_.IPAddress)/$($_.PrefixLength)" }

    if ($TvIP) {
        if (-not (Test-SamIPv4 $TvIP)) { throw 'Enter a valid TV IPv4 address.' }
        $tv = ConvertTo-SamTV $null $TvIP
    } else { $tv = Select-SamTV $config.TvIP }
    Show-SamTV $tv
    Show-DeveloperMode $tv
    $http = Test-SamPort $tv.Address 8001
    $sdbPort = Test-SamPort $tv.Address $script:SdbPort
    Write-Host "Samsung discovery TCP 8001 reachable: $http"
    Write-Host "Developer Mode TCP $($script:SdbPort) reachable: $sdbPort"
    if ($sdk) {
        $serial = Connect-SamTV $sdk $tv
        Write-Host "SDB connected to $serial."
        Show-SamTV $tv
    }
    if (-not $sdk -or -not $node -or -not $sdbPort) { exit 1 }
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
