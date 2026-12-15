param(
  [Parameter(Mandatory)][string]$Vsix,
  [string]$Code = (Join-Path (Split-Path (Get-Command code.cmd).Source -Parent) '..\Code.exe')
)
$ErrorActionPreference = 'Stop'
$temp = [IO.Directory]::CreateTempSubdirectory('kent-vsix-').FullName
try {
  [IO.Compression.ZipFile]::ExtractToDirectory((Resolve-Path -LiteralPath $Vsix).Path, $temp)
  $bin = Join-Path $temp 'extension\dist\bin\win32-x64'
  $sha = (Get-FileHash -LiteralPath (Join-Path $bin 'cf-unwrapper.exe')).Hash
  if (!(Select-String -SimpleMatch $sha -LiteralPath (Join-Path $bin 'NOTICES.txt') -Quiet)) {
    throw 'The bundled executable does not match NOTICES.txt.'
  }
  $project = Join-Path $temp 'project'
  New-Item -ItemType Directory -Path "$project\.kent", "$project\src\cf" | Out-Null
  Set-Content -LiteralPath "$project\.kent\project.json" -Value '{"version":1,"name":"KentFixture","git":false,"components":[{"folder":"src/cf","format":"2.21"}]}' -Encoding utf8
  Set-Content -LiteralPath "$project\src\cf\Configuration.xml" -Value '<Configuration />' -Encoding utf8
  $arguments = @(
    # Only the disposable profile and synthetic project above are passed to the test process.
    '--disable-extensions', '--disable-updates', '--disable-telemetry', '--skip-welcome', '--disable-workspace-trust',
    "--user-data-dir=`"$temp\profile`"", "--extensions-dir=`"$temp\extensions`"",
    "--extensionDevelopmentPath=`"$temp\extension`"",
    "--extensionTestsPath=`"$PSScriptRoot\vscode-host.cjs`""
    "`"$project`""
  )
  $process = Start-Process -FilePath $Code -WindowStyle Hidden -ArgumentList $arguments -PassThru -Wait `
    -Environment @{ ELECTRON_RUN_AS_NODE = $null } -RedirectStandardOutput "$temp\out.txt" -RedirectStandardError "$temp\err.txt"
  if ($process.ExitCode -ne 0 -or !(Test-Path -LiteralPath "$temp\passed.txt")) {
    Get-Content -LiteralPath "$temp\out.txt", "$temp\err.txt" -Tail 35
    Get-ChildItem -LiteralPath "$temp\profile\logs" -Recurse -Filter 'exthost.log' -ErrorAction SilentlyContinue |
      ForEach-Object { Get-Content -LiteralPath $_.FullName -Tail 35 }
    throw "Extension Host failed with exit code $($process.ExitCode)."
  }
  Get-Content -LiteralPath "$temp\passed.txt"
} finally {
  if ((Split-Path $temp -Parent) -eq [IO.Path]::GetTempPath().TrimEnd('\') -and
      (Split-Path $temp -Leaf).StartsWith('kent-vsix-')) {
    Remove-Item -LiteralPath $temp -Recurse -Force
  }
}
