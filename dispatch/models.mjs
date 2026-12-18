import { ensure } from './queue.mjs';

// Only expose picker values, never the provider's raw configuration.
function option({ id, name }) {
  if (typeof id !== 'string' || !id.trim() || id.length > 256 || /[\x00-\x1f]/.test(id)) {
    throw new Error('Invalid option');
  }
  return { id, name: typeof name === 'string' && name ? name : id };
}

const supports = (model, effort) => model?.efforts.some(item => item.id === effort);

export async function readCatalog(provider, cwd) {
  ensure(provider, '执行平台无效', 400);
  if (!provider.catalog) return { models: [], defaultModel: '', defaultEffort: '' };
  try {
    const data = await provider.catalog({ cwd });
    const models = data.models.map(item => {
      const model = { ...option(item), efforts: (item.efforts ?? []).map(option) };
      model.defaultEffort = supports(model, item.defaultEffort) ? item.defaultEffort : '';
      return model;
    });
    const current = models.find(m => m.id === data.defaultModel);
    const defaultEffort = supports(current, data.defaultEffort) ? data.defaultEffort : current?.defaultEffort ?? '';
    return { models, defaultModel: current?.id ?? '', defaultEffort };
  } catch (error) {
    ensure(false, error?.safe ? error.message : '读取模型列表失败，请检查执行平台后重试', 503);
  }
}

// Keep the project's default references live. Resolve them once for each queued job.
export function selectModel(catalog, { model = '', effort = '' }, forJob) {
  ensure(typeof model === 'string' && typeof effort === 'string', '模型或思考深度格式无效', 400);
  const entry = catalog.models.find(m => m.id === (model || catalog.defaultModel));
  ensure(!model || entry, '所选模型已不可用，请重新选择', 400);
  ensure(!effort || supports(entry, effort), '所选模型不支持此思考深度，请重新选择', 400);
  if (!forJob || !entry) return { model, effort };
  const fallback = entry.id === catalog.defaultModel ? catalog.defaultEffort : entry.defaultEffort;
  return { model: entry.id, effort: effort || fallback };
}
