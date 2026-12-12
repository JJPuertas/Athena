$ErrorActionPreference = 'Stop'
$client = Join-Path $PSScriptRoot '..\client'
$version = (Get-Content -LiteralPath (Join-Path $client 'package.json') -Raw | ConvertFrom-Json).version
$output = Join-Path $client 'release'
$installer = "ATHENA Fork Setup $version.exe"
$files = @(Get-ChildItem -LiteralPath $output -Filter '*.exe' -File)
if ($files.Count -ne 1 -or $files[0].Name -cne $installer) {
    throw "Expected a single Windows installer named $installer"
}
foreach ($name in @($installer, 'win-unpacked\ATHENA Fork.exe')) {
    $file = Get-Item -LiteralPath (Join-Path $output $name)
    if (!$file.Length -or $file.VersionInfo.ProductName -cne 'ATHENA Fork' -or
        $file.VersionInfo.ProductVersion -cne $version -or $file.VersionInfo.FileVersion -cne $version) {
        throw "Unexpected Windows metadata in $name. Expected ATHENA Fork $version"
    }
}
# Electron reads the application version from the package inside app.asar.
$archive = Join-Path $output 'win-unpacked\resources\app.asar'
$check = @"
const [client, archive, expected] = process.argv.slice(1);
const asar = require(require.resolve('@electron/asar', {paths: [client]}));
const metadata = JSON.parse(asar.extractFile(archive, 'package.json'));
if (metadata.name !== 'athena-fork' || metadata.version !== expected) {
  throw Error('Packaged identity or version differs from the release manifest');
}
"@
& node.exe -e $check $client $archive $version
if ($LASTEXITCODE -ne 0) { throw 'Packaged metadata verification failed' }
Write-Output "Verified ATHENA Fork $version in the installer, Windows app and Electron package."
