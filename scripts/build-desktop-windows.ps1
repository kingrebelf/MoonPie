<#
.SYNOPSIS
  Build the Moon-Pie desktop app for Windows on this PC and publish it to your Moon-Pie server. No GitHub Actions.

.DESCRIPTION
  1. Checks Git and Node.js 22 (offers to install them with winget; asks first, never installs silently).
  2. Clones the repository, or updates an earlier clone, and checks out -Ref (default: main). A private repository
     uses your own Git login (Git Credential Manager); this script never asks for or stores a GitHub token.
  3. npm ci, builds the packages the app needs, then electron-builder: the NSIS installer and the portable exe.
  4. Writes SHA256SUMS and checks the files: names, PE headers, the NSIS installer, latest.yml (sha512 of each file).
  5. Publishes them to your server (PUT /api/system/downloads/<name>, 64 MiB chunks, resumable), with an API key
     that has the "downloads:publish" scope. The key is asked for with a hidden prompt (or -ApiKey, or the
     MOONPIE_PUBLISH_KEY environment variable) and is only kept in memory.
  Works in Windows PowerShell 5.1 and PowerShell 7.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File .\build-desktop-windows.ps1 -RepoUrl https://github.com/kingrebelf/MoonPie.git -Server https://ai.example.com

.EXAMPLE
  .\build-desktop-windows.ps1 -Version 0.2.0 -Server https://ai.example.com -Ref v0.2.0

.EXAMPLE
  .\build-desktop-windows.ps1 -NoPublish      # build and check only; the files stay in the output folder
#>
[CmdletBinding()]
param(
  [string]$RepoUrl = '',
  [string]$Dir = (Join-Path $HOME 'Moon-pie-build'),
  [string]$Ref = 'main',
  [string]$Version = '',
  [string]$Server = '',
  [string]$ApiKey = '',
  [int]$Keep = 2,
  [string]$Out = '',
  [switch]$NoPublish,
  [switch]$Yes
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

function Say([string]$text) { Write-Host "== $text" -ForegroundColor Cyan }
function Ok([string]$text) { Write-Host "  ok    $text" -ForegroundColor Green }
function Warn([string]$text) { Write-Host "  !     $text" -ForegroundColor Yellow }
function Fail([string]$text) { Write-Host "build-desktop-windows: $text" -ForegroundColor Red; exit 1 }
function Ask([string]$question) {
  if ($Yes) { return $true }
  $answer = Read-Host "$question [y/N]"
  return ($answer -match '^(y|yes)$')
}
function Run([string]$exe, [string[]]$arguments) {
  Write-Host "  > $exe $($arguments -join ' ')" -ForegroundColor DarkGray
  & $exe @arguments
  if ($LASTEXITCODE -ne 0) { Fail "$exe $($arguments -join ' ') failed (exit code $LASTEXITCODE)" }
}
function Refresh-Path {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}

if ($env:OS -ne 'Windows_NT') { Fail 'this script builds the Windows app and must run on Windows (on Linux: scripts/build-desktop-linux.sh)' }

# ---- 1. prerequisites ------------------------------------------------------------------------------------------
Say 'Checking Git and Node.js'
$haveWinget = [bool](Get-Command winget -ErrorAction SilentlyContinue)
if (-not (Get-Command git -ErrorAction SilentlyContinue)) {
  Warn 'Git is not installed.'
  if ($haveWinget -and (Ask 'Install Git now with "winget install --id Git.Git -e"?')) { Run 'winget' @('install', '--id', 'Git.Git', '-e', '--accept-source-agreements', '--accept-package-agreements'); Refresh-Path }
  if (-not (Get-Command git -ErrorAction SilentlyContinue)) { Fail 'install Git (https://git-scm.com/download/win, or: winget install --id Git.Git -e), open a new PowerShell window and run this again' }
}
Ok ("git " + ((git --version) -replace '^git version ', ''))

function Node-Ok {
  if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
  $v = (node -p "process.versions.node").Trim().Split('.')
  return ([int]$v[0] -gt 22) -or (([int]$v[0] -eq 22) -and ([int]$v[1] -ge 5))
}
if (-not (Node-Ok)) {
  Warn 'Node.js 22.5 or newer is not installed.'
  if ($haveWinget -and (Ask 'Install Node.js LTS now with "winget install --id OpenJS.NodeJS.LTS -e"?')) { Run 'winget' @('install', '--id', 'OpenJS.NodeJS.LTS', '-e', '--accept-source-agreements', '--accept-package-agreements'); Refresh-Path }
  if (-not (Node-Ok)) { Fail 'install Node.js 22 LTS (https://nodejs.org/en/download, the Windows installer, or: winget install --id OpenJS.NodeJS.LTS -e), open a new PowerShell window and run this again' }
}
Ok ("node " + (node -v) + ", npm " + (npm -v))

# ---- 2. the source ---------------------------------------------------------------------------------------------
if (Test-Path (Join-Path $Dir '.git')) {
  Say "Updating $Dir"
  $dirty = git -C $Dir status --porcelain --untracked-files=no
  if ($dirty) { Fail "$Dir has local changes; commit or discard them, or use another -Dir" }
  Run 'git' @('-C', $Dir, 'fetch', '--tags', '--force', 'origin')
} else {
  if (-not $RepoUrl) { $RepoUrl = Read-Host 'Repository URL (for example https://github.com/kingrebelf/MoonPie.git)' }
  if (-not $RepoUrl) { Fail 'no repository URL' }
  if ($RepoUrl -match '://[^/@]+:[^/@]+@') { Fail 'leave the user name and password out of the URL: Git asks for them (Git Credential Manager) and keeps them itself' }
  Say "Cloning $RepoUrl into $Dir"
  Run 'git' @('clone', $RepoUrl, $Dir)
}
$target = $Ref
& git -C $Dir rev-parse --verify --quiet "origin/$Ref" *> $null
if ($LASTEXITCODE -eq 0) { $target = "origin/$Ref" }
Run 'git' @('-C', $Dir, 'checkout', '--detach', '--force', $target)
$commit = (git -C $Dir rev-parse --short HEAD).Trim()
Ok "building commit $commit ($Ref)"

Push-Location $Dir
try {
  $pkg = Get-Content (Join-Path $Dir 'apps\desktop\package.json') -Raw | ConvertFrom-Json
  if (-not ($pkg.scripts.PSObject.Properties.Name -contains 'dist:win')) { Fail "commit $commit predates the release scripts (no dist:win in apps/desktop/package.json); build a newer commit" }
  if (-not $Version) { $Version = $pkg.version }
  if ($Version -notmatch '^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$') { Fail "-Version must look like 1.2.3 or 1.2.3-beta.1, not '$Version'" }

  # ---- 3. build ----------------------------------------------------------------------------------------------
  Say 'npm ci (without the Electron and browser binaries npm would fetch; electron-builder fetches the Electron it packs)'
  $env:ELECTRON_SKIP_BINARY_DOWNLOAD = '1'
  $env:PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD = '1'
  Run 'npm' @('ci', '--no-audit', '--no-fund', '--loglevel=error')
  Run 'npm' @('pkg', 'set', "version=$Version", '-w', '@moonpie/desktop')
  Say "Building the packages the app uses (shared, harness; @moonpie/ui is used from source)"
  Run 'npm' @('run', 'build', '-w', '@moonpie/shared', '-w', '@moonpie/harness')
  $remote = (git -C $Dir remote get-url origin).Trim()
  if ($remote -match 'github\.com[:/]([^/]+/[^/]+?)(\.git)?/?$') { $env:MOONPIE_GITHUB_REPO = $Matches[1] }
  Remove-Item Env:CSC_LINK -ErrorAction SilentlyContinue   # unsigned unless you set WIN_CSC_LINK yourself
  Say "electron-builder: NSIS installer + portable exe, version $Version"
  Run 'npm' @('run', 'dist:win', '-w', '@moonpie/desktop')

  # ---- 4. collect, checksums, checks -------------------------------------------------------------------------
  if (-not $Out) { $Out = Join-Path (Split-Path $Dir -Parent) "moonpie-release-$Version" }
  New-Item -ItemType Directory -Force -Path $Out | Out-Null
  Get-ChildItem $Out -File | Remove-Item -Force
  $release = Join-Path $Dir 'apps\desktop\release'
  $files = @(Get-ChildItem $release -File | Where-Object { $_.Name -like "Moon-Pie-$Version-win-*" -or $_.Name -eq 'latest.yml' })
  foreach ($f in $files) { Copy-Item $f.FullName $Out }
  $sums = @()
  foreach ($f in (Get-ChildItem $Out -File | Where-Object { $_.Name -like 'Moon-Pie-*' } | Sort-Object Name)) {
    $sums += ((Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower() + '  ' + $f.Name)
  }
  [IO.File]::WriteAllText((Join-Path $Out 'SHA256SUMS'), (($sums -join "`n") + "`n"), (New-Object Text.UTF8Encoding($false)))

  Say "Checking the files in $Out"
  $failed = $false
  function Check([string]$name, [scriptblock]$test) {
    $ok = $false
    try { $ok = [bool](& $test) } catch { $ok = $false }
    if ($ok) { Ok $name } else { Write-Host "  FAIL  $name" -ForegroundColor Red; $script:failed = $true }
  }
  function Has-Bytes([string]$path, [string]$marker) {
    $stream = [IO.File]::OpenRead($path)
    try {
      $buffer = New-Object byte[] (4MB)
      $carry = ''
      while (($read = $stream.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $text = $carry + [Text.Encoding]::ASCII.GetString($buffer, 0, $read)
        if ($text.IndexOf($marker) -ge 0) { return $true }
        $carry = $text.Substring([Math]::Max(0, $text.Length - 64))
      }
      return $false
    } finally { $stream.Dispose() }
  }
  function Is-PE([string]$path) {
    $stream = [IO.File]::OpenRead($path)
    try { $b = New-Object byte[] 2; [void]$stream.Read($b, 0, 2); return ($b[0] -eq 0x4D -and $b[1] -eq 0x5A) } finally { $stream.Dispose() }
  }
  $setup = Join-Path $Out "Moon-Pie-$Version-win-x64-setup.exe"
  $portable = Join-Path $Out "Moon-Pie-$Version-win-x64-portable.exe"
  Check "Moon-Pie-$Version-win-x64-setup.exe exists" { (Test-Path $setup) -and ((Get-Item $setup).Length -gt 1MB) }
  Check "Moon-Pie-$Version-win-x64-portable.exe exists" { (Test-Path $portable) -and ((Get-Item $portable).Length -gt 1MB) }
  Check 'setup.exe is a Windows executable and an NSIS installer' { (Is-PE $setup) -and (Has-Bytes $setup 'Nullsoft') }
  Check 'portable.exe is a Windows executable' { Is-PE $portable }
  Check 'nothing is named outside the scheme' { -not (Get-ChildItem $Out -File | Where-Object { $_.Name -notmatch "^(Moon-Pie-$([regex]::Escape($Version))-win-x64-(setup|portable)\.exe(\.blockmap)?|latest\.yml|SHA256SUMS)$" }) }
  Check "latest.yml names version $Version and files whose sha512 matches" {
    $yml = Get-Content (Join-Path $Out 'latest.yml') -Raw
    if ($yml -notmatch "(?m)^version:\s*'?$([regex]::Escape($Version))'?\s*$") { return $false }
    $entries = [regex]::Matches($yml, '(?m)^\s+- url:\s*(\S+)\s*\r?\n\s+sha512:\s*(\S+)')
    if ($entries.Count -eq 0) { return $false }
    foreach ($e in $entries) {
      $file = Join-Path $Out $e.Groups[1].Value
      if (-not (Test-Path $file)) { return $false }
      $sha = [Security.Cryptography.SHA512]::Create()
      $stream = [IO.File]::OpenRead($file)
      try { $digest = [Convert]::ToBase64String($sha.ComputeHash($stream)) } finally { $stream.Dispose(); $sha.Dispose() }
      if ($digest -ne $e.Groups[2].Value) { return $false }
    }
    return $true
  }
  Check 'SHA256SUMS matches the files' {
    foreach ($line in (Get-Content (Join-Path $Out 'SHA256SUMS'))) {
      $parts = $line -split '  ', 2
      if ((Get-FileHash (Join-Path $Out $parts[1]) -Algorithm SHA256).Hash.ToLower() -ne $parts[0]) { return $false }
    }
    return $true
  }
  if ($failed) { Fail "the checks failed; nothing was published (files in $Out)" }
} finally {
  Pop-Location
}

# ---- 5. publish ------------------------------------------------------------------------------------------------
$published = @()
if (-not $NoPublish) {
  if (-not $Server) { $Server = Read-Host 'Your Moon-Pie server address (for example https://ai.example.com)' }
  $Server = $Server.TrimEnd('/')
  if ($Server -notmatch '^https?://') { Fail 'the server address starts with https:// (or http:// on your own network)' }
  $plainKey = $ApiKey
  if (-not $plainKey) { $plainKey = $env:MOONPIE_PUBLISH_KEY }
  if (-not $plainKey) {
    $secure = Read-Host 'API key with the downloads:publish scope (hidden)' -AsSecureString
    $ptr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
    try { $plainKey = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($ptr) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($ptr) }
  }
  if (-not $plainKey) { Fail 'no API key (create one in the web UI: API keys -> Create, scope "Publish desktop builds")' }

  Add-Type -AssemblyName System.Net.Http
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $client = New-Object Net.Http.HttpClient
  $client.Timeout = [TimeSpan]::FromMinutes(15)
  $client.DefaultRequestHeaders.Authorization = New-Object Net.Http.Headers.AuthenticationHeaderValue('Bearer', $plainKey)

  function Api([string]$method, [string]$path, [byte[]]$body) {
    $request = New-Object Net.Http.HttpRequestMessage((New-Object Net.Http.HttpMethod($method)), "$Server$path")
    if ($null -ne $body) {
      $request.Content = New-Object Net.Http.ByteArrayContent(, $body)
      $request.Content.Headers.ContentType = New-Object Net.Http.Headers.MediaTypeHeaderValue('application/octet-stream')
    }
    $response = $client.SendAsync($request).GetAwaiter().GetResult()
    $text = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
    $json = $null
    try { $json = $text | ConvertFrom-Json } catch { $json = $null }
    return @{ Status = [int]$response.StatusCode; Json = $json; Text = $text }
  }

  function Publish-File([IO.FileInfo]$file) {
    $name = $file.Name
    $size = $file.Length
    $sha = (Get-FileHash $file.FullName -Algorithm SHA256).Hash.ToLower()
    $base = '/api/system/downloads/' + [Uri]::EscapeDataString($name)
    $state = Api 'GET' $base $null
    if ($state.Status -eq 401 -or $state.Status -eq 403) { Fail "the server refused the key (HTTP $($state.Status)): it needs the downloads:publish scope" }
    if ($state.Status -eq 404) { Fail "$Server has no publish route (HTTP 404): it runs an older Moon-Pie; update the server first" }
    if ($state.Status -ne 200) { Fail "GET $base answered HTTP $($state.Status): $($state.Text)" }
    if ($state.Json.file -and $state.Json.file.sha256 -eq $sha) { Ok "$name is already published (same sha256)"; return }
    $chunk = [int64]67108864
    if ($state.Json.chunk_bytes) { $chunk = [Math]::Min($chunk, [int64]$state.Json.chunk_bytes) }
    $offset = [int64]0
    if ($state.Json.upload -and $state.Json.upload.sha256 -eq $sha -and [int64]$state.Json.upload.size -eq $size) { $offset = [int64]$state.Json.upload.received; if ($offset -gt 0) { Write-Host "  $name`: resuming at $offset bytes" } }
    $stream = [IO.File]::OpenRead($file.FullName)
    try {
      while ($true) {
        $length = [int][Math]::Min($chunk, $size - $offset)
        $buffer = New-Object byte[] $length
        [void]$stream.Seek($offset, [IO.SeekOrigin]::Begin)
        $read = 0
        while ($read -lt $length) { $n = $stream.Read($buffer, $read, $length - $read); if ($n -le 0) { break }; $read += $n }
        $answer = $null
        for ($attempt = 1; $attempt -le 5; $attempt++) {
          try { $answer = Api 'PUT' "$base`?offset=$offset&size=$size&sha256=$sha&keep=$Keep" $buffer } catch { $answer = @{ Status = 0; Json = $null; Text = $_.Exception.Message } }
          if ($answer.Status -ne 0 -and $answer.Status -lt 500) { break }
          Write-Host "  $name`: $($answer.Text) - retrying ($attempt)" -ForegroundColor Yellow
          Start-Sleep -Seconds (2 * $attempt)
          $again = Api 'GET' $base $null
          if ($again.Json -and $again.Json.upload) { $offset = [int64]$again.Json.upload.received; break }
        }
        if ($answer.Status -eq 409 -and $answer.Text -match 'go on from (\d+)') { $offset = [int64]$Matches[1]; continue }
        if ($answer.Status -ne 200) { Fail "$name`: HTTP $($answer.Status) $($answer.Text)" }
        if ($answer.Json.complete) { Ok "$name published ($size bytes)"; return }
        $offset = [int64]$answer.Json.received
        Write-Host ("  {0}: {1:N0}%" -f $name, (100 * $offset / $size))
      }
    } finally { $stream.Dispose() }
  }

  Say "Publishing to $Server"
  $order = { param($n) if ($n -eq 'SHA256SUMS') { 3 } elseif ($n -like 'latest*.yml') { 2 } elseif ($n -like '*.blockmap') { 1 } else { 0 } }
  foreach ($f in (Get-ChildItem $Out -File | Sort-Object @{ Expression = { & $order $_.Name } }, Name)) { Publish-File $f; $published += $f.Name }
  $client.Dispose()
  $plainKey = $null
}

# ---- summary ---------------------------------------------------------------------------------------------------
Say "Moon-Pie $Version for Windows (commit $commit)"
foreach ($f in (Get-ChildItem $Out -File | Sort-Object Name)) {
  $hash = (Get-FileHash $f.FullName -Algorithm SHA256).Hash.ToLower()
  Write-Host ("  {0,-48} {1,10:N1} MB  {2}" -f $f.Name, ($f.Length / 1MB), $hash)
  if ($published -contains $f.Name -and $f.Name -like 'Moon-Pie-*' -and $f.Name -notlike '*.blockmap') { Write-Host "      $Server/downloads/$([Uri]::EscapeDataString($f.Name))" -ForegroundColor Green }
}
if ($NoPublish) { Write-Host "`nNot published (-NoPublish). The files are in $Out" }
else { Write-Host "`nPublished. People get it from $Server/downloads; installed apps see the update at $Server/downloads/latest.yml." }
