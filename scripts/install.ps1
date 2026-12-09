#requires -Version 7.0
[CmdletBinding(SupportsShouldProcess)]
param()

[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$ErrorActionPreference = 'Stop'
$source = Split-Path -Parent $PSScriptRoot
$profileDirectory = if ($env:USERPROFILE) { $env:USERPROFILE } else { $HOME }
$destination = if ($env:ANTIGRAVITY_PLUGIN_DIR) { $env:ANTIGRAVITY_PLUGIN_DIR } else {
    Join-Path $profileDirectory '.gemini/config/plugins/agent-native-bridge'
}

if (-not $PSCmdlet.ShouldProcess($destination, '安装 Agent指挥中心及 Node 依赖')) { return }

$node = (Get-Command node -CommandType Application | Select-Object -First 1).Source
& $node (Join-Path $source 'bin/install.mjs') --dir $destination
if ($LASTEXITCODE -ne 0) { throw 'Agent指挥中心安装失败。' }
