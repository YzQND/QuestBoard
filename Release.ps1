# Package working files, including reviewed changes that have not been committed.
$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression
$tracked = git ls-files --cached
if ($LASTEXITCODE -ne 0 -or !(Test-Path .git)) { throw 'Run from a Git checkout.' }
$files = @($tracked) + @('Release.ps1','runners/detect.mjs','runners/detect.test.mjs')
$files = $files | Sort-Object -Unique
foreach ($file in $files) {
    if ($file -notmatch '^(?:(?:dispatch|docs|examples|lab/providers|lab|public|runners|sample)/)*[\w.-]+\.(?:md|cmd|ps1|mjs|js|css|html|svg|png|webp|txt)$|^(?:LICENSE|\.gitignore|\.gitattributes|package(?:-lock)?\.json)$' -or
        $file -match '^\.env|\.local\.' -or !(Test-Path -LiteralPath $file -PathType Leaf)) {
        throw "Review unexpected or missing file before packaging: $file"
    }
    $item = Get-Item -Force -LiteralPath $file
    while ($item.FullName -ne $PSScriptRoot) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Link rejected: $file" }
        $item = if ($item -is [IO.DirectoryInfo]) { $item.Parent } else { $item.Directory }
        if (!$item) { throw "Outside checkout: $file" }
    }
}
$target = Join-Path $PSScriptRoot 'dist'
if (!(Test-Path $target)) { New-Item -ItemType Directory -Path $target | Out-Null }
if ((Get-Item $target).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked dist directory' }
$out = Join-Path $target ("QuestBoard-{0}.zip" -f (Get-Date -Format 'yyyyMMdd-HHmmss'))
$zip = [IO.Compression.ZipFile]::Open($out, 'Create')
try {
    foreach ($file in $files) {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $PSScriptRoot $file),"QuestBoard/$file")
    }
} finally { $zip.Dispose() }
$sha = [Security.Cryptography.SHA256]::Create()
$stream = [IO.File]::OpenRead($out)
try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
finally { $stream.Dispose(); $sha.Dispose() }
$hash + '  ' + (Split-Path $out -Leaf) | Set-Content "$out.sha256" -Encoding ascii
Write-Output $out
