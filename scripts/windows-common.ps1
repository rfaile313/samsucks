# Windows PowerShell 5.1 and PowerShell 7.
$ErrorActionPreference = 'Stop'
$script:ProjectRoot = Split-Path -Parent $PSScriptRoot
$script:ConfigPath = Join-Path $script:ProjectRoot '.env.windows.json'
$script:SdbPort = 26101

function Get-SamConfig {
    $config = @{ Sdk = ''; TvIP = ''; Profile = '' }
    if (Test-Path -LiteralPath $script:ConfigPath) {
        $saved = Get-Content -Raw -LiteralPath $script:ConfigPath | ConvertFrom-Json
        foreach ($key in @('Sdk', 'TvIP', 'Profile')) {
            if ($saved.$key -is [string]) { $config[$key] = $saved.$key }
        }
    }
    return $config
}

function Save-SamConfig($Config) {
    $Config | ConvertTo-Json | Set-Content -LiteralPath $script:ConfigPath -Encoding UTF8
}

function Find-SdkFile($Root, [string[]]$Candidates) {
    foreach ($candidate in $Candidates) {
        $file = Join-Path $Root $candidate
        if (Test-Path -LiteralPath $file -PathType Leaf) { return $file }
    }
}

function Find-SamSdk($Preferred) {
    $candidates = @($Preferred, $env:TIZEN_STUDIO, (Join-Path $env:USERPROFILE 'tizen-studio'),
        (Join-Path $env:SystemDrive 'tizen-studio'))
    foreach ($parent in @($env:LOCALAPPDATA, $env:ProgramFiles, [Environment]::GetFolderPath('ProgramFilesX86'))) {
        if ($parent) { $candidates += Join-Path $parent 'tizen-studio' }
    }
    foreach ($name in @('tizen.bat', 'sdb.exe')) {
        $command = Get-Command $name -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($command) {
            $relative = if ($name -eq 'sdb.exe') { '..' } else { '..\..\..' }
            $candidates += [IO.Path]::GetFullPath((Join-Path (Split-Path -Parent $command.Source) $relative))
        }
    }

    foreach ($candidate in ($candidates | Where-Object { $_ } | Select-Object -Unique)) {
        $root = [Environment]::ExpandEnvironmentVariables($candidate.Trim('"'))
        $sdb = Find-SdkFile $root @('tools\sdb.exe')
        $cli = Find-SdkFile $root @('tools\ide\bin\tizen.bat', 'tools\ide\bin\tizen.exe')
        if ($sdb -and $cli) {
            return @{
                Root = (Get-Item -LiteralPath $root).FullName
                Sdb = $sdb
                Cli = $cli
                Packages = Find-SdkFile $root @('package-manager\package-manager.exe', 'package-manager\package-manager.bat', 'package-manager\package-manager-cli.exe')
                Studio = Find-SdkFile $root @('ide\TizenStudio.exe', 'ide\eclipse.exe')
            }
        }
    }
}

# SDK tools sometimes print errors while returning exit code 0. Capture output
# for checks and avoid echoing raw SDK logs or certificate details to the console.
function Invoke-SamTool($File, [string[]]$Arguments) {
    $ErrorActionPreference = 'Continue'
    $PSNativeCommandUseErrorActionPreference = $false
    $previousExitCode = $global:LASTEXITCODE
    $global:LASTEXITCODE = -1
    try {
        $output = & $File @Arguments 2>&1
        return @{ ExitCode = $global:LASTEXITCODE; Text = ($output | Out-String) }
    } finally { $global:LASTEXITCODE = $previousExitCode }
}

function Assert-SamResult($Result, $SuccessPattern, $FailureMessage) {
    if ($Result.ExitCode -ne 0 -or $Result.Text -match '(?im)\b(failed|failure|exception)\b|^\s*(error\b|install error\[)' -or
        ($SuccessPattern -and $Result.Text -notmatch $SuccessPattern)) {
        $code = [regex]::Match($Result.Text, '(?im)(?:install error|error code)\s*\[?\s*(-?\d+)')
        if ($code.Success) { $FailureMessage += ' TV error code ' + $code.Groups[1].Value + '.' }
        throw $FailureMessage
    }
}

function Get-LocalIPv4 {
    return @(Get-NetIPAddress -AddressFamily IPv4 -AddressState Preferred |
        Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.|0\.)' -and -not $_.SkipAsSource } |
        Sort-Object InterfaceIndex, IPAddress)
}

function Test-SamIPv4([string]$Address) {
    $parsed = $null
    return ($Address -match '^\d{1,3}(\.\d{1,3}){3}$' -and
        [Net.IPAddress]::TryParse($Address, [ref]$parsed) -and $parsed.ToString() -ceq $Address -and
        $parsed.GetAddressBytes()[0] -in (1..223) -and $parsed.GetAddressBytes()[0] -ne 127)
}

function ConvertTo-SamTV($Device, $Address) {
    return [pscustomobject]@{
        Address = $Address
        Name = ([string]$Device.name -replace '[\x00-\x1f\x7f]', '')
        Model = ([string]$Device.modelName -replace '[\x00-\x1f\x7f]', '')
        Version = ([string]$Device.OS -replace '[\x00-\x1f\x7f]', '')
        DeveloperMode = [string]$Device.developerMode
        DeveloperIP = [string]$Device.developerIP
    }
}

function Find-SamTV([string[]]$Addresses, [int]$TimeoutMs = 950) {
    Add-Type -AssemblyName System.Net.Http
    $handler = New-Object Net.Http.HttpClientHandler
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = New-Object Net.Http.HttpClient($handler)
    $client.Timeout = [TimeSpan]::FromMilliseconds($TimeoutMs)
    $client.MaxResponseContentBufferSize = 65536
    try {
        for ($i = 0; $i -lt $Addresses.Count; $i += 48) {
            $batch = foreach ($address in $Addresses[$i..([Math]::Min($Addresses.Count - 1, $i + 47))]) {
                @{ IP = $address; Task = $client.GetStringAsync(('http://{0}:8001/api/v2/' -f $address)) }
            }
            foreach ($entry in $batch) {
                try {
                    $response = $entry.Task.GetAwaiter().GetResult() | ConvertFrom-Json
                    $device = $response.device
                    if ($device -and ($response.type -eq 'Samsung SmartTV' -or $device.type -eq 'Samsung SmartTV')) {
                        ConvertTo-SamTV $device $entry.IP
                    }
                } catch { continue }
            }
        }
    } finally { $client.Dispose() }
}

function Show-SamTV($TV) {
    $parts = @($TV.Address, $TV.Name, $TV.Model, $TV.Version) | Where-Object { $_ }
    Write-Host ($parts -join '  ')
}

function Select-SamTV([string]$SavedIP, [switch]$Discover) {
    if ($SavedIP -and -not $Discover) {
        $entry = Read-Host "TV IP address [Enter to use $SavedIP, or type a different IP]"
        if (-not $entry) { $entry = $SavedIP }
    } else {
        $local = Get-LocalIPv4
        $addresses = foreach ($adapter in $local) {
            $ip = $adapter.IPAddress.Split('.')
            # Scan at most the locally attached /24 per IPv4; use manual input
            # for devices outside that segment or on an isolated network.
            $span = [int][Math]::Pow(2, 32 - [Math]::Max(24, $adapter.PrefixLength))
            $start = [int]([Math]::Floor([int]$ip[3] / $span) * $span)
            $skip = if ($adapter.PrefixLength -le 30) { 1 } else { 0 }
            for ($last = $start + $skip; $last -lt $start + $span - $skip; $last++) {
                if ($last -ne [int]$ip[3]) { '{0}.{1}.{2}.{3}' -f $ip[0], $ip[1], $ip[2], $last }
            }
        }
        Write-Host 'Looking for Samsung TVs on local adapters. Keep the TV on.'
        $found = @(Find-SamTV @($addresses | Select-Object -Unique))
        for ($i = 0; $i -lt $found.Count; $i++) {
            Write-Host ("{0}. " -f ($i + 1)) -NoNewline
            Show-SamTV $found[$i]
        }
        if (-not $found.Count) { Write-Host 'No TV replied to automatic discovery.' }
        $hint = if ($SavedIP) { " [Enter for $SavedIP]" } elseif ($found.Count -eq 1) { ' [Enter for TV 1]' } else { '' }
        $entry = Read-Host "Choose a TV number or enter its IPv4 address$hint"
        if (-not $entry) {
            if ($SavedIP) { $entry = $SavedIP }
            elseif ($found.Count -eq 1) { return $found[0] }
        }
        $index = 0
        if ([int]::TryParse($entry, [ref]$index) -and $index -ge 1 -and $index -le $found.Count) { return $found[$index - 1] }
    }
    $entry = ([string]$entry).Trim()
    if (-not (Test-SamIPv4 $entry)) { throw 'Enter a valid IPv4 address from the TV network settings, for example 192.168.1.20.' }
    $match = Find-SamTV @($entry) 1800 | Select-Object -First 1
    if ($match) { return $match }
    return ConvertTo-SamTV $null $entry
}

function Show-DeveloperMode($TV) {
    $route = Find-NetRoute -RemoteIPAddress $TV.Address -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress } | Select-Object -First 1
    if ($route) { Write-Host "Use this PC address for Developer Mode: $($route.IPAddress)" }
    else {
        Write-Host 'Available PC IPv4 addresses. Use the one on the same network as the TV.'
        Get-LocalIPv4 | ForEach-Object { Write-Host "  $($_.InterfaceAlias): $($_.IPAddress)" }
    }
    Write-Host 'On the TV open Home > Apps, enter 12345 (use the remote keypad if needed),'
    Write-Host 'turn Developer Mode on, enter the PC address, select OK, then restart the TV.'
    if ($TV.DeveloperMode -eq '0') { Write-Host 'The TV currently reports Developer Mode is off.' }
    if ($TV.DeveloperIP -and $route -and $TV.DeveloperIP -ne $route.IPAddress) {
        Write-Host 'The TV reports a different Developer Mode host. Update it and restart the TV.'
    }
}

function Connect-SamTV($Sdk, $TV) {
    $serial = '{0}:{1}' -f $TV.Address, $script:SdbPort
    $null = Invoke-SamTool $Sdk.Sdb @('connect', $serial)
    for ($i = 0; $i -lt 4; $i++) {
        $devices = Invoke-SamTool $Sdk.Sdb @('devices')
        if ($devices.ExitCode -eq 0 -and $devices.Text -match ('(?m)^' + [regex]::Escape($serial) + '\s+device(?:\s+([^\r\n]+))?')) {
            if (-not $TV.Model -and $Matches[1]) { $TV.Model = $Matches[1].Trim() -replace '[\x00-\x1f\x7f]', '' }
            $capability = Invoke-SamTool $Sdk.Sdb @('-s', $serial, 'capability')
            if ($capability.Text -match '(?im)^platform_version\s*[:=]\s*(\d+(?:\.\d+)+)') {
                $platform = [version]$Matches[1]
                $TV.Version = "Tizen $platform"
                if ($platform -lt [version]'5.0') { throw "This TV reports Tizen $platform. SamSUCKS requires Tizen 5.0 or newer." }
            }
            return $serial
        }
        Start-Sleep -Milliseconds 500
    }
    Show-DeveloperMode $TV
    throw "SDB did not connect to $serial. Check the PC and TV network, Developer Mode host IP, and firewall settings. Use Run Diagnostics for details."
}

function Show-SamsungCertificateHelp {
    Write-Host 'In Tizen Studio open Tools > Certificate Manager and create a Samsung > TV profile.'
    Write-Host 'Sign in with your Samsung account. Create an author certificate, or import the original'
    Write-Host 'author certificate for updates. Add a Samsung distributor certificate and include the'
    Write-Host 'connected TV DUID (listed in Device Manager). Back up the author certificate securely.'
    Write-Host 'In Device Manager select the TV and use Permit to install applications if available.'
    Write-Host 'Samsung guide: https://developer.samsung.com/smarttv/develop/getting-started/setting-up-sdk/creating-certificates.html'
}

function Get-SamProfiles($Sdk) {
    $result = Invoke-SamTool $Sdk.Cli @('security-profiles', 'list')
    if ($result.ExitCode -ne 0) { return }
    $ready = $false
    $hasActiveColumn = $false
    foreach ($line in ($result.Text -split '\r?\n')) {
        if (-not $ready) {
            $hasActiveColumn = $line -match '^\s*\[Profile Name\]\s+\[Active\]\s*$'
            $ready = $hasActiveColumn -or $line.Trim() -match '^Name(?:\s+.*)?$'
            continue
        }
        if ($line.Trim() -and $line -notmatch '^\s*[=-]+\s*$|^\s*Loaded|no (?:security |certificate )?profiles?|^\s*(?:warning|error)[: ]') {
            $name = $line.Trim()
            if ($hasActiveColumn) { $name = $name -replace '\s{2,}[OX]\s*$', '' }
            $details = Invoke-SamTool $Sdk.Cli @('security-profiles', 'list', '-n', $name)
            # The generic SDK distributor signs for emulators/reference devices only.
            if ($details.Text -notmatch '(?im)^\s*distributor1 path:.*[\\/]tizen-distributor-signer\.p12\s*$') { $name }
        }
    }
}

function Select-SamProfile($Sdk, [string]$Saved = '', [switch]$Choose) {
    $profiles = @(Get-SamProfiles $Sdk)
    if ($Saved -and $profiles -contains $Saved -and -not $Choose) { return $Saved }
    if (-not $profiles.Count) {
        Show-SamsungCertificateHelp
        throw 'No certificate profiles found. Create a Samsung TV profile first, then run First-Time Setup again.'
    }
    Write-Host 'Choose an existing Samsung TV profile with a distributor certificate for this TV.'
    for ($i = 0; $i -lt $profiles.Count; $i++) { Write-Host ("{0}. {1}" -f ($i + 1), $profiles[$i]) }
    $default = if ($profiles -contains $Saved) { $Saved } elseif ($profiles.Count -eq 1) { $profiles[0] } else { '' }
    $hint = if ($default) { " [Enter for $default]" } else { '' }
    $picked = Read-Host "Certificate profile number or name$hint"
    if (-not $picked -and $default) { return $default }
    $index = 0
    if ([int]::TryParse($picked, [ref]$index) -and $index -ge 1 -and $index -le $profiles.Count) { return $profiles[$index - 1] }
    if ($profiles -contains $picked) { return $picked }
    throw 'Choose a certificate profile listed by Tizen Studio.'
}

function Get-SamManifest {
    [xml]$manifest = Get-Content -Raw -LiteralPath (Join-Path $script:ProjectRoot 'app\config.xml')
    $app = $manifest.SelectSingleNode('//*[local-name()="application" and namespace-uri()="http://tizen.org/ns/widgets"]')
    return @{ AppID = $app.GetAttribute('id'); Package = $app.GetAttribute('package'); Version = $manifest.DocumentElement.GetAttribute('version') }
}

function Get-SamNode {
    $node = Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($node) {
        $result = Invoke-SamTool $node.Source @('--version')
        if ($result.ExitCode -eq 0 -and $result.Text -match '^v(\d+)\.' -and [int]$Matches[1] -ge 20) { return $node.Source }
    }
}
