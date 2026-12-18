import { opendirSync } from 'node:fs';
import { key, overlap } from './paths.mjs';

// Names are project metadata only. They never select a command or load a module.
export function engineName(value = 'auto') {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 80 ||
      /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)) {
    throw Object.assign(new Error('请填写有效的开发引擎名称（最多 80 个字符）'), { status: 400 });
  }
  return value.trim();
}

// Only inspect top-level directory entries at bind time. No file contents,
// symlink targets, nested game directories or engine installations are read.
function detect(cwd) {
  if (!cwd) return 'auto';
  let dir;
  try {
    dir = opendirSync(cwd);
    const markers = new Set();
    for (let count = 0; count < 4096; count++) {
      const entry = dir.readSync();
      if (!entry) {
        const unity = markers.has('assets') && markers.has('projectsettings');
        const godot = markers.has('project.godot');
        return unity === godot ? 'auto' : unity ? 'unity' : 'godot';
      }
      const name = entry.name.toLowerCase();
      if (entry.isFile() && /^.+\.uproject$/.test(name)) return 'unreal';
      if ((entry.isFile() && name === 'project.godot') ||
          (entry.isDirectory() && ['assets', 'projectsettings'].includes(name))) markers.add(name);
    }
  } catch {
    // An unreadable or ambiguous project retains the legacy conservative lock.
  } finally {
    dir?.closeSync();
  }
  return 'auto';
}

export function engineProfile(engine, cwd) {
  const name = engineName(engine).toLowerCase();
  if (name === 'auto') return detect(cwd);
  if (/^(?:ue|unreal(?:\s*engine)?|虚幻(?:引擎)?)(?:\b|\d)/i.test(name) || /^虚幻(?:引擎)?(?:\s|$)/.test(name)) return 'unreal';
  if (/^unity(?:\b|\d)/.test(name)) return 'unity';
  if (/^godot(?:\b|\d)/.test(name)) return 'godot';
  return 'generic';
}

// "ue" remains the wire/database name of the editor grant. Keep old jobs
// and unknown auto-detected projects on the shared Unreal channel.
export const legacyChannel = ({ engineProfile } = {}) => !engineProfile || engineProfile === 'auto' || engineProfile === 'unreal';
export const channelLabel = scope => legacyChannel(scope) ? 'UE 通道' : '编辑器通道';

export function sameChannel(a, b) {
  if ((a.project != null && a.project === b.project) || (legacyChannel(a) && legacyChannel(b))) return true;
  // Adjacent games may use different engines but still share a tool cache,
  // or a non-isolated project may be nested in another project.
  const roots = scope => [scope.cwd, ...(scope.channelRoots || '').split('\n')].filter(Boolean).map(key);
  const right = roots(b);
  return roots(a).some(left => right.some(path => overlap(left, path)));
}

const unrealPackage = /\.(?:uasset|umap)$/i;
const unityPackage = /\.(?:unity|prefab|asset|mat|controller|anim|terrainlayer|unitypackage)$/i;
const godotPackage = /\.(?:scn|res)$/i;

export function needsEditor(paths, profile) {
  return paths.some(path => unrealPackage.test(path) || (profile === 'unity' && unityPackage.test(path)) ||
    (profile === 'godot' && godotPackage.test(path)));
}

// File-level reservations survive editor release and stay until integration.
// Godot text scenes (.tscn) and resources (.tres) can use normal text merges.
export function engineAsset(path) {
  return unrealPackage.test(path) || unityPackage.test(path) || godotPackage.test(path) ||
    /\.(?:ubulk|uexp|ctex|stex|pck|bundle|resource)$/i.test(path);
}
