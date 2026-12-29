#requires -Version 7
param(
  [ValidateSet('8.3.24.1819','8.3.27.2342','8.5.1.1529')]
  [string]$Version='8.3.27.2342',
  [switch]$Launch
)
# No connection parameters or pre-existing databases accepted.
$ErrorActionPreference='Stop'
$root=Split-Path -Parent $PSScriptRoot
$exe="C:\Program Files\1cv8\$Version\bin\1cv8.exe"
$engine=Join-Path $root 'dist/bin/win32-x64/cf-unwrapper.exe'
if(!(Test-Path -LiteralPath $exe) -or !(Test-Path -LiteralPath $engine)){throw 'Build the Windows package and install the selected Designer version first.'}
$id='test-'+[guid]::NewGuid().ToString('N')
$lab=Join-Path $root "builds/lab/$id"
$base=Join-Path $lab 'base'
$src=Join-Path $lab 'xml'
New-Item -ItemType Directory -Path $lab | Out-Null
New-Item -ItemType Directory -Path $base | Out-Null
$log=Join-Path $lab 'designer.log'
function Invoke-FixtureDesigner([string[]]$Params) {
  $paramsToUse=$Params+@('/DisableStartupDialogs','/DisableStartupMessages','/Out',('"'+$log+'"'))
  $proc=Start-Process -WindowStyle Hidden -FilePath $exe -WorkingDirectory $lab -ArgumentList $paramsToUse -PassThru
  if(!$proc.WaitForExit(90000)){throw "Timeout, pid $($proc.Id)"}
  if($proc.ExitCode -ne 0){Get-Content -LiteralPath $log -Tail 10; throw "Designer exited with $($proc.ExitCode)"}
}
Invoke-FixtureDesigner @('CREATEINFOBASE',('"File='+$base+';"'))
$designer=@('DESIGNER',('/F"'+$base+'"'))
Invoke-FixtureDesigner ($designer+@('/DumpConfigToFiles',('"'+$src+'"')))
$cfg=Get-Content -LiteralPath "$src\Configuration.xml" -Raw
$header=$cfg.Substring(0,$cfg.IndexOf('<Configuration uuid'))
$modules=''
foreach($i in 1..2){
  $module="KentModule$i"
  $modules+="<CommonModule>$module</CommonModule>"
  New-Item -ItemType Directory -Path "$src\CommonModules\$module\Ext" | Out-Null
  $props="<CommonModule uuid=""bc7277fd-01d7-4c18-8ef4-f19cd87e55c$i""><Properties><Name>$module</Name><Synonym/><Comment/><Global>false</Global><ClientManagedApplication>false</ClientManagedApplication><Server>true</Server><ExternalConnection>false</ExternalConnection><ClientOrdinaryApplication>false</ClientOrdinaryApplication><ServerCall>false</ServerCall><Privileged>false</Privileged><ReturnValuesReuse>DontUse</ReturnValuesReuse></Properties></CommonModule></MetaDataObject>"
  Set-Content -LiteralPath "$src\CommonModules\$module.xml" -Value ($header+$props) -Encoding utf8BOM
  Set-Content -LiteralPath "$src\CommonModules\$module\Ext\Module.bsl" -Value ("Функция ТестКента() Экспорт"+[Environment]::NewLine+" Возврат $($i+41);"+[Environment]::NewLine+'КонецФункции') -Encoding utf8BOM
}
Set-Content -LiteralPath "$src\Configuration.xml" -Value ($cfg.Replace('</ChildObjects>',"$modules</ChildObjects>")) -Encoding utf8BOM
Invoke-FixtureDesigner ($designer+@('/LoadConfigFromFiles',('"'+$src+'"'),'/UpdateDBCfg','-Dynamic-'))
if($Version -eq '8.3.27.2342'){
  & $engine import "$PSScriptRoot\fixtures\KentExt" "$lab\test.cfe"
  if($LASTEXITCODE -ne 0){throw 'Failed to build CFE'}
  Invoke-FixtureDesigner ($designer+@('/LoadCfg',('"'+$lab+'\test.cfe"'),'-Extension','KentExt'))
  Invoke-FixtureDesigner ($designer+@('/UpdateDBCfg','-Extension','KentExt','-Dynamic-'))
}
Set-Content -LiteralPath "$lab\fixture.txt" -Value $Version -Encoding utf8NoBOM
$priorId=$env:KENT_TEST_FIXTURE
$priorEngine=$env:KENT_TEST_ENGINE
$priorLaunch=$env:KENT_TEST_ENTERPRISE
Push-Location -LiteralPath $root
try{
  $env:KENT_TEST_FIXTURE=$id
  $env:KENT_TEST_ENGINE=$engine
  $env:KENT_TEST_ENTERPRISE=if($Launch){'1'}else{'0'}
  npm.cmd test -- test/project.test.ts -t 'интеграция'
  if($LASTEXITCODE -ne 0){throw "Failed. Fixture retained in $lab"}
  "Passed. Disposable fixture retained in $lab"
}finally{
  Pop-Location
  $env:KENT_TEST_FIXTURE=$priorId
  $env:KENT_TEST_ENGINE=$priorEngine
  $env:KENT_TEST_ENTERPRISE=$priorLaunch
}
