# Run from the repository root. -WriteFixtures and -WriteSkills change tracked files.
[CmdletBinding()]
param(
    [string]$Bundles = 'builds/edt111/scripts',
    [string]$Java = 'C:/Program Files/1C/1CE/components/axiom-jdk-full-25.0.4+5-x86_64/bin/java.exe',
    [string]$Plugins = 'C:/Program Files/1C/1CE/components/1c-edt-2026.2.2+21-x86_64/plugins',
    [string]$ProfilePlugins = "$env:USERPROFILE/.eclipse/org.eclipse.platform_4.38.0_*/plugins",
    [switch]$Replay,
    [switch]$HandlersOnly,
    [switch]$WriteReplay,
    [switch]$WriteSkills,
    [switch]$WriteFixtures
)
$ErrorActionPreference = 'Stop'
$work = 'builds/edt111/harness'
if (!(Test-Path -LiteralPath "$work/node_modules/jsdom/package.json")) {
    throw 'Install the offline harness dependency with npm install --ignore-scripts --prefix builds/edt111/harness jsdom@29.1.1'
}
$ai = @(Get-ChildItem -Path "$ProfilePlugins/com.e1c.edt.ai*1.1.1.v202612241433.jar")
if ($ai.Count -ne 6) {
    throw 'Expected exactly six 1.1.1 plugin JARs. Supply the active Eclipse profile with -ProfilePlugins.'
}
if (!(Test-Path -LiteralPath "$Bundles/index.43aaebaf.js") -or !(Test-Path -LiteralPath "$Bundles/chat-page.b85296a9.js")) {
    throw 'Pass the local directory containing both reviewed JS bundles with -Bundles.'
}
# Prefer the installed 1.1.1 bundles to the stock plugin bundled with EDT.
$runtime = Get-ChildItem "$Plugins/org.eclipse.compare*.jar", "$Plugins/com.google.guava*.jar",
    "$Plugins/org.eclipse.core*.jar", "$Plugins/org.eclipse.equinox*.jar", "$Plugins/org.eclipse.osgi_*.jar"
# TextSearcher needs the current Guava Predicate before older copies in the distribution.
$guava = Get-Item -LiteralPath "$Plugins/com.google.guava_33.5.0.jre.jar"
$cp = (@($guava.FullName) + $ai.FullName + $runtime.FullName + "$Plugins/*") -join ';'
& $Java -cp $cp "$PSScriptRoot/EdtBridge.java" "$work/bridge.json"
if ($LASTEXITCODE -ne 0) { throw 'EDT Java probe failed.' }
if ($Replay -or $WriteReplay -or $HandlersOnly) {
    $savedJava = $env:EDT_JAVA
    $savedCp = $env:EDT_CP
    $env:EDT_JAVA = $Java
    $env:EDT_CP = $cp
    $arguments = @()
    if ($WriteReplay) { $arguments += '--write' }
    if ($HandlersOnly) { $arguments += '--handlers-only' }
    try {
        & node --experimental-vm-modules "$PSScriptRoot/replay.cjs" $Bundles @arguments
        if ($LASTEXITCODE -ne 0) { throw 'EDT replay failed.' }
        if ($HandlersOnly) { return }
        & node --experimental-vm-modules "$PSScriptRoot/subagents.cjs" $Bundles @arguments
        if ($LASTEXITCODE -ne 0) { throw 'EDT subagent replay failed.' }
    } finally {
        $env:EDT_JAVA = $savedJava
        $env:EDT_CP = $savedCp
    }
    return
}
$options = @()
if ($WriteSkills) { $options += '--write-skills' }
if ($WriteFixtures) { $options += '--write' }
& node --experimental-vm-modules "$PSScriptRoot/record.cjs" $Bundles @options
if ($LASTEXITCODE -ne 0) { throw 'EDT web client probe failed.' }
