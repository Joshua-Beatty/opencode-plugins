# Installs the plugin as a CLI-only plugin: copies the sources into a clean directory
# (no node_modules, so the host's solid-js/OpenTUI are used) and registers it in cli.json.
$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
$configDir = if ($env:XDG_CONFIG_HOME) { Join-Path $env:XDG_CONFIG_HOME "opencode" } else { Join-Path $HOME ".config\opencode" }
$target = Join-Path $configDir "cli-plugins\agent-activity"
$cliJson = Join-Path $configDir "cli.json"

New-Item -ItemType Directory -Force -Path $target | Out-Null
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $target "*.ts"), (Join-Path $target "*.tsx")
Copy-Item -Force (Join-Path $root "dist\tui.js"), (Join-Path $root "dist\activity.js") $target

$manifest = [ordered]@{
  name    = "opencode-agent-activity"
  version = "0.1.0"
  type    = "module"
  exports = [ordered]@{ "./tui" = "./tui.js" }
}
$utf8 = New-Object System.Text.UTF8Encoding($false)
[IO.File]::WriteAllText((Join-Path $target "package.json"), ($manifest | ConvertTo-Json -Depth 5), $utf8)

$entry = $target -replace "\\", "/"
if (Test-Path $cliJson) {
  $config = Get-Content -Raw $cliJson | ConvertFrom-Json
} else {
  $config = [pscustomobject]@{}
}
if (-not ($config.PSObject.Properties.Name -contains "plugins")) {
  $config | Add-Member -NotePropertyName plugins -NotePropertyValue @()
}
$plugins = @($config.plugins)
$already = $plugins | Where-Object { ($_ -is [string] -and $_ -eq $entry) -or ($_.package -eq $entry) }
if (-not $already) {
  $config.plugins = @($plugins + $entry)
}
[IO.File]::WriteAllText($cliJson, ($config | ConvertTo-Json -Depth 10), $utf8)

Write-Host "Installed to $target"
Write-Host "Registered in $cliJson"
