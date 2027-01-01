$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$base = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.ante-host'
$version = @@VERSION@@
# The desktop uploads its own host package over SSH before running this
# script; nothing is downloaded here. Empty values mean nothing was uploaded.
$packageFile = @@PACKAGE_FILE@@
$packageSha256 = @@PACKAGE_SHA256@@
$uploadName = @@UPLOAD_NAME@@
$upload = if ($uploadName) { Join-Path (Join-Path $base 'upload') $uploadName } else { $null }
$forceUpgrade = $env:ANTE_DESKTOP_HOST_FORCE_UPGRADE -eq '1'
$hostPort = if ($env:ANTE_DESKTOP_HOST_PORT) { [int] $env:ANTE_DESKTOP_HOST_PORT } else { 3774 }
@@ACL@@

New-Item -ItemType Directory -Force -Path $base | Out-Null
Protect-AnteDirectory $base
$lock = $null
$temporary = $null
try {
  # File sharing locks serialize separate SSH logons, too.
  for ($attempt = 0; $attempt -lt 120; $attempt++) {
    try {
      $lock = [IO.File]::Open((Join-Path $base 'install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
      break
    } catch [IO.IOException] { Start-Sleep -Milliseconds 250 }
  }
  if ($null -eq $lock) { throw 'Another host installation is running. Try again shortly.' }
  $pointer = Join-Path $base 'runtime-path'
  $existed = Test-Path -LiteralPath $pointer
  if (-not $existed -or $forceUpgrade) {
    $arch = $env:PROCESSOR_ARCHITEW6432
    if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
    switch ($arch.ToUpperInvariant()) {
      'AMD64' { $target = 'win32-x64' }
      'ARM64' { $target = 'win32-arm64' }
      default { throw 'Ante Host requires x64 or ARM64 Windows.' }
    }
    $filename = "ante-host-$target.zip"
    if (-not $upload) { throw 'Ante Host is not installed and no package was uploaded. Reconnect to retry.' }
    if ($packageFile -ne $filename) { throw "The uploaded Ante Host package ($packageFile) does not match this machine ($filename)." }
    if (-not (Test-Path -LiteralPath $upload -PathType Leaf)) { throw 'The uploaded Ante Host package is missing. Reconnect to retry.' }
    $runtimeRoot = Join-Path $base 'runtime'
    New-Item -ItemType Directory -Force -Path $runtimeRoot | Out-Null
    $temporary = Join-Path $runtimeRoot ('.install-' + [Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $temporary | Out-Null
    $archive = Join-Path $temporary $filename
    Move-Item -LiteralPath $upload -Destination $archive
    if ($packageSha256 -notmatch '^[a-f0-9]{64}$') { throw 'Invalid host package checksum.' }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $packageSha256) { throw 'Ante Host package checksum mismatch.' }
    $unpacked = Join-Path $temporary 'unpacked'
    Expand-Archive -LiteralPath $archive -DestinationPath $unpacked
    $actual = & (Join-Path $unpacked 'node.exe') (Join-Path $unpacked 'host.mjs') --version
    if ($LASTEXITCODE -ne 0 -or $actual -ne $version) { throw 'Ante Host version mismatch.' }
    $runtime = Join-Path $runtimeRoot ("$version-$target-" + [Guid]::NewGuid().ToString('N'))
    Move-Item -LiteralPath $unpacked -Destination $runtime
    $bin = Join-Path $base 'bin'
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    $runtimeName = Split-Path -Leaf $runtime
    # Keep the batch file ASCII; cmd's set /p would misread a UTF-8 profile path.
    $launcher = "@echo off`r`nsetlocal DisableDelayedExpansion`r`n`"%~dp0..\runtime\$runtimeName\node.exe`" `"%~dp0..\runtime\$runtimeName\host.mjs`" %*`r`nexit /b %errorlevel%`r`n"
    [IO.File]::WriteAllText((Join-Path $bin 'ante-host.cmd'), $launcher, [Text.Encoding]::ASCII)
    $nextPointer = Join-Path $temporary 'runtime-path'
    [IO.File]::WriteAllText($nextPointer, $runtime, (New-Object Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $pointer) {
      # Windows PowerShell coerces $null to an empty backup path here, which
      # .NET Framework rejects. Keep the previous pointer in this temporary
      # directory; the install's finally block removes it after replacement.
      [IO.File]::Replace($nextPointer, $pointer, (Join-Path $temporary 'previous-runtime-path'))
    } else {
      [IO.File]::Move($nextPointer, $pointer)
    }
  }
  $runtime = [IO.File]::ReadAllText($pointer).Trim()
  $node = Join-Path $runtime 'node.exe'
  $entry = Join-Path $runtime 'host.mjs'
  if ($existed -and $forceUpgrade) {
    & $node $entry service uninstall | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Could not stop the old host service.' }
  }
  & $node $entry service install --port $hostPort | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Host service setup failed. Check the error above and sign in to the Windows desktop as the SSH user.' }
  & $node $entry connection-info
  if ($LASTEXITCODE -ne 0) { throw 'The host did not report a connection.' }
} finally {
  if ($null -ne $lock) { $lock.Dispose() }
  if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -LiteralPath $temporary -Recurse -Force }
  # Also covers a package uploaded for an install that turned out to be unnecessary.
  if ($upload -and (Test-Path -LiteralPath $upload)) { Remove-Item -LiteralPath $upload -Force }
}
