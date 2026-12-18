import { tr, message, categoryLabel, englishCategory } from './i18n.js';
import { centerRequest, esc, icon } from './ui.js';

// Only request the directory listing when opening a dialog or editing its path.
async function catalog(options) {
  try {
    const { standards, warning } = await centerRequest('/standards', options);
    return { standards, warning: warning && warning.split('。').map(message).join(tr('。', '. ')) };
  } catch (error) {
    return { standards: [], warning: tr('无法获取制作标准。', 'Could not load standards. ') + error.message };
  }
}

export function previewStandards(form) {
  const { cwd, standardsDir } = form.elements;
  const status = form.querySelector('.ac-standard-status');
  let timer, generation = 0;
  function update() {
    const current = ++generation;
    clearTimeout(timer);
    status.textContent = tr('按职能识别 Markdown 文件，如「场景美术制作标准.md」。', 'Name each Markdown file after its role, e.g. Environment Art.md.');
    if (!cwd.value.trim()) return;
    timer = setTimeout(async () => {
      if (!form.isConnected) return;
      const { standards, warning } = await catalog({
        project: Number(form.dataset.project), cwd: cwd.value.trim(), standardsDir: standardsDir.value.trim(),
      });
      if (!form.isConnected || generation !== current) return;
      const names = standards.map(doc => categoryLabel(doc.name)).join(tr('、', ', '));
      status.textContent = [names && tr(`已识别 ${standards.length} 份制作标准 · ${names}`, `Standards found · ${standards.length} · ${names}`), warning]
        .filter(Boolean).join(tr('。', '. ')) || tr('未找到制作标准。请按「职能制作标准.md」命名文件。', 'No standards found. Use role names such as Programming.md.');
    }, 300);
  }
  cwd.addEventListener('input', update);
  standardsDir.addEventListener('input', update);
  update();
}

function choice(doc, main = false) {
  const name = esc(categoryLabel(doc.name));
  return `<label title="${esc(doc.path)}">
    <input type="checkbox" value="${esc(doc.name)}" ${main ? 'id="standard-main"' : ''} ${doc.path ? '' : 'disabled'}>
    <span>${main ? tr(`注入「${name}」制作标准`, `Include standards for ${name}`) : name}${doc.path ? '' : ` <small>${tr('未找到对应文件', 'No matching file')}</small>`}</span>
  </label>`;
}

// Each dispatch or manual prompt has its own selection. Replacing the ticket or
// claim scope always starts with unchecked boxes, even for the same category.
export function bindStandards(parent, project, category = '') {
  const box = parent.querySelector('.standards');
  const manual = box.hasAttribute('data-copy');
  let result;
  function render(next) {
    category = next;
    if (!result) return;
    const { standards, warning } = result;
    if (manual && !standards.length) return;
    // Prefer an exact file name before falling back to the same role in the other language.
    const main = standards.find(doc => doc.name.toLowerCase() === category.toLowerCase())
      ?? standards.find(doc => englishCategory(doc.name).toLowerCase() === englishCategory(category).toLowerCase());
    const others = standards.filter(doc => doc !== main);
    box.hidden = false;
    box.innerHTML = `
      ${manual ? `<small>${tr('随接单指令复制', 'Include in copied instructions')}</small>` : ''}
      ${category ? choice(main || { name: category, path: '' }, true) : ''}
      ${others.length ? `<details>
        <summary>${icon('ChevronRight', 14)}${category ? tr('其他标准', 'Other standards') : tr('选择制作标准', 'Choose standards')}<span></span></summary>
        <div>${others.map(doc => choice(doc)).join('')}</div>
      </details>` : ''}
      ${warning ? `<small>${esc(warning)}</small>` : ''}`;
    box._standards = main ? [main, ...others] : others;
    const details = box.querySelector('details');
    details?.addEventListener('change', () => {
      const selected = [...details.querySelectorAll(':checked')].map(input => input.value);
      details.querySelector('summary span').textContent = selected.length ? tr('已选 ', 'Selected · ') + selected.map(categoryLabel).join(tr('、', ', ')) : '';
    });
  }
  if (project) catalog({ project }).then(data => {
    if (!box.isConnected) return;
    result = data;
    render(category);
  });
  return render;
}

export function selectedStandards(parent) {
  const box = parent.querySelector('.standards');
  if (!box?._standards) return [];
  const names = new Set([...box.querySelectorAll(':checked')].map(input => input.value));
  return box._standards.filter(doc => names.has(doc.name));
}
