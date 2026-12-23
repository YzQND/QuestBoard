# Package the current sources, including files that have not been staged.
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
Set-Location -LiteralPath $root
Add-Type -AssemblyName System.IO.Compression.FileSystem
Add-Type -AssemblyName System.IO.Compression

$files = @(
    '.gitattributes', '.gitignore', 'LICENSE', 'README.md', 'README.en.md',
    'QuestBoardForAgent.md', 'QuestBoardForProducer.md', 'Start-QuestBoard.cmd',
    'agent.mjs', 'mcp.mjs', 'package.json', 'package-lock.json',
    'scripts/Release.ps1', 'scripts/Start-Parallel-Demo.cmd', 'scripts/ue-client.py'
)
$sources = git ls-files --cached --others --exclude-standard -- src dispatch runners examples lab public docs sample
if ($LASTEXITCODE -ne 0 -or !(Test-Path .git)) { throw 'Run from a Git checkout.' }
$files += $sources | Where-Object {
    $_ -notmatch '\.local\.' -and (
        $_ -match '^(src|dispatch|runners|examples|lab|lab/providers)/[\w-][\w.-]*\.mjs$' -or
        $_ -match '^public/[\w-][\w.-]*\.(js|css|html|svg|webp)$' -or
        $_ -match '^docs/[\w-][\w.-]*\.(md|png|svg)$' -or
        $_ -match '^sample/[\w-][\w.-]*\.(webp|txt)$'
    )
}

foreach ($file in $files) {
    if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "Missing release file: $file" }
    $item = Get-Item -Force -LiteralPath $file
    while ($item.FullName -ne $root) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Link rejected: $file" }
        $item = if ($item -is [IO.DirectoryInfo]) { $item.Parent } else { $item.Directory }
        if (!$item) { throw "Outside checkout: $file" }
    }
}

$target = Join-Path $root 'dist'
if (!(Test-Path -LiteralPath $target)) { New-Item -ItemType Directory -Path $target | Out-Null }
if ((Get-Item -LiteralPath $target -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Linked dist directory' }
$version = (Get-Content -LiteralPath 'package.json' -Raw -Encoding utf8 | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Set a stable version in package.json.' }
$build = New-Item -ItemType Directory -Path (Join-Path $target (Get-Date -Format 'yyyyMMdd-HHmmss-fff'))
$out = Join-Path $build.FullName "QuestBoard-v$version.zip"
$zip = [IO.Compression.ZipFile]::Open($out, 'Create')
try {
    foreach ($file in $files) {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,(Join-Path $root $file),"QuestBoard/$file")
    }
} finally { $zip.Dispose() }
$sha = [Security.Cryptography.SHA256]::Create()
$stream = [IO.File]::OpenRead($out)
try { $hash = [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-', '') }
finally { $stream.Dispose(); $sha.Dispose() }
$hash + '  ' + (Split-Path $out -Leaf) | Set-Content -LiteralPath "$out.sha256" -Encoding ascii
Write-Output $out
