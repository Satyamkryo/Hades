# Hades installer for Windows (PowerShell 5.1 or newer).
#
#   irm https://raw.githubusercontent.com/Satyamkryo/Hades/main/install.ps1 | iex
#
# Clones (or updates) Hades into $env:HADES_DIR (default: ~\Hades), builds it,
# and registers the server in your global Kiro config (~\.kiro\settings\mcp.json).
# The config is backed up first; other servers in it are left as they are.
# No secrets are written anywhere.

function Install-Hades {
  $ErrorActionPreference = 'Stop'
  $repoUrl = 'https://github.com/Satyamkryo/Hades.git'
  $dir = if ($env:HADES_DIR) { $env:HADES_DIR } else { Join-Path $HOME 'Hades' }
  # Resolve to an absolute path before it is used to build $entry below.
  $dir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($dir)

  function Step($text) { Write-Host "==> $text" -ForegroundColor Cyan }
  function Fail($text) { Write-Host "Hades install stopped: $text" -ForegroundColor Red; throw $text }
  function Run($exe, [string[]]$argList) {
    & $exe @argList
    if ($LASTEXITCODE -ne 0) { Fail "'$exe $($argList -join ' ')' exited with code $LASTEXITCODE" }
  }

  # 1. Requirements
  Step 'Checking git and Node.js'
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'git was not found on PATH. Install it from https://git-scm.com and run this again.' }
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { Fail 'Node.js was not found on PATH. Install Node 20.3 or newer from https://nodejs.org and run this again.' }
  if (-not (Get-Command npm -ErrorAction SilentlyContinue)) { Fail 'npm was not found on PATH. It ships with Node.js; reinstall Node and run this again.' }
  $nodeVersion = (& node -p 'process.versions.node').Trim()
  $parts = $nodeVersion.Split('.')
  if ([int]$parts[0] -lt 20 -or ([int]$parts[0] -eq 20 -and [int]$parts[1] -lt 3)) {
    Fail "Node $nodeVersion is too old. Hades needs Node 20.3 or newer."
  }

  # 2. Get the code
  if (Test-Path (Join-Path $dir '.git')) {
    Step "Updating Hades in $dir"
    $origin = (& git -C $dir remote get-url origin 2>$null)
    $origin = ("$origin".Trim())
    if ($LASTEXITCODE -ne 0 -or $origin -cnotmatch '^(?i:https://github\.com/satyamkryo/)Hades(?i:(\.git)?)$|^(?i:git@github\.com:satyamkryo/)Hades(?i:(\.git)?)$') {
      Fail "$dir already has a .git that is not the Hades clone (origin: $origin). Set HADES_DIR to another folder and run this again."
    }
    Run git @('-C', $dir, 'pull', '--ff-only')
  } elseif (Test-Path $dir) {
    Fail "$dir already exists and is not a Hades clone. Set HADES_DIR to another folder and run this again."
  } else {
    Step "Cloning Hades into $dir"
    Run git @('clone', '--depth', '1', $repoUrl, $dir)
  }

  # 3. Build
  Push-Location $dir
  try {
    Step 'Installing dependencies'
    if (Test-Path 'package-lock.json') { Run npm.cmd @('ci') } else { Run npm.cmd @('install') }
    Step 'Building'
    Run npm.cmd @('run', 'build')
  } finally {
    Pop-Location
  }
  $entry = Join-Path $dir 'packages\mcp-server\dist\index.js'
  if (-not (Test-Path $entry)) { Fail "the build did not produce $entry" }

  # 4. Register in Kiro (global config)
  $cfgDir = Join-Path $HOME '.kiro\settings'
  $cfg = Join-Path $cfgDir 'mcp.json'
  $snippet = @{ mcpServers = @{ hades = @{ command = 'node'; args = @($entry) } } } | ConvertTo-Json -Depth 5
  Step "Registering Hades in $cfg"
  $registered = $false
  try {
    if (-not (Test-Path $cfgDir)) { New-Item -ItemType Directory -Path $cfgDir -Force | Out-Null }
    $raw = if (Test-Path $cfg) { Get-Content -Raw -Encoding UTF8 -Path $cfg } else { '' }
    if ([string]::IsNullOrWhiteSpace($raw)) {
      $json = [pscustomobject]@{}
    } else {
      # Parse first: a bad file must not clobber a good backup, and a failed
      # write below must leave the original untouched (atomic replace via .tmp).
      try {
        $json = $raw | ConvertFrom-Json
      } catch {
        throw "existing $cfg is not valid JSON ($($_.Exception.Message)). Fix or remove it and run this again."
      }
      Copy-Item -Path $cfg -Destination "$cfg.bak" -Force
    }
    if ($null -eq $json.mcpServers) {
      $json | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{})
    }
    if ($null -ne $json.mcpServers.hades) {
      # Keep any other fields of an existing entry; only point it at this build.
      $json.mcpServers.hades | Add-Member -NotePropertyName command -NotePropertyValue 'node' -Force
      $json.mcpServers.hades | Add-Member -NotePropertyName args -NotePropertyValue @($entry) -Force
    } else {
      $json.mcpServers | Add-Member -NotePropertyName hades -NotePropertyValue ([pscustomobject]@{ command = 'node'; args = @($entry) })
    }
    $text = $json | ConvertTo-Json -Depth 20
    $tmp = "$cfg.tmp"
    [System.IO.File]::WriteAllText($tmp, $text, (New-Object System.Text.UTF8Encoding $false))
    if (Test-Path $cfg) { [System.IO.File]::Replace($tmp, $cfg, $null) } else { Move-Item -Path $tmp -Destination $cfg -Force }
    $registered = $true
  } catch {
    Write-Host "Could not update $cfg automatically ($($_.Exception.Message))." -ForegroundColor Yellow
  }

  Write-Host ''
  Write-Host 'Hades is installed.' -ForegroundColor Green
  if ($registered) {
    Write-Host "Registered in $cfg (previous file saved as mcp.json.bak when one existed)."
  } else {
    Write-Host "Add this to $cfg yourself:"
    Write-Host $snippet
  }
  Write-Host 'Restart Kiro, then ask it to use the Hades tools.'
  Write-Host 'Optional: install Opengrep, gitleaks and OSV-Scanner for Warding, or set HADES_AUTO_INSTALL=1.'
}

Install-Hades
