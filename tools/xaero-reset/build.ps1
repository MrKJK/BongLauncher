param(
    [string]$Jdk = 'C:\Program Files\Java\jdk-21',
    [string]$Libraries = "$env:APPDATA\BongLauncher\game\libraries"
)
$ErrorActionPreference = 'Stop'
Push-Location -LiteralPath (Join-Path $PSScriptRoot '..\..')
try {
    $classPath = @(
        (Join-Path $Libraries 'net\neoforged\fancymodloader\loader\4.0.45\loader-4.0.45.jar'),
        (Join-Path $Libraries 'net\neoforged\mergetool\2.0.0\mergetool-2.0.0-api.jar')
    ) -join ';'
    $output = Join-Path 'out' ('map-reset-' + [guid]::NewGuid())
    $classes = Join-Path $output 'classes'
    $tests = Join-Path $output 'tests'
    $name = 'bong-map-reset-1.0.0.jar'
    $jar = Join-Path $output $name
    & "$Jdk\bin\javac.exe" --release 21 -encoding UTF-8 -proc:none -cp $classPath -d $classes "$PSScriptRoot\BongMapReset.java" "$PSScriptRoot\MapArchive.java"
    if ($LASTEXITCODE) { throw 'Client mod compilation failed' }
    & "$Jdk\bin\jar.exe" --create --date=2026-12-21T00:00:00Z --file $jar -C $classes . -C $PSScriptRoot META-INF/neoforge.mods.toml
    if ($LASTEXITCODE) { throw 'Jar packaging failed' }
    & "$Jdk\bin\javac.exe" --release 21 -encoding UTF-8 -proc:none -cp $jar -d $tests "$PSScriptRoot\MapArchiveTest.java"
    if ($LASTEXITCODE) { throw 'Test compilation failed' }
    & "$Jdk\bin\java.exe" -Xverify:all -cp "$tests;$jar;$classPath" kr.bongbongli.mapreset.MapArchiveTest
    if ($LASTEXITCODE) { throw 'Archive test failed' }
    Copy-Item -LiteralPath $jar -Destination (Join-Path 'pack\mods' $name)
} finally {
    Pop-Location
}
