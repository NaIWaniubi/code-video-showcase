/* Shared, dependency-free UI runtime for the CVS workbench. */
(() => {
  'use strict';

  const dictionary = {
    'zh-CN': {
      'app.name': 'code-video-showcase',
      'app.workbench': '创作工作台',
      'action.openStudio': '打开 Studio',
      'action.commands': '命令面板',
      'action.theme': '切换主题',
      'nav.home': '首页',
      'nav.studio': 'Studio',
      'status.local': '本地运行',
    },
  };
  const shortcuts = new Map();
  const customCommands = new Map();
  let commandIndex = 0;
  let commandItems = [];

  const cloneState = (value) => {
    if (typeof structuredClone === 'function') return structuredClone(value);
    return JSON.parse(JSON.stringify(value));
  };
  const stateBytes = (value) => {
    const text = JSON.stringify(value) || '';
    let bytes = 0;
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      if (code < 0x80) bytes += 1;
      else if (code < 0x800) bytes += 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) { bytes += 4; i++; }
      else bytes += 3;
    }
    return bytes;
  };

  class EditStack {
    constructor({ limit = 80, maxBytes = 8 * 1024 * 1024, clone = cloneState } = {}) {
      this.limit = Math.max(1, Math.floor(Number(limit) || 80));
      this.maxBytes = Math.max(1, Math.floor(Number(maxBytes) || 8 * 1024 * 1024));
      this.clone = clone;
      this.past = [];
      this.future = [];
      this.currentState = null;
      this.historyBytes = 0;
    }

    setInitial(state) {
      this.currentState = this.clone(state);
      this.past = [];
      this.future = [];
      this.historyBytes = 0;
      return this;
    }

    update(label, state) {
      const next = this.clone(state);
      if (JSON.stringify(next) === JSON.stringify(this.currentState)) return false;
      const entry = { label: String(label || '编辑'), state: this.clone(this.currentState), bytes: stateBytes(this.currentState) };
      this.past.push(entry);
      this.historyBytes += entry.bytes;
      this.future = [];
      this.currentState = next;
      this.trim();
      return true;
    }

    undo() {
      if (!this.past.length) return null;
      const entry = this.past.pop();
      this.future.push({ label: entry.label, state: this.clone(this.currentState), bytes: stateBytes(this.currentState) });
      this.currentState = this.clone(entry.state);
      this.recount();
      return this.clone(this.currentState);
    }

    redo() {
      if (!this.future.length) return null;
      const entry = this.future.pop();
      this.past.push({ label: entry.label, state: this.clone(this.currentState), bytes: stateBytes(this.currentState) });
      this.currentState = this.clone(entry.state);
      this.trim();
      return this.clone(this.currentState);
    }

    current() { return this.clone(this.currentState); }
    canUndo() { return this.past.length > 0; }
    canRedo() { return this.future.length > 0; }
    get size() { return this.past.length; }
    get bytes() { return this.historyBytes; }

    clear() {
      this.past = [];
      this.future = [];
      this.historyBytes = 0;
    }

    recount() {
      this.historyBytes = [...this.past, ...this.future].reduce((sum, entry) => sum + entry.bytes, 0);
    }

    trim() {
      while (this.past.length + this.future.length > this.limit) {
        const removed = this.past.length ? this.past.shift() : this.future.pop();
        this.historyBytes -= removed.bytes;
      }
      while ((this.past.length || this.future.length) && this.historyBytes > this.maxBytes) {
        const removed = this.past.length ? this.past.shift() : this.future.pop();
        this.historyBytes -= removed.bytes;
      }
      this.recount();
    }
  }

  const editStack = new EditStack();
  let projectScopeState = { projectId: 'default', epoch: 0 };
  const projectScope = {
    set(projectId) {
      projectScopeState = { projectId: String(projectId || 'default'), epoch: projectScopeState.epoch + 1 };
      return { ...projectScopeState };
    },
    get() { return { ...projectScopeState }; },
    isCurrent(scope) {
      return Boolean(scope && scope.projectId === projectScopeState.projectId && scope.epoch === projectScopeState.epoch);
    },
  };

  function createAutosaver({ save, delay = 800, onStatus = () => {} } = {}) {
    if (typeof save !== 'function') throw new TypeError('createAutosaver requires save(spec)');
    let timer = null;
    let pending = null;
    let draining = null;
    let currentSave = null;
    let sequence = 0;
    const emit = (status, detail) => { try { onStatus(status, detail); } catch { /* observer must not break saving */ } };
    const isConflict = (error) => Number(error?.status) === 409 || error?.code === 'E_VERSION_CONFLICT';

    function armTimer() {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; void flush(); }, Math.max(0, Number(delay) || 0));
    }

    function schedule(spec) {
      pending = { spec: cloneState(spec), sequence: ++sequence, retries: 0 };
      armTimer();
      return pending.sequence;
    }

    async function flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      if (draining) return draining;
      draining = (async () => {
        let last = { ok: true, skipped: true };
        while (pending) {
          if (timer) { clearTimeout(timer); timer = null; }
          const job = pending;
          pending = null;
          emit('saving', job.spec);
          const task = (async () => {
            try {
              const result = await save(cloneState(job.spec));
              if (job.sequence === sequence) emit('saved', result);
              return job.sequence === sequence ? { ok: true, result } : { ok: true, stale: true, result };
            } catch (error) {
              emit('error', error);
              if (isConflict(error) && job.sequence === sequence && !pending && (job.retries || 0) < 1) {
                pending = { ...job, retries: (job.retries || 0) + 1 };
                armTimer();
              }
              return { ok: false, error };
            }
          })();
          currentSave = task;
          try { last = await task; }
          finally { if (currentSave === task) currentSave = null; }
        }
        return last;
      })().finally(() => { draining = null; });
      return draining;
    }

    function cancel() {
      sequence++;
      pending = null;
      if (timer) clearTimeout(timer);
      timer = null;
      return { ok: true, cancelled: true };
    }

    return {
      schedule,
      flush,
      cancel,
      get pending() { return pending; },
      get inFlight() { return currentSave || draining; },
    };
  }

  function createDraftStore({ storage = null, prefix = 'cvs-project-draft' } = {}) {
    const target = storage || (typeof localStorage === 'undefined' ? null : localStorage);
    const key = (projectId) => `${prefix}:${projectId || 'default'}`;
    return {
      key,
      write(projectId, spec) {
        if (!target) return { ok: false, error: new Error('localStorage unavailable') };
        try { target.setItem(key(projectId), JSON.stringify(spec)); return { ok: true }; }
        catch (error) { return { ok: false, error }; }
      },
      read(projectId) {
        if (!target) return null;
        try {
          const raw = target.getItem(key(projectId));
          return raw ? JSON.parse(raw) : null;
        } catch { return null; }
      },
      remove(projectId) {
        if (!target) return { ok: false, error: new Error('localStorage unavailable') };
        try { target.removeItem(key(projectId)); return { ok: true }; }
        catch (error) { return { ok: false, error }; }
      },
    };
  }

  function friendlyError(error, { action = '操作', status = null } = {}) {
    const detail = String(error?.stack || error?.message || error || 'unknown error');
    const code = Number(error?.status || status || 0);
    if (error?.name === 'AbortError') {
      return { message: `${action}已取消。`, nextStep: '如需继续，请重新执行。', detail };
    }
    if (error instanceof TypeError || /failed to fetch|networkerror|econnrefused|enotfound/i.test(detail)) {
      return { message: `${action}失败：无法连接到本地服务。`, nextStep: '检查服务是否已启动，然后重试。', detail };
    }
    if (code === 404) return { message: `${action}失败：内容不存在或已被清理。`, nextStep: '返回项目列表，或重新发起构建。', detail };
    if (code === 400 || code === 422) return { message: `${action}失败：提交内容未通过校验。`, nextStep: '检查标红字段或项目内容后重试。', detail };
    if (code === 401 || code === 403) return { message: `${action}失败：当前请求没有权限。`, nextStep: '检查本地服务配置后重试。', detail };
    if (code === 413) return { message: `${action}失败：内容超过大小限制。`, nextStep: '缩减内容后重试。', detail };
    if (code === 429) return { message: `${action}失败：构建队列已满。`, nextStep: '等待当前任务完成，或先取消不需要的任务。', detail };
    if (code >= 500) return { message: `${action}失败：本地服务暂时不可用。`, nextStep: '稍后重试；若持续失败，请查看技术详情。', detail };
    return { message: `${action}暂时未完成。`, nextStep: '请重试；若持续失败，请查看技术详情。', detail };
  }

  function shouldBlockUnload(state = {}) {
    return Boolean(state.dirty || state.saveStatus === 'saving' || state.saveStatus === 'error');
  }

  function registerCommand(command) {
    if (!command?.id || !command?.label || typeof command.run !== 'function') return () => {};
    const normalized = { ...command, id: String(command.id), label: String(command.label), group: String(command.group || '动作') };
    customCommands.set(normalized.id, normalized);
    return () => { if (customCommands.get(normalized.id) === normalized) customCommands.delete(normalized.id); };
  }

  function listCommands() {
    return [...customCommands.values()].map((command) => ({ ...command }));
  }

  function onEdit(handler) {
    const listener = (event) => handler(event.detail, event);
    window.addEventListener('cvs:edit', listener);
    return () => window.removeEventListener('cvs:edit', listener);
  }

  const t = (key) => dictionary['zh-CN'][key] || key;
  const isEditable = (target) => Boolean(target?.closest?.('input, textarea, select, [contenteditable="true"]'));

  function applyI18n(root = document) {
    for (const node of root.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
    for (const node of root.querySelectorAll('[data-i18n-aria]')) node.setAttribute('aria-label', t(node.dataset.i18nAria));
  }

  function getTheme() {
    try { return localStorage.getItem('cvs-theme') === 'light' ? 'light' : 'dark'; }
    catch { return 'dark'; }
  }

  function syncThemeButtons() {
    const theme = document.documentElement.dataset.theme || 'dark';
    for (const button of document.querySelectorAll('[data-theme-toggle]')) {
      button.setAttribute('aria-label', theme === 'dark' ? '切换到亮色主题' : '切换到暗色主题');
      button.setAttribute('title', button.getAttribute('aria-label'));
      const use = button.querySelector('use');
      if (use) use.setAttribute('href', theme === 'dark' ? '/lib/ui/icons.svg#icon-sun' : '/lib/ui/icons.svg#icon-moon');
    }
  }

  function setTheme(theme) {
    const next = theme === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem('cvs-theme', next); } catch { /* storage is optional */ }
    syncThemeButtons();
    window.dispatchEvent(new CustomEvent('cvs:theme', { detail: { theme: next } }));
    return next;
  }

  function toggleTheme() { return setTheme(getTheme() === 'dark' ? 'light' : 'dark'); }

  function ensureToastStack() {
    let stack = document.querySelector('.cv-toast-stack');
    if (!stack) {
      stack = document.createElement('div');
      stack.className = 'cv-toast-stack';
      stack.setAttribute('aria-live', 'polite');
      stack.setAttribute('aria-relevant', 'additions');
      document.body.appendChild(stack);
    }
    return stack;
  }

  function toast(message, options = {}) {
    const text = String(message ?? '');
    const kind = options.kind || (options.error ? 'error' : 'info');
    const item = document.createElement('div');
    item.className = `cv-toast${kind === 'error' ? ' cv-toast--error' : kind === 'success' ? ' cv-toast--success' : ''}`;
    item.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'icon icon--sm');
    icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', `/lib/ui/icons.svg#icon-${kind === 'error' ? 'alert' : kind === 'success' ? 'check' : 'sparkles'}`);
    icon.appendChild(use);
    const body = document.createElement('div');
    body.className = 'cv-toast__message';
    body.textContent = text;
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'cv-toast__close';
    close.setAttribute('aria-label', '关闭提示');
    close.innerHTML = '<svg class="icon icon--sm" aria-hidden="true"><use href="/lib/ui/icons.svg#icon-close"></use></svg>';
    const remove = () => item.remove();
    close.addEventListener('click', remove);
    item.append(icon, body, close);
    ensureToastStack().appendChild(item);
    const duration = Number.isFinite(options.duration) ? options.duration : 3200;
    if (duration > 0) setTimeout(remove, duration);
    return remove;
  }

  function normalizeCombo(combo) {
    return String(combo).toLowerCase().replace(/⌘|cmd|meta/g, 'ctrl').replace(/\s+/g, '');
  }

  function comboMatches(event, combo) {
    const expected = normalizeCombo(combo).split('+');
    const key = expected[expected.length - 1];
    const needCtrl = expected.includes('ctrl');
    const needAlt = expected.includes('alt') || expected.includes('option');
    const needShift = expected.includes('shift');
    const modifier = needCtrl ? (event.ctrlKey || event.metaKey) : (!event.ctrlKey && !event.metaKey);
    return event.key.toLowerCase() === key && modifier && event.altKey === needAlt && event.shiftKey === needShift;
  }

  function registerShortcut(combo, handler, options = {}) {
    const normalized = normalizeCombo(combo);
    const list = shortcuts.get(normalized) || [];
    list.push({ handler, options });
    shortcuts.set(normalized, list);
    return () => {
      const current = shortcuts.get(normalized) || [];
      shortcuts.set(normalized, current.filter((entry) => entry.handler !== handler));
    };
  }

  function onShortcut(event) {
    if (event.defaultPrevented || event.isComposing) return false;
    for (const [combo, entries] of shortcuts) {
      if (!comboMatches(event, combo)) continue;
      const entry = entries[entries.length - 1];
      if (!entry) continue;
      if (isEditable(event.target) && combo !== 'ctrl+k' && !entry.options.allowInEditable) continue;
      const result = entry.handler(event);
      if (result === false) return false;
      event.preventDefault();
      return true;
    }
    return false;
  }

  let shortcutsInstalled = false;
  function installShortcuts() {
    if (shortcutsInstalled) return;
    shortcutsInstalled = true;
    registerShortcut('Ctrl+K', openCommand);
    registerShortcut('Ctrl+Z', (event) => runHistory('undo', event), { allowInEditable: true });
    registerShortcut('Ctrl+Shift+Z', (event) => runHistory('redo', event), { allowInEditable: true });
    registerShortcut('Ctrl+Y', (event) => runHistory('redo', event), { allowInEditable: true });
  }

  function ensureCommand() {
    const existing = document.querySelector('#cv-command');
    if (existing) return existing;
    const dialog = document.createElement('dialog');
    dialog.id = 'cv-command';
    dialog.className = 'cv-dialog cv-command';
    dialog.setAttribute('aria-label', '命令面板');
    dialog.innerHTML = `
      <div class="cv-command__search">
        <svg class="icon" aria-hidden="true"><use href="/lib/ui/icons.svg#icon-search"></use></svg>
        <input type="search" role="combobox" aria-autocomplete="list" aria-expanded="false" aria-controls="cv-command-list" aria-label="搜索命令" autocomplete="off">
        <kbd>Esc</kbd>
      </div>
      <div id="cv-command-list" class="cv-command__list" role="listbox" aria-label="命令"></div>`;
    dialog.addEventListener('click', (event) => { if (event.target === dialog) closeCommand(); });
    dialog.addEventListener('close', () => {
      dialog.querySelector('input')?.setAttribute('aria-expanded', 'false');
      dialog.classList.remove('cv-dialog--fallback');
      document.body.classList.remove('cv-modal-open');
    });
    dialog.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') { event.preventDefault(); closeCommand(); }
      if (event.key !== 'Tab') return;
      const focusable = [...dialog.querySelectorAll('input, button, [href], [tabindex]:not([tabindex="-1"])')].filter((node) => !node.disabled);
      if (!focusable.length) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
    });
    const input = dialog.querySelector('input');
    const list = dialog.querySelector('.cv-command__list');
    input.addEventListener('input', () => renderCommands(input.value));
    input.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        commandIndex = (commandIndex + delta + commandItems.length) % Math.max(1, commandItems.length);
        updateCommandSelection();
      } else if (event.key === 'Enter') {
        event.preventDefault();
        commandItems[commandIndex]?.run();
        closeCommand();
      }
    });
    list.addEventListener('click', (event) => {
      const option = event.target.closest('[data-command-index]');
      if (!option) return;
      commandItems[Number(option.dataset.commandIndex)]?.run();
      closeCommand();
    });
    list.addEventListener('pointermove', (event) => {
      const option = event.target.closest('[data-command-index]');
      if (!option) return;
      commandIndex = Number(option.dataset.commandIndex);
      updateCommandSelection();
    });
    document.body.appendChild(dialog);
    return dialog;
  }

  function getCommands() {
    const commands = [
      { label: '打开首页', group: '导航', icon: 'home', run: () => { window.location.href = '/app/'; } },
      { label: '打开 Studio', group: '导航', icon: 'studio', run: () => { window.location.href = '/app/studio/'; } },
      { label: '打开向导', group: '导航', icon: 'wizard', run: () => { window.location.href = '/app/wizard/'; } },
      { label: '打开剧本', group: '导航', icon: 'script', run: () => { window.location.href = '/app/script/'; } },
      { label: '打开画布', group: '导航', icon: 'canvas', run: () => { window.location.href = '/app/canvas/'; } },
      { label: '打开帧预览', group: '导航', icon: 'frames', run: () => { window.location.href = '/app/frames/'; } },
      { label: '打开版本', group: '导航', icon: 'versions', run: () => { window.location.href = '/app/versions/'; } },
      { label: '打开评审', group: '导航', icon: 'review', run: () => { window.location.href = '/app/review/'; } },
      { label: '打开证书复核', group: '导航', icon: 'verify', run: () => { window.location.href = '/app/verify/'; } },
    ];
    for (const button of document.querySelectorAll('.nav-item[data-panel]')) {
      commands.push({
        label: `Studio · ${button.textContent.trim().replace(/^\d+\s*/, '')}`,
        group: 'Studio 面板',
        icon: button.dataset.panel,
        run: () => button.click(),
      });
    }
    commands.push({ label: '切换亮/暗主题', group: '动作', icon: 'sun', run: toggleTheme });
    commands.push(...listCommands());
    return commands;
  }

  function escapeHtml(value) {
    return String(value).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  }

  function renderCommands(query = '') {
    const dialog = ensureCommand();
    const list = dialog.querySelector('.cv-command__list');
    const input = dialog.querySelector('input');
    const q = query.trim().toLowerCase();
    commandItems = getCommands().filter((item) => !q || `${item.label} ${item.group} ${item.keywords || ''}`.toLowerCase().includes(q));
    commandIndex = 0;
    list.innerHTML = '';
    if (!commandItems.length) {
      input.removeAttribute('aria-activedescendant');
      list.innerHTML = '<div class="cv-command__empty">没有匹配的命令</div>';
      return;
    }
    commandItems.forEach((item, index) => {
      const option = document.createElement('div');
      option.id = `cv-command-option-${index}`;
      option.className = 'cv-command__item';
      option.dataset.commandIndex = String(index);
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', index === 0 ? 'true' : 'false');
      option.innerHTML = `<svg class="icon" aria-hidden="true"><use href="/lib/ui/icons.svg#icon-${escapeHtml(item.icon || 'settings')}"></use></svg><span>${escapeHtml(item.label)}</span><small>${escapeHtml(item.group)}</small>`;
      list.appendChild(option);
    });
    updateCommandSelection();
  }

  function updateCommandSelection() {
    const dialog = ensureCommand();
    const input = dialog.querySelector('input');
    for (const option of dialog.querySelectorAll('[data-command-index]')) {
      const active = Number(option.dataset.commandIndex) === commandIndex;
      option.setAttribute('aria-selected', active ? 'true' : 'false');
      if (active) {
        input.setAttribute('aria-activedescendant', option.id);
        option.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function openCommand() {
    const dialog = ensureCommand();
    if (dialog.open) return;
    renderCommands('');
    const input = dialog.querySelector('input');
    input.setAttribute('aria-expanded', 'true');
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else {
      dialog.classList.add('cv-dialog--fallback');
      dialog.setAttribute('open', '');
      dialog.setAttribute('aria-modal', 'true');
      document.body.classList.add('cv-modal-open');
      // Fallback overlay has no native dialog Esc-cancel: focus synchronously so a keydown
      // right after open bubbles to the dialog's Esc handler instead of landing on body.
      input.focus();
    }
    requestAnimationFrame(() => input.focus());
  }

  function closeCommand() {
    const dialog = ensureCommand();
    if (typeof dialog.close === 'function' && dialog.open) dialog.close();
    else {
      dialog.removeAttribute('open');
      dialog.removeAttribute('aria-modal');
      dialog.classList.remove('cv-dialog--fallback');
      document.body.classList.remove('cv-modal-open');
      dialog.querySelector('input')?.setAttribute('aria-expanded', 'false');
    }
  }

  function popoverTarget(trigger) {
    const id = trigger?.dataset?.popoverTarget;
    return id ? document.getElementById(id) : null;
  }

  function closePopover(target, { restoreFocus = true } = {}) {
    if (!target) return;
    const trigger = target.__cvsPopoverTrigger || null;
    const shouldRestore = restoreFocus && Boolean(target.contains?.(document.activeElement));
    if (typeof target.hidePopover === 'function') {
      try { if (target.matches(':popover-open')) target.hidePopover(); } catch { /* unsupported selector */ }
    } else {
      target.hidden = true;
    }
    delete target.dataset.popoverFallback;
    if (trigger) trigger.setAttribute('aria-expanded', 'false');
    if (shouldRestore) trigger?.focus?.();
  }

  function openPopover(trigger, target) {
    target.__cvsPopoverTrigger = trigger;
    trigger.setAttribute('aria-expanded', 'true');
    if (typeof target.showPopover === 'function') {
      try {
        // Manual mode keeps the trigger toggle deterministic; outside clicks are
        // closed by the delegated handler instead of the browser light-dismiss.
        target.setAttribute('popover', 'manual');
        if (!target.matches(':popover-open')) target.showPopover();
        requestAnimationFrame(() => focusPopover(target));
        return;
      } catch { /* use the visible fallback below */ }
    }
    delete target.dataset.popoverFallback;
    target.hidden = false;
    target.dataset.popoverFallback = '';
    const rect = trigger.getBoundingClientRect();
    target.style.left = `${Math.min(window.innerWidth - target.offsetWidth - 12, Math.max(12, rect.left))}px`;
    target.style.top = `${Math.min(window.innerHeight - target.offsetHeight - 12, rect.bottom + 8)}px`;
    requestAnimationFrame(() => focusPopover(target));
  }

  function focusPopover(target) {
    const node = target.querySelector('[aria-checked="true"]') || target.querySelector('button, [href], input, [tabindex]:not([tabindex="-1"])');
    if (node) node.focus();
  }

  function onPopoverClick(event) {
    const trigger = event.target.closest('[data-popover-target]');
    if (trigger) {
      const target = popoverTarget(trigger);
      if (!target) return;
      if (target.dataset.popoverFallback !== undefined) closePopover(target);
      else if (typeof target.hidePopover === 'function' && target.matches(':popover-open')) closePopover(target);
      else openPopover(trigger, target);
      return;
    }
    if (!event.target.closest('.cv-popover')) {
      for (const target of document.querySelectorAll('.cv-popover')) closePopover(target, { restoreFocus: false });
    }
  }

  function withViewTransition(update) {
    if (document.startViewTransition && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      document.startViewTransition(update);
    } else {
      update();
    }
  }

  function runHistory(direction, event = null) {
    if (document.querySelector('#cv-command')?.open) return false;
    if (isEditable(event?.target)) return false;
    const state = direction === 'undo' ? editStack.undo() : editStack.redo();
    if (state === null) return false;
    window.dispatchEvent(new CustomEvent('cvs:edit', { detail: { direction, state } }));
    return true;
  }

  function init() {
    document.documentElement.dataset.theme = getTheme();
    syncThemeButtons();
    applyI18n();
    ensureCommand();
    for (const button of document.querySelectorAll('[data-theme-toggle]')) button.addEventListener('click', toggleTheme);
    for (const button of document.querySelectorAll('[data-command-open]')) button.addEventListener('click', openCommand);
    installShortcuts();
    document.addEventListener('keydown', onShortcut);
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || document.querySelector('#cv-command')?.open) return;
      for (const target of document.querySelectorAll('.cv-popover')) {
        const open = typeof target.hidePopover === 'function' ? target.matches(':popover-open') : !target.hidden;
        if (!open) continue;
        event.preventDefault();
        closePopover(target);
        return;
      }
    });
    document.addEventListener('click', onPopoverClick);
    window.dispatchEvent(new CustomEvent('cvs:ui-ready'));
  }

  window.CVSUI = Object.freeze({
    t,
    applyI18n,
    toast,
    theme: { get: getTheme, set: setTheme, toggle: toggleTheme },
    registerShortcut,
    installShortcuts,
    handleShortcut: onShortcut,
    registerCommand,
    listCommands,
    openCommand,
    closeCommand,
    closePopover,
    withViewTransition,
    EditStack,
    editStack,
    onEdit,
    autosave: createAutosaver,
    createAutosaver,
    projectScope,
    createDraftStore,
    friendlyError,
    shouldBlockUnload,
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();
})();
