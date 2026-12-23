import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
const repository = 'YzQND/QuestBoard';
const releases = 'https://github.com/' + repository + '/releases';
const error = (message, cause) => Object.assign(new Error(message, { cause }), { status: 502 });

async function download(request, url, limit, timeout) {
  try {
    const response = await request(url, { signal: AbortSignal.timeout(timeout) });
    if (!response.ok) throw Object.assign(new Error('HTTP ' + response.status), { status: response.status });
    const chunks = [];
    let bytes = 0;
    for await (const chunk of response.body) {
      bytes += chunk.length;
      if (bytes > limit) throw new Error('Download exceeds size limit');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  } catch (cause) {
    throw error('无法连接 GitHub，请稍后重试', cause);
  }
}

async function metadata(request) {
  let response;
  try {
    response = await download(request, 'https://api.github.com/repos/' + repository + '/releases/latest', 1024 * 1024, 15000);
  } catch (failure) {
    // Anonymous API quota is shared by everyone behind the same public IP.
    if (![403, 429].includes(failure.cause?.status)) throw failure;
    const redirect = await request(releases + '/latest', {
      method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(15000),
    }).catch(() => { throw failure; });
    const prefix = releases + '/tag/';
    const location = redirect.headers.get('location');
    if (redirect.status !== 302 || !location?.startsWith(prefix)) throw failure;
    const tag_name = location.slice(prefix.length);
    const name = 'QuestBoard-' + tag_name + '.zip';
    return { tag_name, assets: [{ name }, { name: name + '.sha256' }] };
  }
  try { return JSON.parse(response); }
  catch (cause) { throw error('未找到有效的正式版本', cause); }
}

export async function latestRelease(current, request = fetch) {
  const release = await metadata(request);
  const version = /^v((?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2})$/.exec(release?.tag_name)?.[1];
  if (!version || release.draft || release.prerelease || !Array.isArray(release.assets)) throw error('未找到有效的正式版本');
  return {
    version, notes: release.body || '', url: releases + '/tag/v' + version,
    available: version.localeCompare(current, 'en', { numeric: true }) > 0,
    assets: release.assets.map(({ name, digest }) => ({ name, digest })),
  };
}

// Only the package layout produced by Release.ps1 is allowed. Extract regular
// files into a fresh directory, never links or user data from the archive.
const extract = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression.FileSystem
$allowed = '^QuestBoard/(?:' +
  '\.gitignore|\.gitattributes|LICENSE|README(?:\.en)?\.md|QuestBoardFor(?:Agent|Producer)\.md|' +
  'Start-QuestBoard\.cmd|(?:agent|mcp)\.mjs|package(?:-lock)?\.json|' +
  '(?:src|dispatch|lab|lab/providers|runners|examples|scripts|docs|public|sample)/[\w-][\w.-]*\.[a-zA-Z0-9]+)$'
$archive = [IO.Compression.ZipFile]::OpenRead('update.zip')
try {
  $size = 0
  foreach ($entry in $archive.Entries) {
    if (!$entry.Name) { continue }
    $size += $entry.Length
    if ($size -gt 256MB -or $entry.FullName -cnotmatch $allowed) {
      throw 'Invalid release entry'
    }
    $file = [IO.Path]::GetFullPath($entry.FullName)
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($file))
    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $file)
  }
} finally { $archive.Dispose() }
`;

export async function prepareRelease(release, staging, request = fetch) {
  const { version, assets } = release;
  const file = 'QuestBoard-v' + version + '.zip';
  const zip = assets.find(a => a.name === file);
  const sum = assets.find(a => a.name === file + '.sha256');
  if (!zip || !sum) throw error('发布附件不完整');

  // Construct both URLs from the same official tag. Ignore URLs in release metadata.
  const base = releases + '/download/v' + version + '/';
  const checksum = await download(request, base + sum.name, 4096, 15000);
  const archive = await download(request, base + zip.name, 64 * 1024 * 1024, 120000);
  const hash = bytes => createHash('sha256').update(bytes).digest('hex');
  const sha = hash(archive);
  const parts = checksum.toString().trim().split(/\s+\*?/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== sha || parts[1] !== file ||
      (zip.digest && zip.digest.toLowerCase() !== 'sha256:' + sha) ||
      (sum.digest && sum.digest.toLowerCase() !== 'sha256:' + hash(checksum))) {
    throw error('更新包校验失败');
  }

  const root = resolve(staging, 'QuestBoard');
  await mkdir(root);
  await writeFile(join(staging, 'update.zip'), archive, { flag: 'wx' });
  try {
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', extract],
      { cwd: staging, windowsHide: true });
    const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
    if (pkg.name !== 'questboard' || pkg.version !== version) throw new Error('Unexpected package');
    const required = [
      'Start-QuestBoard.cmd', 'package-lock.json', 'QuestBoardForProducer.md',
      'src/server.mjs', 'src/service.mjs', 'src/update-host.mjs', 'src/update.mjs', 'src/update-release.mjs', 'src/chat.mjs',
      'public/index.html', 'public/board.js', 'public/update.js', 'public/button-help.js',
      'public/chat.js', 'public/chat-input.js', 'public/chat-view.js', 'public/chat.css',
    ];
    await Promise.all(required.map(file => access(join(root, file))));
  } catch (cause) {
    throw error('更新包内容不完整或版本不匹配', cause);
  }

  try {
    // Resolve npm outside the extracted tree. No archive-controlled shell arguments.
    await run('cmd.exe', ['/d', '/c', 'npm.cmd ci --prefix QuestBoard --omit=dev --ignore-scripts --install-links --no-audit --no-fund --prefer-offline'],
      { cwd: staging, windowsHide: true });
    await run(process.execPath, ['-e', "require('./node_modules/sharp');require('./node_modules/lucide');require('./node_modules/markdown-it')"],
      { cwd: root, windowsHide: true });
  } catch (cause) {
    throw error('安装新版依赖失败，请检查网络和 npm', cause);
  }
  return root;
}
