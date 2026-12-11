param([ValidateSet('install','rollback','startup')] [string] $Action = 'install')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$root = if ($env:ANNEX_HOME) { $env:ANNEX_HOME } else { Join-Path $HOME '.bridge-annex' }
$root = [IO.Path]::GetFullPath($root)
$wrapper = Join-Path $root 'annex.ps1'
$current = Join-Path $root 'current'
$previous = Join-Path $root 'previous'
$release = '__RELEASE__'
if ($Action -eq 'startup') {
  if (!(Test-Path -LiteralPath "$root\pairing.json") -or !(Test-Path -LiteralPath $wrapper)) { throw 'Pair the worker first.' }
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().Name
  $task = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -WindowStyle Hidden -File `"$wrapper`" start"
  $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
  $name = 'Bridge Annex ' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  Register-ScheduledTask -TaskName $name -Action $task -Settings $settings -Trigger (New-ScheduledTaskTrigger -AtLogOn -User $user) -Principal (New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited) -Force | Out-Null
  Start-ScheduledTask -TaskName $name
  return
}
if ($Action -eq 'rollback') {
  $release = (Get-Content -LiteralPath $previous -Raw).Trim()
  if ($release -notmatch '^[a-f0-9]{64}$' -or !(Test-Path -LiteralPath "$root\releases\$release")) { throw 'No previous release.' }
}
$destination = Join-Path $root "releases\$release"
$tmp = Join-Path $root ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $tmp | Out-Null
function Check-Hash ($file, $expected) {
  if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $expected) { throw "Checksum mismatch: $file" }
}
function Fetch-Zip ($uri, $expected, $dir) {
  Invoke-WebRequest -UseBasicParsing -Uri $uri -OutFile "$tmp\input.zip"
  Check-Hash "$tmp\input.zip" $expected
  & "$env:SystemRoot\System32\tar.exe" -xf "$tmp\input.zip" -C $dir
  if ($LASTEXITCODE) { throw 'Could not unpack runtime.' }
}
$oldPath = $env:PATH
try {
  if (!(Test-Path -LiteralPath $destination)) {
    switch ($env:PROCESSOR_ARCHITECTURE) {
      AMD64 {
        $arch = 'x64'
        $nodeHash = '97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc'
        $psHash = '8f4c3878c8da9a5a599c23294fd585ab3c4269a4ec140cf18b7904cdca132a48'
      }
      ARM64 {
        $arch = 'arm64'
        $nodeHash = 'e182bd1026a6811c5ef22d8380dcc0bbb78006f752ee911f830f9b418e0da22f'
        $psHash = 'b0717912547d5ec7c1cf02ab61543fe1034ac6d1e91a4bba96d317cab5b9fe42'
      }
      default { throw 'Use 64-bit Windows PowerShell or pwsh.' }
    }
    $slot = Join-Path $tmp 'release'
    New-Item -ItemType Directory -Path $slot | Out-Null
    Fetch-Zip "https://nodejs.org/dist/v24.24.0/node-v24.24.0-win-$arch.zip" $nodeHash $slot
    Rename-Item -LiteralPath "$slot\node-v24.24.0-win-$arch" -NewName 'node'
    if (!(Get-Command pwsh.exe -ErrorAction SilentlyContinue)) {
      New-Item -ItemType Directory -Path "$slot\pwsh" | Out-Null
      Fetch-Zip "https://github.com/PowerShell/PowerShell/releases/download/v7.7.1/PowerShell-7.7.1-win-$arch.zip" $psHash "$slot\pwsh"
    }
    [IO.File]::WriteAllBytes("$tmp\worker.tgz", [Convert]::FromBase64String('__PAYLOAD__'))
    Check-Hash "$tmp\worker.tgz" '__HASH__'
    & "$env:SystemRoot\System32\tar.exe" -xzf "$tmp\worker.tgz" -C $slot
    if ($LASTEXITCODE) { throw 'Could not unpack worker.' }
    $env:PATH = "$slot\node;$slot\pwsh;$oldPath"
    & "$slot\node\node.exe" "$slot\node\node_modules\npm\bin\npm-cli.js" ci --prefix "$slot\package" --ignore-scripts --omit=dev --include=optional --no-audit --no-fund
    if ($LASTEXITCODE) { throw 'Dependency installation failed.' }
    & "$slot\node\node.exe" "$slot\package\worker.mjs" check
    if ($LASTEXITCODE) { throw 'Worker check failed.' }
    [IO.Directory]::CreateDirectory("$root\releases") | Out-Null
    [IO.Directory]::Move($slot, $destination)
  }
  @'
$ErrorActionPreference = 'Stop'
$release = (Get-Content -LiteralPath "$PSScriptRoot\current" -Raw).Trim()
$slot = "$PSScriptRoot\releases\$release"
$oldPath = $env:PATH
$oldHome = $env:ANNEX_HOME
try {
  $env:ANNEX_HOME = $PSScriptRoot
  $env:PATH = "$slot\node;$slot\pwsh;$oldPath"
  & "$slot\node\node.exe" "$slot\package\worker.mjs" @args
  exit $LASTEXITCODE
} finally { $env:PATH = $oldPath; $env:ANNEX_HOME = $oldHome }
'@ | Set-Content -Encoding ASCII -LiteralPath "$tmp\annex.ps1"
  Move-Item -LiteralPath "$tmp\annex.ps1" -Destination $wrapper -Force
  [IO.File]::WriteAllText("$tmp\current", $release)
  if (!(Test-Path -LiteralPath $current)) { [IO.File]::Move("$tmp\current", $current) }
  elseif ((Get-Content -LiteralPath $current -Raw).Trim() -ne $release) { [IO.File]::Replace("$tmp\current", $current, $previous) }
  Write-Output "Installed $wrapper. Restart a running worker to switch versions."
  Write-Output 'Run annex.ps1 login, annex.ps1 pair <private-url> "Device name", then annex.ps1 start.'
} finally {
  $env:PATH = $oldPath
  Remove-Item -LiteralPath $tmp -Recurse -Force
}
