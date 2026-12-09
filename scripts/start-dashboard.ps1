[CmdletBinding(DefaultParameterSetName = 'Start')]
param(
    [Parameter(ParameterSetName = 'Start')]
    [ValidateRange(1, 65535)][int]$Port,
    [Parameter(ParameterSetName = 'Start')]
    [switch]$Open,
    [Parameter(Mandatory, ParameterSetName = 'Status')]
    [switch]$Status,
    [Parameter(Mandatory, ParameterSetName = 'Stop')]
    [switch]$Stop
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$node = (Get-Command node.exe -ErrorAction Stop).Source
$entry = Join-Path (Split-Path -Parent $PSScriptRoot) 'bin/dashboard.mjs'

if ($Status -or $Stop) {
    $action = if ($Status) { '--status' } else { '--stop' }
    & $node $entry $action
    exit $LASTEXITCODE
}

$launchArgs = @(('"' + $entry + '"'))
if ($PSBoundParameters.ContainsKey('Port')) { $launchArgs += @('--port', [string]$Port) }
$child = Start-Process -FilePath $node -ArgumentList $launchArgs -WindowStyle Hidden -PassThru
for ($attempt = 0; $attempt -lt 30; $attempt++) {
    $runtime = & $node $entry '--status'
    $parsed = if ($LASTEXITCODE -eq 0) { $runtime | ConvertFrom-Json }
    if ($parsed.ok) {
        if ($Open) { Start-Process $parsed.url }
        $runtime
        exit 0
    }
    if ($child.HasExited) { break }
    Start-Sleep -Milliseconds 200
}
throw '独立看板尚未启动。请在终端运行 node bin/dashboard.mjs 查看启动结果。'
