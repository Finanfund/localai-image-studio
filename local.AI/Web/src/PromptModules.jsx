import React, { useState } from 'react';
import { uid } from './api';
import './prompt.css';

const clipboardKey = 'localai.prompt-modules.clipboard';
const moduleLimit = 256;
let pageClipboard = [];

function validItems(value) {
  return Array.isArray(value) ? value.filter(item => item && typeof item.text === 'string') : [];
}

export default function PromptModules({ modules = [], dual = false, onChange, onDual, merged }) {
  const [selected, setSelected] = useState(() => new Set(modules.length ? [modules[0].id] : []));
  const [notice, setNotice] = useState('');
  const chosen = modules.filter(module => selected.has(module.id));
  const update = (id, patch) => onChange(modules.map(module => module.id === id ? { ...module, ...patch } : module));
  const toggleSelection = id => setSelected(previous => {
    const next = new Set(previous);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const add = () => {
    if (modules.length >= moduleLimit) return;
    const module = { id: uid(), title: '新模块', text: '', enabled: true };
    onChange([...modules, module]);
    setSelected(previous => new Set([...previous, module.id]));
  };
  const move = (index, direction) => {
    const target = index + direction;
    if (target < 0 || target >= modules.length) return;
    const next = [...modules];
    [next[index], next[target]] = [next[target], next[index]];
    onChange(next);
  };
  const copy = async () => {
    const items = chosen.map(({ title, text, enabled }) => ({ title, text, enabled }));
    if (!items.length) return;
    pageClipboard = items;
    const serialized = JSON.stringify({ localai_prompt_modules: items });
    try { localStorage.setItem(clipboardKey, serialized); } catch { /* In-page clipboard remains available. */ }
    try { await navigator.clipboard?.writeText(serialized); } catch { /* HTTP and denied permissions use the fallback. */ }
    setNotice(`已复制 ${items.length} 个模块，可在其他项目中粘贴。`);
  };
  const paste = async () => {
    let items = pageClipboard;
    try {
      const stored = validItems(JSON.parse(localStorage.getItem(clipboardKey) || '{}').localai_prompt_modules);
      if (stored.length) items = stored;
    } catch { /* Storage may be unavailable. */ }
    try {
      const system = validItems(JSON.parse(await navigator.clipboard.readText()).localai_prompt_modules);
      if (system.length) items = system;
    } catch { /* Use the persistent or in-page clipboard. */ }
    if (!items.length) { setNotice('剪贴板中没有可粘贴的模块。'); return; }
    let added;
    onChange((current) => {
      if (current.length + items.length > moduleLimit) {
        added = [];
        return current;
      }
      const existing = new Set(current.map(module => String(module.title).trim()));
      added = items.map(item => {
        const base = String(item.title || '复制的模块').trim().slice(0, 80) || '复制的模块';
        let title = base, index = 1;
        while (existing.has(title)) {
          const suffix = ` (${index++})`;
          title = base.slice(0, 80 - suffix.length) + suffix;
        }
        existing.add(title);
        return { id: uid(), title, text: item.text.slice(0, 12000), enabled: item.enabled !== false };
      });
      return [...current, ...added];
    });
    if (!added) return;
    if (!added.length) { setNotice(`每个项目最多 ${moduleLimit} 个模块，本次粘贴超过上限。`); return; }
    setSelected(previous => new Set([...previous, ...added.map(module => module.id)]));
    setNotice(`已粘贴 ${added.length} 个模块。`);
  };
  const remove = () => {
    onChange(modules.filter(module => !selected.has(module.id)));
    setSelected(new Set());
  };
  const preview = merged ?? modules.filter(module => module.enabled && module.text).map(module => module.text).join('\n');

  return <div className="prompt-modules">
    <div className="pm-toolbar">
      <button type="button" className="pm-primary" disabled={modules.length >= moduleLimit} onClick={add}>＋ 新模块</button>
      <button type="button" onClick={copy} disabled={!chosen.length}>复制</button>
      <button type="button" onClick={paste}>粘贴</button>
      <button type="button" onClick={remove} disabled={!chosen.length}>删除选中</button>
      <button type="button" disabled={!modules.length} onClick={() => setSelected(chosen.length === modules.length ? new Set() : new Set(modules.map(module => module.id)))}>{modules.length > 0 && chosen.length === modules.length ? '全不选' : '全选'}</button>
      <button type="button" aria-pressed={dual} onClick={() => onDual(!dual)}>{dual ? '单栏模式' : '双栏模式'}</button>
    </div>
    <div className="pm-chips" aria-label="提示词模块">
      {modules.map((module, index) => <div key={module.id} className="pm-chip" data-enabled={!!module.enabled} data-open={selected.has(module.id)}>
        <button type="button" className="pm-toggle" aria-label={`${module.enabled ? '停用' : '启用'} ${module.title}`} aria-pressed={!!module.enabled} onClick={() => update(module.id, { enabled: !module.enabled })}>{module.enabled ? '＋' : '－'}</button>
        <button type="button" className="pm-select" aria-pressed={selected.has(module.id)} onClick={() => toggleSelection(module.id)}>{module.title || '未命名模块'}</button>
        <span className="pm-move">
          <button type="button" aria-label={`将 ${module.title} 前移`} disabled={index === 0} onClick={() => move(index, -1)}>‹</button>
          <button type="button" aria-label={`将 ${module.title} 后移`} disabled={index === modules.length - 1} onClick={() => move(index, 1)}>›</button>
        </span>
      </div>)}
    </div>
    <div className="pm-info" aria-live="polite">{notice || `模块 ${modules.length} · 启用 ${modules.filter(module => module.enabled).length} · 展开编辑 ${chosen.length}。启用状态决定是否参与合并，选中状态用于编辑。`}</div>
    <div className="pm-editors" data-dual={!!dual}>
      {chosen.length ? chosen.map(module => <section className="pm-card" key={module.id}>
        <div className="pm-card-label">模块 {modules.indexOf(module) + 1} · {module.enabled ? '本轮启用' : '本轮停用'}</div>
        <input aria-label="模块名称" value={module.title} onChange={event => update(module.id, { title: event.target.value })} placeholder="模块名称" />
        <textarea aria-label={`${module.title || '模块'}内容`} value={module.text} onChange={event => update(module.id, { text: event.target.value })} placeholder="输入提示词…" />
      </section>) : <div className="pm-empty">{modules.length ? '点击上方模块名称展开编辑，可同时选择多个模块。' : '暂无模块，点击“＋ 新模块”添加。'}</div>}
    </div>
    <details className="pm-preview">
      <summary>查看合并后的提示词（{String(preview).length.toLocaleString()} 字符）</summary>
      <textarea aria-label="合并后的提示词预览" readOnly value={preview} />
    </details>
  </div>;
}
