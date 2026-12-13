// ============================================================
// Imports (bundled by esbuild)
// ============================================================

import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { WebglAddon } from '@xterm/addon-webgl';
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import sharedScrollbarCss from './scrollbars.css';
import { register, dispatch } from './src/commands/registry.js';
import { getPlatformBindings, validateBindings, matchBinding, keyToString, evaluateWhen } from './src/keybindings/registry.js';
import { getState, setState, subscribe, buildFocusState, getProjectScratchContent, getProjectBadge, getTabAttention, getTerminalAttentionSummary, getTerminalAgentBinding } from './src/store/index.js';
import { clearTerminalAttention, markAgentNotificationSeen, receiveAgentNotification, setTerminalWaiting } from './src/notifications/state.mjs';
import { reconcileAttention, forgetTabAttention, answerTabAttention, getAttentionStore, acknowledgeAttention, requestAgentAttention } from './src/attention/attention-wiring.mjs';
import {
  createInitialAgentState,
  reduceAgentState,
  applyStaleness,
  describeAgentState,
} from './src/attention/agent-state-reducer.mjs';
import { classifyCertainty } from './src/attention/provenance.mjs';
import { createTerminalLauncher } from './src/ui/terminal-launch.mjs';
import { registerDevinTerminalNotifications } from './src/notifications/devin-terminal.mjs';
import {
  clampLineRange,
  decidePreviewActivation,
  findOwningProject,
  makePreviewPath,
  resolveAttentionFile,
} from './src/phase3/state.mjs';
import { getPreviewForProject, getNextPreviewForProject, isPreviewForProject } from './src/preview/state.js';
import { PREVIEW_CSP } from './src/preview/security.js';
import { getBrowserTabLabel, normalizeLocalBrowserUrl } from './src/ui/browser.mjs';
import { createEditorKit, revealLine, setEditorSearchQuery, editorFindNext, editorFindPrevious, editorSelectNextOccurrence, countEditorMatches, scrollToEndEffect } from './src/editor/cm6.mjs';
import { isDocDirty, getCursorLine, getSelectionLines, detectEol, applyEol, formatLineReference } from './src/editor/doc-state.mjs';
import {
  INTERNAL_FILE_MIME,
  captureTerminalFollowToken,
  captureExpandedPaneWidth,
  invalidateTerminalFollow,
  quotePathForCommand,
  resolveTerminalDropTarget,
  shouldFollowTerminalOutput,
  shouldOpenInOsByName,
  updateTerminalScrollPosition,
} from './src/phase25/state.js';

// ============================================================
// State
// ============================================================

const projects = new Map(); // id -> { id, name, path }
let activeProjectId = null;
let projectSelectionGeneration = 0;

const tabs = new Map(); // tabId -> { id, projectId, terminal, fitAddon, ptyId, termEl, tabElement, command, cwd, waiting }
let activeTabId = null;
let tabCounter = 0;
const projectActiveTab = new Map(); // projectId -> last active tabId
let draggedTerminalTab = null;
let draggedNonTerminalTab = null; // B6: file/preview/browser tab being dragged

const IS_WIN = navigator.userAgent.includes('Windows');
const IS_MAC = /Macintosh|MacIntel|MacPPC|Mac68K/.test(navigator.userAgent);
const PLATFORM = IS_WIN ? 'win32' : IS_MAC ? 'darwin' : 'linux';
const PREVIEW_FONT = {
  win32: '"Cascadia Mono", Consolas, "BIZ UDGothic", "MS Gothic", monospace',
  darwin: '"SF Mono", Menlo, Monaco, "Hiragino Sans", monospace',
  linux: '"Noto Sans Mono CJK JP", "DejaVu Sans Mono", "Liberation Mono", monospace',
}[PLATFORM];
const ACTIVE_BINDINGS = getPlatformBindings(PLATFORM);

function localizeShortcutText(text) {
  if (!IS_MAC) return text;
  return String(text).replace(/Ctrl\+Shift\+C/g, 'Cmd+C').replace(/Ctrl/g, 'Cmd');
}

if (IS_MAC) {
  document.querySelectorAll('[title]').forEach((el) => {
    el.title = localizeShortcutText(el.title);
  });
}

const WIN_COMMANDS = ['pwsh.exe', 'powershell.exe', 'cmd.exe', 'wsl.exe', 'claude', 'codex', 'devin', 'opencode'];
const MAC_COMMANDS = ['zsh', 'bash', 'sh', 'claude', 'codex', 'devin', 'opencode'];
const LINUX_COMMANDS = ['bash', 'zsh', 'sh', 'claude', 'codex', 'devin', 'opencode'];
const COMMANDS = IS_WIN ? WIN_COMMANDS : IS_MAC ? MAC_COMMANDS : LINUX_COMMANDS;

const TERMINAL_LABELS = {
  'pwsh.exe': 'PowerShell 7',
  'powershell.exe': 'Windows PowerShell',
  'cmd.exe': 'Command Prompt',
  'wsl.exe': 'WSL',
  'bash': 'Bash',
  'zsh': 'Zsh',
  'sh': 'Sh',
  'claude': 'Claude Code',
  'codex': 'Codex',
  'devin': 'Devin CLI',
  'opencode': 'OpenCode',
};

function normalizeRendererCommand(command) {
  return String(command || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

function defaultShell() {
  if (IS_WIN) return 'pwsh.exe';
  if (IS_MAC) return 'zsh';
  return 'bash';
}

// ツール別の送信方式（D8: bracketed paste 挙動差を吸収）
//   'paste'    : TUI の bracketed paste mode 状態を xterm.js の公開APIで実行時に判定し、
//                有効なら \n を変換せず bracket で囲み、無効なら \n→\r 変換して送る（デフォルト）
//   'bracketed': 強制マーカー \x1b[200~ ... \x1b[201~ + \r（mode 無効だがマーカーを理解する）
//   'raw'      : 生テキスト + \r（マーカーを嫌うツール）
//
// 実測（2026-07-28 / 2026-08-29 改訂）:
//   Claude Code: paste（動的切り替え・mode 有効時は bracket で囲む）
//   Codex:       bracketed（mode 無効、マーカーで複数行OK）
//   Devin CLI:   paste（動的切り替え・旧 raw から変更。mode 有効時は bracket で囲む）
//
// 新ツール時はデフォルト paste で試し、ダメならここに1行足す。
// layout.json の terminalSendModes でユーザー上書き可能。
// 'paste' は TUI の bracketed paste mode 状態を実行時に判定して動的切り替えする
// （xterm.js の terminal.modes.bracketedPasteMode 公開APIを使用）。raw 指定していた
// devin も paste に統一済み — 動的切り替えが TUI の状態に追従するため。
const DEFAULT_TERMINAL_SEND_MODES = {
  codex: 'bracketed',
};
let terminalSendModes = { ...DEFAULT_TERMINAL_SEND_MODES };

// ============================================================
// R2: attention-state commit choke point + store subscriptions
// ============================================================
//
// activeProjectId / activeFilePath / activeTabId are derived caches of the
// authoritative store values (R2). All attention mutations must go through
// commitAttention so the store and the caches cannot drift. Exceptions are
// the transient working values inside switchProjectEditor / initScratchTab,
// which are finalized by the switch functions or selectProject before any
// reader outside the swap sequence observes them.

function commitAttention(patch) {
  if ('activeProjectId' in patch) activeProjectId = patch.activeProjectId;
  if ('activeFilePath' in patch) activeFilePath = patch.activeFilePath;
  if ('activeTerminalTabId' in patch) activeTabId = patch.activeTerminalTabId;
  setState(patch);
}

// 4.6: the single writer for terminalAttention. The Attention Store is
// reconciled here rather than at each call site, because four call sites
// remembered to call it and the fifth would not have. Callers that changed the
// value but not the identity must still route through here.
function commitTerminalAttention(terminalAttention, options) {
  setState({ terminalAttention });
  reconcileAttention(terminalAttention);
  if (options?.forgetTabId) {
    forgetTabAttention(options.forgetProjectId, options.forgetTabId);
  }
  if (options?.answeredTabId) {
    answerTabAttention(options.answeredProjectId, options.answeredTabId);
  }
  // Must run on EVERY commit, including the common one with no options.
  // It used to sit after an early `if (!options) return`, so a plain
  // agent_notification_received refreshed nothing: the Inbox kept showing
  // its empty state while the store already held the item. Found by the
  // live check in test/attention-inbox-ui-check.cjs, which is why the
  // earlier manual pass missed it (there the Inbox was opened after the
  // notification arrived, and activateAttentionTab redrew unconditionally).
  refreshAttentionSurface();
}

// The Inbox is a projection of the store, so it is redrawn from the same commit
// that produced the store change. Rendering is skipped while the tab is closed
// or the list is empty, so an open Inbox is never rebuilt without a reason.
function refreshAttentionSurface() {
  if (!attentionTabEl) return;
  attentionGroupSignature = '';
  renderAttentionList();
}

let subscribedBadgesRef = null;
let subscribedAttentionRef = null;
subscribe((s) => {
  if (s.projectBadges !== subscribedBadgesRef) {
    subscribedBadgesRef = s.projectBadges;
    renderProjectList();
  }
  if (s.terminalAttention !== subscribedAttentionRef) {
    subscribedAttentionRef = s.terminalAttention;
    for (const tabId of tabs.keys()) updateTabStatus(tabId);
  }
});

// ============================================================
// DOM refs
// ============================================================

const projectList = document.getElementById('project-list');
const addProjectBtn = document.getElementById('add-project-btn');
const addProjectModal = document.getElementById('add-project-modal');
const projectNameInput = document.getElementById('project-name-input');
const projectPathInput = document.getElementById('project-path-input');
const projectCancelBtn = document.getElementById('project-cancel-btn');
const projectConfirmBtn = document.getElementById('project-confirm-btn');
const fileTree = document.getElementById('file-tree');
const fileTreeHeader = document.getElementById('file-tree-header');
const fileTreeTitle = document.getElementById('file-tree-title');
const treeFilterInput = document.getElementById('tree-filter-input');
const treeFilterBar = document.getElementById('tree-filter-bar');
const treeSearchBtn = document.getElementById('tree-search-btn');
const treeFilterCloseBtn = document.getElementById('tree-filter-close-btn');
const treeFilterClearBtn = document.getElementById('tree-filter-clear-btn');
const navigationPane = document.getElementById('navigation-pane');
const tabBar = document.getElementById('main-tab-bar');
const mainSurface = document.getElementById('main-surface');
const terminalContainer = document.getElementById('terminal-container');
const terminalParking = document.getElementById('terminal-parking');
const terminalPane = document.getElementById('terminal-pane');
const newTabBtn = document.getElementById('new-tab-btn');
const paneLayoutBtn = document.getElementById('pane-layout-btn');
const paneLayoutLabel = document.getElementById('pane-layout-label-text');
const layoutMenu = document.getElementById('layout-menu');
// (destination dropdown removed: quick-send footers made the pin chip and
// its menu obsolete; #send-target is a passive follow-focus label now)
const editorPane = document.getElementById('editor-pane');
const scratchEditorMount = document.getElementById('scratch-editor-mount');
const fileEditorPane = document.getElementById('file-editor-pane');
const fileEditorMount = document.getElementById('file-editor-mount');
const previewWebview = document.getElementById('preview-webview');
const previewLoading = document.getElementById('preview-loading');
const previewLoadingLabel = document.getElementById('preview-loading-label');
const previewPane = document.getElementById('preview-pane');
const searchPane = document.getElementById('search-pane');
const attentionPane = document.getElementById('attention-pane');
const attentionList = document.getElementById('attention-list');
const attentionCount = document.getElementById('attention-count');
const sessionsPane = document.getElementById('sessions-pane');
const sessionsList = document.getElementById('sessions-list');
const sessionsStatus = document.getElementById('sessions-status');
const sessionsRefreshBtn = document.getElementById('sessions-refresh');
const sessionsDetailEl = document.getElementById('sessions-detail');
const searchInput = document.getElementById('search-input');
const searchResults = document.getElementById('search-results');
const searchStatus = document.getElementById('search-status');
const searchCaseCheckbox = document.getElementById('search-case-checkbox');
// Phase 5 S3: shared find bar
const findBar = document.getElementById('find-bar');
const findInput = document.getElementById('find-input');
const findCountEl = document.getElementById('find-count');
const findPrevBtn = document.getElementById('find-prev-btn');
const findNextBtn = document.getElementById('find-next-btn');
const findCloseBtn = document.getElementById('find-close-btn');
// Declared early: showMainSurface hides the bar for non file/preview
// surfaces, and can run before the S3 section below is evaluated.
let findOpen = false;
let findMode = null; // 'editor' | 'preview' | null
const previewTabBar = tabBar;
const splitter = document.getElementById('splitter');
const contextMenu = document.getElementById('context-menu');
const tabContextMenu = document.getElementById('tab-context-menu');
const previewContextMenu = document.getElementById('preview-context-menu');
const deleteConfirmModal = document.getElementById('delete-confirm-modal');
const deleteConfirmMessage = document.getElementById('delete-confirm-message');
const deleteCancelBtn = document.getElementById('delete-cancel-btn');
const deleteConfirmBtn = document.getElementById('delete-confirm-btn');
const promptModal = document.getElementById('prompt-modal');
const promptTitle = document.getElementById('prompt-title');
const promptLabel = document.getElementById('prompt-label');
const promptInput = document.getElementById('prompt-input');
const promptCancelBtn = document.getElementById('prompt-cancel-btn');
const promptConfirmBtn = document.getElementById('prompt-confirm-btn');
const confirmModal = document.getElementById('confirm-modal');
const confirmTitle = document.getElementById('confirm-title');
const confirmMessage = document.getElementById('confirm-message');
const confirmCancelBtn = document.getElementById('confirm-cancel-btn');
const confirmOkBtn = document.getElementById('confirm-ok-btn');
let confirmResolve = null;
const treeReloadBtn = document.getElementById('tree-reload-btn');
const treeNewFileBtn = document.getElementById('tree-new-file-btn');
const treeNewFolderBtn = document.getElementById('tree-new-folder-btn');
const vsplitter1 = document.getElementById('vsplitter-1');
const vsplitter2 = document.getElementById('vsplitter-2');
const browseFolderBtn = document.getElementById('browse-folder-btn');
// L4: collapse/restore buttons
const sidebarCollapseBtn = document.getElementById('sidebar-collapse-btn');
const treeCollapseBtn = document.getElementById('tree-collapse-btn');
const sidebarRestoreBar = document.getElementById('sidebar-restore-bar');
const fileTreeRestoreBar = document.getElementById('file-tree-restore-bar');
const sidebarRestoreBtn = document.getElementById('sidebar-restore-btn');
const fileTreeRestoreBtn = document.getElementById('file-tree-restore-btn');
const statusLeft = document.getElementById('status-left');
const statusRight = document.getElementById('status-right');
const statusSystem = document.getElementById('status-system');
const sendBtn = document.getElementById('send-btn');
const sendTarget = document.getElementById('send-target');
const scratchCounts = document.getElementById('scratch-counts');
const pushFocusCheckbox = document.getElementById('push-focus-checkbox');
const titleBarContext = document.getElementById('title-bar-context');
const titleBarPath = document.getElementById('title-bar-path');
const appMenuBtn = document.getElementById('app-menu-btn');
const scratchCollapseBtn = document.getElementById('scratch-collapse-btn');
const toastRegion = document.getElementById('toast-region');
const errorRegion = document.getElementById('error-region');

const TAB_ICONS = {
  terminal: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="m3 4 3.5 4L3 12M8 12h5"/></svg>',
  file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4 2.5h5l3 3v8H4zM9 2.5v3h3"/></svg>',
  preview: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.8 8s2.2-4 6.2-4 6.2 4 6.2 4-2.2 4-6.2 4-6.2-4-6.2-4Z"/><circle cx="8" cy="8" r="1.8"/></svg>',
  browser: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M2.5 8h11M8 2c1.7 1.6 2.6 3.6 2.6 6S9.7 12.4 8 14M8 2C6.3 3.6 5.4 5.6 5.4 8s.9 4.4 2.6 6"/></svg>',
  scratch: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3 12.5h10M4 10l6.8-6.8 2 2L6 12H4z"/></svg>',
  search: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.5"/><path d="m10.5 10.5 3 3"/></svg>',
  sessions: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M8 4.5V8l2.5 1.5"/></svg>',
};

const TREE_ICONS = {
  folder: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 4.5h5l1.4 1.6h6.6v7.4h-13z"/></svg>',
  file: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3.5h3"/></svg>',
};

function tabIcon(kind) {
  return `<span class="tab-icon tab-icon-${kind}">${TAB_ICONS[kind] || TAB_ICONS.file}</span>`;
}

function setTabSelected(tabEl, selected) {
  if (!tabEl) return;
  tabEl.classList.toggle('active', selected);
  tabEl.setAttribute('aria-selected', selected ? 'true' : 'false');
}

function activateMainTab(tabEl) {
  document.querySelectorAll('.main-tab').forEach((el) => setTabSelected(el, el === tabEl));
}

// B6: return the DOM element where a new non-terminal tab should be inserted.
// When panes exist, tabs go into the focused pane's tab bar. Fallback is the
// shared #main-tab-bar (before newTabBtn) for the initial pre-render state.
function focusedPaneTabBar() {
  const focused = focusedPane();
  const bar = paneEls.get(focused?.id || panes[0]?.id)?.tabBar;
  return bar || null;
}

// B6: insert a tab element into the correct pane tab bar (or shared bar as
// fallback). Used by openFileInEditor, openFileInPreview, openBrowser, etc.
function insertTabIntoPane(tabEl, paneId = null) {
  const bar = paneId === null ? focusedPaneTabBar() : paneEls.get(paneId)?.tabBar;
  if (bar) bar.appendChild(tabEl);
  else tabBar.insertBefore(tabEl, newTabBtn);
}

// R3: shared tab element factory. The 4 tab kinds (preview, browser,
// editor-file, terminal) previously duplicated markup + event setup 4 times.
// This factory keeps them consistent without a base class. The terminal and
// webview mount strategies are NOT shared — callers still own those.
//
// kind: 'preview' | 'browser' | 'file' | 'terminal'
// ident: { key: 'path' | 'id', value: string|number } — dataset key/value
// label: visible tab name
// closeSelector: CSS selector for the close button inside the tab
// actions: { onSwitch(args), onClose(args), onContext(args, x, y) }
// extraInner: optional extra HTML inserted after the icon (e.g. dirty marker)
function createMainTab({ kind, ident, label, closeSelector, actions, extraInner = '' }) {
  const tabEl = document.createElement('div');
  const classByKind = {
    preview: 'preview-tab main-tab',
    browser: 'preview-tab main-tab browser-tab',
    file: 'editor-tab main-tab',
    terminal: 'tab main-tab',
    search: 'search-tab main-tab',
  };
  tabEl.className = classByKind[kind] || 'main-tab';
  tabEl.setAttribute('role', 'tab');
  tabEl.setAttribute('aria-selected', 'false');
  tabEl.dataset[ident.key] = ident.value;

  const statusInner = kind === 'terminal'
    ? '<span class="tab-status idle"></span>'
    : '';
  const notificationInner = (kind === 'preview' || kind === 'browser')
    ? '<span class="tab-notification"></span>'
    : '';
  const dirtyInner = kind === 'file'
    ? '<span class="editor-tab-dirty hidden">*</span>'
    : '';
  const labelClass = kind === 'terminal' ? 'tab-label' : 'editor-tab-name';
  const closeClass = kind === 'terminal' ? 'tab-close' : 'editor-tab-close';

  tabEl.innerHTML =
    `${tabIcon(kind)}` +
    `${extraInner}` +
    `<span class="${labelClass}">${escapeHtml(label)}</span>` +
    `${dirtyInner}` +
    `${statusInner}` +
    `${notificationInner}` +
    `<span class="${closeClass}">\u00d7</span>`;

  tabEl.addEventListener('click', (e) => {
    if (e.target.classList.contains(closeClass)) {
      actions.onClose(ident.value);
    } else {
      actions.onSwitch(ident.value);
    }
  });
  tabEl.addEventListener('auxclick', (e) => {
    if (e.button === 1) {
      e.preventDefault();
      actions.onClose(ident.value);
    }
  });
  // Middle-click autoscroll starts on mousedown (before auxclick fires),
  // so it must be suppressed here — middle-click closes the tab instead.
  tabEl.addEventListener('mousedown', (e) => {
    if (e.button === 1) {
      e.preventDefault();
    }
  });
  tabEl.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    actions.onContext(ident.value, e.clientX, e.clientY);
  });
  // B6: make non-terminal tabs draggable for pane-to-pane move (spec §4.4 rev).
  // Terminal tabs handle their own drag setup in createTerminal.
  // File tabs skip this — makeEditorTabDraggable handles their drag setup
  // and also sets draggedNonTerminalTab for pane D&D.
  if (kind !== 'terminal' && kind !== 'search' && kind !== 'file') {
    tabEl.draggable = true;
    tabEl.addEventListener('dragstart', (e) => {
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', String(ident.value));
      draggedNonTerminalTab = tabEl;
      tabEl.classList.add('dragging');
    });
    tabEl.addEventListener('dragend', () => {
      tabEl.classList.remove('dragging');
      document.querySelectorAll('.pane-tab-bar-drag-over').forEach((el) => el.classList.remove('pane-tab-bar-drag-over'));
      document.querySelectorAll('.terminal-pane-item.drop-target').forEach((el) => el.classList.remove('drop-target'));
      draggedNonTerminalTab = null;
    });
    // Same-bar reorder for tab kinds without their own drop handler
    // (preview/browser). Consumed here; foreign drops bubble to the bar.
    tabEl.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });
    tabEl.addEventListener('drop', (e) => {
      e.preventDefault();
      if (!draggedNonTerminalTab || draggedNonTerminalTab === tabEl) return;
      const parent = draggedNonTerminalTab.parentElement;
      if (parent && parent.contains(tabEl)) {
        e.stopPropagation();
        parent.insertBefore(draggedNonTerminalTab, tabEl);
      }
    });
  }
  return tabEl;
}

function showMainSurface(kind) {
  if (mainSurface.dataset.surface === 'preview' && kind !== 'preview') {
    queueVisiblePreviewScrollCapture();
  }
  // S3: the find bar only applies to editor/preview surfaces (the scratch
  // bar survives surface switches — the composer is always visible).
  if (findOpen && kind !== 'file' && kind !== 'preview') closeFindBar({ restoreFocus: false });
  if (findOpen && (kind === 'file' || kind === 'preview')) {
    findMode = kind === 'preview' ? 'preview' : 'editor';
  }

  // B6: always host surfaces in pane bodies — even with a single pane. The
  // pane tab bar lives inside #terminal-pane; the legacy single-surface
  // toggle (classList.toggle('hidden')) set visibility:hidden on it, which
  // made every tab vanish the moment a file/preview/search surface was shown.
  // Hosting keeps the pane header (tab bar) visible regardless of surface.
  showMainSurfaceMultiPane(kind);
}

// B1 multi-pane: the focused pane hosts the non-terminal surface (editor /
// preview / search) while every other pane keeps showing its active
// terminal. Surface nodes are moved into the pane body — <webview> reloads
// on the move (spec §4.2); scroll position is restored afterwards.
const surfaceHomeSlots = new Map(); // element -> { parent, nextSibling }

function rememberSurfaceHome(el) {
  if (!surfaceHomeSlots.has(el)) {
    surfaceHomeSlots.set(el, { parent: el.parentElement, nextSibling: el.nextSibling });
  }
}

function surfaceNodeFor(kind) {
  if (kind === 'file') return fileEditorPane;
  if (kind === 'preview') return previewPane;
  if (kind === 'search') return searchPane;
  if (kind === 'attention') return attentionPane;
  if (kind === 'sessions') return sessionsPane;
  return null;
}

function kindOfSurfaceNode(node) {
  if (node === fileEditorPane) return 'file';
  if (node === previewPane) return 'preview';
  if (node === searchPane) return 'search';
  if (node === attentionPane) return 'attention';
  if (node === sessionsPane) return 'sessions';
  return null;
}

function currentSurfacePath(kind) {
  if (kind === 'file') return activeFilePath;
  if (kind === 'preview') return activePreviewPath;
  return null;
}

function showAllPaneTerminals() {
  panes.forEach((p) => {
    p.tabIds.forEach((id) => {
      const td = tabs.get(id);
      if (td) td.termEl.style.display = p.activeTabId === id ? 'block' : 'none';
    });
  });
}

// B1: place surface nodes according to every pane's view. Surface kinds are
// singletons (one editor / one preview / one search), but DIFFERENT kinds
// can be hosted in different panes simultaneously — that is what keeps
// "keyboard on the terminal, eyes on the document" possible.
//
// Diff placement: a surface node is moved ONLY when its host pane actually
// changed. Moving a <webview> destroys and recreates the guest, so the old
// "home everything then re-place" churn reloaded the preview on every pane
// operation (split/close/move/project-switch).
function placeSurfaces() {
  // Every surface node must be listed here, not just in surfaceNodeFor. Missing
  // one leaves it homed in #main-surface with `hidden`, so the tab exists and the
  // content renders into it but the pane is never shown.
  [fileEditorPane, previewPane, searchPane, attentionPane, sessionsPane].forEach(rememberSurfaceHome);
  const hostOf = {}; // kind -> pane
  panes.forEach((p) => {
    if (p.view && p.view.type !== 'terminal' && !hostOf[p.view.type]) {
      hostOf[p.view.type] = p;
    } else if (p.view && hostOf[p.view.type] && hostOf[p.view.type] !== p) {
      p.view = null; // same-kind conflict: first pane wins
    }
  });
  [fileEditorPane, previewPane, searchPane, attentionPane, sessionsPane].forEach((node) => {
    const kind = kindOfSurfaceNode(node);
    const host = hostOf[kind];
    if (host) {
      const body = paneEls.get(host.id)?.body;
      if (body && node.parentElement !== body) body.appendChild(node);
      if (node.classList.contains('hidden')) node.classList.remove('hidden');
    } else if (node.parentElement !== null) {
      // No host: return home hidden — but only when actually displaced.
      const slot = surfaceHomeSlots.get(node);
      const home = slot ? slot.parent : null;
      const atHomeHidden = home && node.parentElement === home && node.classList.contains('hidden');
      if (!atHomeHidden) restoreSurfaceToMain(node);
    }
  });
  // A pane hosting a surface hides its terminals; every other pane shows its
  // active terminal regardless of where the keyboard focus is.
  panes.forEach((p) => {
    const hosts = !!p.view;
    p.tabIds.forEach((id) => {
      const td = tabs.get(id);
      if (!td) return;
      td.termEl.style.display = (!hosts && p.activeTabId === id) ? 'block' : 'none';
    });
  });
  layoutNonTerminalTabs();
  requestVisibleTerminalStarts();
  markShownTabs();
  updatePaneFocusClasses();
  requestAnimationFrame(() => {
    handleResize();
    // After layout settles, so the visibility check reads real boxes.
    syncWebglRenderers();
  });
}

// Return a single surface node home (hidden). Validates the saved anchor so
// a moved sibling can never cause insertBefore NotFoundError.
function restoreSurfaceToMain(node) {
  const slot = surfaceHomeSlots.get(node);
  if (!slot || !slot.parent) return;
  const ref = slot.nextSibling && slot.nextSibling.parentElement === slot.parent
    ? slot.nextSibling
    : null;
  slot.parent.insertBefore(node, ref);
  node.classList.add('hidden');
}

// B1: host a non-terminal surface inside an arbitrary pane. Only the same
// kind is exclusive — hosting a preview in pane 2 never closes a file hosted
// in pane 1.
function hostSurfaceInPane(pane, kind) {
  if (!pane) return;
  if (kind === 'terminal') {
    pane.view = null;
  } else {
    panes.forEach((p) => {
      if (p !== pane && p.view && p.view.type === kind) p.view = null;
    });
    pane.view = { type: kind, path: currentSurfacePath(kind) };
    // The hosted tab's bar membership follows the surface — otherwise the
    // tab stays behind in the old pane's bar while its content moved.
    const hostedPath = pane.view.path;
    if (kind === 'file' && hostedPath) {
      const entry = openFiles.get(hostedPath);
      if (entry) entry.paneId = pane.id;
    } else if (kind === 'preview' && hostedPath) {
      const entry = previewFiles.get(hostedPath);
      if (entry) entry.paneId = pane.id;
    }
    if (kind === 'preview' && activePreviewPath) {
      const f = previewFiles.get(activePreviewPath);
      if (f) void restorePreviewScroll(f);
    }
  }
  placeSurfaces();
}

function showMainSurfaceMultiPane(kind) {
  const focused = focusedPane();
  hostSurfaceInPane(focused, kind);
  mainSurface.dataset.surface = focused.view ? focused.view.type : 'terminal';
}

const visibleToasts = new Map();

function showToast({
  key = 'default',
  message,
  detail = '',
  type = 'info',
  duration = 1500,
  actionLabel = '',
  onAction = null,
  persistent = false,
}) {
  const previous = visibleToasts.get(key);
  if (previous) previous.remove();

  const toast = document.createElement('div');
  toast.className = `toast toast-${type}`;
  toast.innerHTML = `<span class="toast-glyph" aria-hidden="true">${type === 'error' ? '\u00d7' : (type === 'warn' ? '!' : '\u2713')}</span><span class="toast-message"></span>`;
  const messageEl = toast.querySelector('.toast-message');
  messageEl.textContent = message;
  if (detail) {
    const detailEl = document.createElement('span');
    detailEl.className = 'toast-detail';
    detailEl.textContent = detail;
    messageEl.append(' ', detailEl);
  }
  if (actionLabel && onAction) {
    const action = document.createElement('button');
    action.className = 'toast-action';
    action.textContent = actionLabel;
    action.addEventListener('click', () => {
      onAction();
      toast.remove();
      visibleToasts.delete(key);
    });
    toast.appendChild(action);
  } else if (persistent || type === 'error') {
    const dismiss = document.createElement('button');
    dismiss.className = 'toast-action toast-dismiss';
    dismiss.textContent = '\u00d7';
    dismiss.title = 'Dismiss';
    dismiss.addEventListener('click', () => {
      toast.remove();
      visibleToasts.delete(key);
    });
    toast.appendChild(dismiss);
  }
  const region = persistent || type === 'error' ? errorRegion : toastRegion;
  region.appendChild(toast);
  visibleToasts.set(key, toast);
  if (!persistent && duration > 0) {
    setTimeout(() => {
      if (visibleToasts.get(key) === toast) visibleToasts.delete(key);
      toast.remove();
    }, duration);
  }
  return toast;
}

// ============================================================
// PTY data/exit handlers
// ============================================================

function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\x1b[()][AB012]/g, '');
}

const WAITING_PATTERNS = [
  /> \s*$/,                  // generic prompt ending with "> "
  /❯\s*$/,                   // Claude Code prompt
  /\?\s+(Yes|No|y\/n)/i,     // yes/no confirmation
  /Do you want/i,
  /Would you like/i,
  /Allow/i,
  /Proceed\?/i,
  /Press Enter/i,
  /\[y\/N\]/i,
  /\(yes\)/i,
  /\(no\)/i,
  /Enter to continue/i,
];

function detectWaiting(command, data) {
  // opencode deliberately NOT scraped: its notification bridge plugin
  // (.opencode/plugins/project-mixer.js, installed by hook:setup) delivers
  // real lifecycle events over /hook. Scraping the TUI caused both missed
  // prompts and false amber dots on redraws.
  const normalizedCommand = normalizeRendererCommand(command);
  const isAgent = normalizedCommand === 'claude' || normalizedCommand === 'codex';
  if (!isAgent) return false;
  const stripped = stripAnsi(data);
  const lines = stripped.split(/\r?\n/);
  const lastLine = lines[lines.length - 1].trimEnd();
  if (!lastLine) return false;
  for (const pattern of WAITING_PATTERNS) {
    if (pattern.test(lastLine)) return true;
  }
  return false;
}

function clearTerminalWaitingForUserInput(tabId) {
     const terminal = tabs.get(tabId);
     if (!terminal || !getTabAttention(tabId)?.waiting) return;
     // A keystroke is the human answering, so it clears both an explicit request
     // and an inferred candidate. The reducer is told too, so its state does not
     // keep a waiting the UI no longer shows.
     reduceForTab(tabId, { type: 'user_input' });
     dispatch('terminal_set_waiting', {
       tabId,
       projectId: terminal.projectId,
       waiting: false,
       cause: 'input',
     });
   }

// PTY output batching: agent TUIs emit redraws as many small chunks, and
// feeding each chunk through a separate write/scroll/paint saturates the
// renderer (keystroke echo queues behind them, which reads as input lag).
// Coalesce roughly one frame of output per PTY into a single write.
const PTY_OUTPUT_BATCH_MS = 16;
const ptyOutputBuffers = new Map(); // ptyId -> { chunks: string[], timer: Timeout|null }

window.api.onPtyData(({ id, data }) => {
  if (!Array.from(tabs.values()).some((t) => Number.isInteger(t.ptyId) && t.ptyId === id)) return;
  let buffer = ptyOutputBuffers.get(id);
  if (!buffer) {
    buffer = { chunks: [], timer: null };
    ptyOutputBuffers.set(id, buffer);
  }
  buffer.chunks.push(data);
  if (buffer.timer === null) {
    buffer.timer = setTimeout(() => flushPtyOutput(id), PTY_OUTPUT_BATCH_MS);
  }
});

// One chunk of PTY output, for one tab. Split out of flushPtyOutput so the
// live check can drive the exact production path instead of re-implementing
// it, which is how the refutation rule gets tested for real.
function flushPtyChunk(tabId, t, data) {
  const followToken = captureTerminalFollowToken(t);
  t.terminal.write(data, () => {
    if (tabs.get(tabId) === t && shouldFollowTerminalOutput(t, followToken)) {
      scheduleTerminalScrollToBottom(t);
    }
  });
  // Agent State Reducer (src/attention/agent-state-reducer.mjs) decides what
  // this chunk MEANS, so no single regex can flip the state on its own.
  //
  // Two things happen here, and the distinction matters:
  //   - a match sets an INFERRED waiting candidate, which decays (step 0b)
  //   - a chunk that follows such a candidate REFUTES it immediately
  //
  // The refutation is the sharp half: measured, /Allow/i matches
  // 'grpc: allowing unauthenticated access' while output is still streaming,
  // so the next chunk disproves it. A real prompt sits still until the human
  // types. Explicit waiting is never refuted, because a permission prompt is
  // routinely followed by a spinner.
  const now = Date.now();
  const previous = agentStates.get(tabId) || createInitialAgentState(() => now);
  const matched = detectWaiting(t.command, data);
  const afterOutput = reduceAgentState(previous, { type: 'output', at: now }, { now: () => now });
  const next = matched
    ? reduceAgentState(afterOutput, { type: 'prompt_detected', certainty: 'inferred', at: now }, { now: () => now })
    : afterOutput;
  agentStates.set(tabId, next);

  const isWaiting = Boolean(getTabAttention(tabId)?.waiting);
  if (matched && !isWaiting) {
    dispatch('terminal_set_waiting', { tabId, projectId: t.projectId, waiting: true, cause: 'output' });
  } else if (!matched && isWaiting
    && previous.state === 'waiting' && previous.certainty === 'inferred') {
    // The candidate was refuted, so the row must go too. An explicit waiting is
    // left alone: a redraw must not clear a real permission request.
    dispatch('terminal_set_waiting', { tabId, projectId: t.projectId, waiting: false, cause: 'refuted' });
  }
}

function flushPtyOutput(ptyId) {
  const buffer = ptyOutputBuffers.get(ptyId);
  if (!buffer) return;
  buffer.timer = null;
  const data = buffer.chunks.join('');
  buffer.chunks.length = 0;
  for (const [tabId, t] of tabs) {
    if (t.ptyId === ptyId) {
      flushPtyChunk(tabId, t, data);
      return;
    }
  }
}

// ============================================================
// Agent state sweep (Agent State Reducer, step 0b)
// ============================================================

// Per-tab reducer state, keyed by tabId. Sits beside `tabs`, not inside it:
// a Terminal object is not the right home for agent state, and keeping it
// separate means closing a tab cannot leave a stale entry behind by accident.
const agentStates = new Map();

function agentStateFor(tabId) {
  return agentStates.get(tabId) || createInitialAgentState();
}

// Drop the reducer state for a tab. Called wherever a tab goes away, because
// a leaked entry would keep decaying forever and a reused tabId would inherit
// a previous tab's waitingSince.
function forgetAgentState(tabId) {
  agentStates.delete(tabId);
}

// Fold a non-output event into a tab's agent state. Lifecycle events, input
// and exit all belong here so the reducer stays the only place that decides
// what a signal means.
function reduceForTab(tabId, event) {
  const previous = agentStateFor(tabId);
  const next = reduceAgentState(previous, event);
  agentStates.set(tabId, next);
  return { previous, next };
}

// Release inferred waiting candidates that produced no further output.
//
// The time-based half of the staleness rule. Output already refutes most false
// positives immediately; this catches the ones where the stream simply stopped
// right after the match, which is exactly the "tab bar stuck amber" case.
//
// Explicit waiting is untouched: a permission request has no staleness rule,
// because it is not a hypothesis.
function sweepStaleAgentWaiting() {
  const now = Date.now();
  for (const [tabId, state] of Array.from(agentStates)) {
    if (state.state !== 'waiting' || state.certainty !== 'inferred') continue;
    const decayed = applyStaleness(state, { at: now });
    if (decayed === state) continue;
    agentStates.set(tabId, decayed);
    const terminal = tabs.get(tabId);
    if (!terminal) continue;
    if (!getTabAttention(tabId)?.waiting) continue;
    dispatch('terminal_set_waiting', {
      tabId,
      projectId: terminal.projectId,
      waiting: false,
      cause: 'refuted',
    });
  }
}

setInterval(sweepStaleAgentWaiting, 15_000);

// Agent State Reducer inspection, plus a way to drive the PTY scrape path from
// a test. __pmFlushPtyForTest feeds text through the same function real output
// uses, so the refutation rule is exercised end to end rather than simulated.
// Same category of seam as window.__pmDispatch.
window.__pmAgentState = (tabId) => describeAgentState(agentStates.get(tabId));
window.__pmFlushPtyForTest = (tabId, data) => {
  const terminal = tabs.get(tabId);
  if (!terminal) return false;
  flushPtyChunk(tabId, terminal, data);
  return true;
};

// ============================================================
// Scroll follow (rAF-throttled)
function scheduleTerminalScrollToBottom(t) {
  if (t.scrollRafId != null) return;
  t.scrollRafId = requestAnimationFrame(() => {
    t.scrollRafId = null;
    if (tabs.get(t.id) === t && t.pinnedToBottom && t.terminal) t.terminal.scrollToBottom();
  });
}

// WebGL renderer lifecycle. Two constraints shape this code.
//
// 1. preserveDrawingBuffer must stay true. renderPanes() rebuilds the pane
//    DOM and re-parents every terminal element on each layout change, and a
//    WebGL canvas without a preserved drawing buffer is blanked by the
//    compositor the moment it leaves the document. xterm cannot observe
//    that, so it only repaints on the next write or resize — a pane whose
//    size did not change stayed blank until new output arrived.
// 2. Chromium caps live WebGL contexts (~16) and force-loses the excess
//    without restoring them. A session restores every project's terminals,
//    so contexts go to visible terminals first and are capped by an LRU
//    budget; everyone else renders through xterm's DOM fallback, which is
//    slower but never loses content.
const WEBGL_CONTEXT_BUDGET = 8;
const WEBGL_RETRY_MS = 5000;
const webglRenderers = new Map(); // Terminal -> { addon, usedAt }
const webglRetryAfter = new Map(); // Terminal -> timestamp
let webglUsedCounter = 0;

function ensureWebglRenderer(terminal) {
  if (!terminal) return;
  const entry = webglRenderers.get(terminal);
  if (entry) {
    entry.usedAt = ++webglUsedCounter;
    return;
  }
  if ((webglRetryAfter.get(terminal) || 0) > Date.now()) return;
  const addon = new WebglAddon(true);
  try {
    terminal.loadAddon(addon);
  } catch {
    webglRetryAfter.set(terminal, Date.now() + WEBGL_RETRY_MS);
    return;
  }
  webglRenderers.set(terminal, { addon, usedAt: ++webglUsedCounter });
  addon.onContextLoss(() => {
    if (webglRenderers.get(terminal)?.addon !== addon) return;
    webglRenderers.delete(terminal);
    // Cool down so the next sync does not immediately fight for the slot
    // that just evicted this context.
    webglRetryAfter.set(terminal, Date.now() + WEBGL_RETRY_MS);
    // Restores the DOM renderer, so the terminal stays readable while the
    // cooldown holds.
    addon.dispose();
  });
}

function releaseWebglRenderer(terminal) {
  const entry = webglRenderers.get(terminal);
  if (!entry) return;
  webglRenderers.delete(terminal);
  webglRetryAfter.delete(terminal);
  // WebglAddon.dispose() swaps xterm's DOM renderer back in and forces a
  // full repaint, so the terminal keeps showing its scrollback.
  entry.addon.dispose();
}

// Terminal teardown: drop the bookkeeping without disposing, the terminal
// itself is about to go away.
function dropWebglRenderer(terminal) {
  webglRenderers.delete(terminal);
  webglRetryAfter.delete(terminal);
}

// style.display is the per-pane signal placeSurfaces()/switchTab() set; the
// box check additionally rules out terminals parked in #terminal-parking and
// terminals behind a collapsed pane body.
function isTerminalVisible(t) {
  if (t.projectId !== activeProjectId) return false;
  if (t.termEl.style.display === 'none' || !t.termEl.isConnected) return false;
  return t.termEl.offsetWidth > 0 && t.termEl.offsetHeight > 0;
}

// Single place that decides who owns a GPU context. Visible terminals keep
// or acquire one; the least recently shown hidden terminals give theirs up
// once the budget is exceeded.
function syncWebglRenderers() {
  const visible = new Set();
  for (const t of tabs.values()) {
    if (!t.terminal || !isTerminalVisible(t)) continue;
    visible.add(t.terminal);
    ensureWebglRenderer(t.terminal);
  }
  if (webglRenderers.size <= WEBGL_CONTEXT_BUDGET) return;
  const evictable = [];
  for (const [terminal, entry] of webglRenderers) {
    if (!visible.has(terminal)) evictable.push([terminal, entry.usedAt]);
  }
  evictable.sort((a, b) => a[1] - b[1]);
  for (const [terminal] of evictable) {
    if (webglRenderers.size <= WEBGL_CONTEXT_BUDGET) break;
    releaseWebglRenderer(terminal);
  }
}

window.api.onPtyExit(({ id, exitCode }) => {
  // Flush any batched output first so the exit marker stays last.
  flushPtyOutput(id);
  ptyOutputBuffers.delete(id);
  for (const [tabId, t] of tabs) {
    if (Number.isInteger(t.ptyId) && t.ptyId === id) {
      t.launch?.markExited();
      t.terminal?.write(`\r\n\x1b[90m[process exited with code ${exitCode}]\x1b[0m\r\n`);
      dispatch('terminal_set_waiting', { tabId, projectId: t.projectId, waiting: false, cause: 'exit' });
      dispatch('agent_session_unbound', { tabId });
      return;
    }
  }
});

// Hook-based waiting indicator (Claude Code Notification/Stop, Codex notify)
// R1: strict routing — only deliver to the tab whose PTY matches. When the
// main process cannot identify a unique PTY (no match or ambiguous cwd),
// show a persistent unattributed notice instead of fanning out to the
// active project's agent tabs.
window.api.onHookNotify(({ type, source, kind, reason, title, message, sessionId, cwd, ptyId, ambiguous }) => {
  // Match by ptyId (from cwd matching in main process)
  if (ptyId !== null && ptyId !== undefined) {
    for (const [tabId, t] of tabs) {
      if (t.ptyId === ptyId) {
        dispatch('agent_notification_received', {
          tabId,
          projectId: t.projectId,
          kind,
          eventType: type,
          source,
          reason,
          title,
          message,
          sessionId,
        });
        return;
      }
    }
    // ptyId was provided but no tab has it — the PTY may have been closed.
    // Fall through to unattributed notice.
  }
  // Unattributed or ambiguous: show a persistent notice instead of
  // guessing which tab should receive it.
  const label = ambiguous ? 'ambiguous cwd' : 'no matching terminal';
  const cwdDetail = cwd ? `cwd: ${cwd}` : 'cwd: unknown';
  showToast({
    key: `hook-unattributed-${type}`,
    message: `Agent notification (${type || 'unknown'}) — ${label}`,
    detail: cwdDetail,
    type: 'warn',
    persistent: true,
  });
});

// ============================================================
// Project management
// ============================================================

async function loadProjects() {
  const list = await window.api.projectList();
  projects.clear();
  for (const p of list) {
    projects.set(p.id, p);
  }
  renderProjectList();
}

function renderProjectList() {
  projectList.innerHTML = '';
  for (const [id, p] of projects) {
    const el = document.createElement('div');
    el.className = 'project-item' + (id === activeProjectId ? ' active' : '');
    // A6: tooltip with full path
    el.title = p.path;
    // A7: draggable for reorder
    el.draggable = true;
    el.dataset.projectId = id;
    el.innerHTML = `
      <span class="project-status idle"></span>
      <span class="project-name">${escapeHtml(p.name)}</span>
      <span class="project-badge" data-id="${id}"></span>
      <span class="project-remove" data-id="${id}">×</span>
    `;
    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('project-remove')) {
        dispatch('remove_project', { projectId: id });
      } else {
        dispatch('select_project', { projectId: id });
      }
    });
    // A7: drag & drop reorder
    el.addEventListener('dragstart', (e) => {
      draggedProjectEl = el;
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      projectList.querySelectorAll('.project-item').forEach(p => p.classList.remove('drag-over'));
      draggedProjectEl = null;
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
    });
    el.addEventListener('dragenter', (e) => {
      e.preventDefault();
      if (draggedProjectEl && el !== draggedProjectEl) {
        el.classList.add('drag-over');
      }
    });
    el.addEventListener('dragleave', () => {
      el.classList.remove('drag-over');
    });
    el.addEventListener('drop', (e) => {
      e.preventDefault();
      el.classList.remove('drag-over');
      if (!draggedProjectEl || draggedProjectEl === el) return;
      // 常に before に挿すと下方向への移動が無効化され、最下段にも置けない。
      // ポインタが対象の中点より下なら after に挿す。
      const rect = el.getBoundingClientRect();
      const insertAfter = e.clientY > rect.top + rect.height / 2;
      if (insertAfter) {
        projectList.insertBefore(draggedProjectEl, el.nextSibling);
      } else {
        projectList.insertBefore(draggedProjectEl, el);
      }
      saveProjectOrder();
    });
    projectList.appendChild(el);
  }
  // R2: re-apply badge and waiting status from the store so a re-render
  // does not drop agent attention state that lives only in the store.
  for (const id of projects.keys()) {
    renderProjectBadge(id);
  }
  const attention = getTerminalAttentionSummary();
  for (const [pid, summary] of Object.entries(attention)) {
    if (summary.waiting > 0 || summary.unread > 0 || summary.failed > 0) updateProjectStatus(pid);
  }
}

let draggedProjectEl = null;

async function saveProjectOrder() {
  const orderedIds = Array.from(projectList.querySelectorAll('.project-item'))
    .map(el => el.dataset.projectId)
    .filter(Boolean);
  const updated = await window.api.projectReorder(orderedIds);
  // Update the projects Map order in-place (projects is const)
  const existing = new Map(projects);
  projects.clear();
  for (const p of updated) {
    projects.set(p.id, existing.get(p.id) || { id: p.id, name: p.name, path: p.path });
  }
}

// タイトルは「どのプロジェクトか」。名前が主役で、パスは補助。
// パスは画面の他のどこにも出ないため、同名プロジェクトや worktree の
// 取り違えを防ぐ唯一の手がかりになる。
function updateTitleBar() {
  const p = projects.get(activeProjectId);
  titleBarContext.textContent = p?.name || '';
  titleBarPath.textContent = p?.path || '';
  titleBarPath.title = p?.path || '';
}

async function selectProject(projectId) {
  const selectionGeneration = ++projectSelectionGeneration;
  invalidateSearch();
  closeFindBar({ restoreFocus: false });
  closeSearchTab({ restoreSurface: false });
  closeSessionHistoryTab({ restoreSurface: false });
  flushScratchDraft();
  commitAttention({ activeProjectId: projectId });
  dispatch('project_set_badge', { projectId, kind: 'clear' });
  await switchProjectEditor(projectId);
  focusedTreeEntry = null;
  updateTitleBar();
  // Update editor state in store after switching project editor
  const activePreview = previewFiles.get(activePreviewPath);
  if (activeSurface === 'preview' && isPreviewForProject(activePreview, projectId)) {
    setState({ activeFilePath: activePreviewPath, isPreview: true, cursorLine: null, selection: null });
  } else {
    const activeFile = openFiles.get(activeFilePath);
    if (activeFile) {
      setState({
        activeFilePath: activeFilePath,
        isPreview: false,
        scratchContent: getProjectScratchContent(openFiles, activeFilePath, SCRATCH_PATH),
      });
    } else {
      setState({ activeFilePath: null, isPreview: false, scratchContent: '' });
    }
  }
  renderProjectList();
  const p = projects.get(projectId);
  if (p) {
    fileTreeTitle.textContent = p.name;
    // プロジェクトを跨ぐと展開状態は無意味になるので捨てる
    // Close filter bar and clear state so stale data doesn't leak across projects.
    closeTreeFilter();
    treeIndex = null;
    filterVisiblePaths = null;
    // Cancel any in-flight search and clear results so stale data
    // from the previous project doesn't reappear when reopening Search.
    invalidateSearch();
    if (searchResults) searchResults.innerHTML = '';
    if (searchStatus) searchStatus.textContent = '';
    if (searchInput) searchInput.value = '';
    await loadFileTree(p.path, { preserveState: false });
    if (activeProjectId !== projectId) return;
    // Phase 5 S1: build tree index for filtering (async, non-blocking).
    buildTreeIndex(p.path);
    void reportHookSetup(p.path);
  }
  if (activeProjectId !== projectId || selectionGeneration !== projectSelectionGeneration) return;
  showProjectTabs(projectId);
  saveCurrentEditorState();
  void saveLayout();
}

async function removeProject(projectId) {
  const wasActive = activeProjectId === projectId;
  if (wasActive) {
    projectSelectionGeneration++;
    closeSearchTab({ restoreSurface: false });
    closeSessionHistoryTab({ restoreSurface: false });
    closeFindBar({ restoreFocus: false });
    flushScratchDraft();
    saveCurrentEditorState();
    fileTreeLoadGeneration++;
    treeIndexGeneration++;
    invalidateSearch();
  }
  const updated = await window.api.projectRemove(projectId);
  projects.clear();
  for (const p of updated) {
    projects.set(p.id, p);
  }

  // Kill all tabs belonging to the removed project
  const tabsToKill = [];
  for (const [tid, t] of tabs) {
    if (t.projectId === projectId) tabsToKill.push(tid);
  }
  for (const tid of tabsToKill) {
    const t = tabs.get(tid);
    void t.launch.close();
    dispatch('agent_session_unbound', { tabId: tid });
    dispatch('terminal_clear_attention', { tabId: tid });

    t.termEl.remove();
    t.tabElement.remove();
    tabs.delete(tid);
  }
  projectActiveTab.delete(projectId);
  projectPaneSkeletons.delete(projectId);
  removeProjectEditorState(projectId);
  dispatch('project_set_badge', { projectId, kind: 'clear' });

  if (activeProjectId === projectId) {
    commitAttention({
      activeProjectId: null,
      activeTerminalTabId: null,
      activeFilePath: null,
      isPreview: false,
      cursorLine: null,
      selection: null,
      scratchContent: '',
    });
    updateTitleBar();
    fileTreeTitle.textContent = 'Files';
    fileTree.innerHTML = '';
    updateSendTarget();
  }
  renderProjectList();
  saveLayout();
}

function showAddProjectModal() {
  addProjectModal.classList.remove('hidden');
  projectNameInput.value = '';
  projectPathInput.value = '';
  projectNameInput.focus();
}

function hideAddProjectModal() {
  addProjectModal.classList.add('hidden');
}

addProjectBtn.addEventListener('click', showAddProjectModal);
projectCancelBtn.addEventListener('click', hideAddProjectModal);

browseFolderBtn.addEventListener('click', async () => {
  const folder = await window.api.openFolderDialog();
  if (folder) {
    projectPathInput.value = folder;
    if (!projectNameInput.value.trim()) {
      const basename = folder.split(/[\\/]/).pop();
      projectNameInput.value = basename;
    }
  }
});

projectConfirmBtn.addEventListener('click', async () => {
  const name = projectNameInput.value.trim();
  const projPath = projectPathInput.value.trim();
  if (!name || !projPath) return;
  try {
    const updated = await window.api.projectAdd(name, projPath);
    projects.clear();
    for (const p of updated) {
      projects.set(p.id, p);
    }
    renderProjectList();
    hideAddProjectModal();
    const created = updated[updated.length - 1];
    if (created) await dispatch('select_project', { projectId: created.id });
  } catch (error) {
    showToast({
      key: 'project-add-error',
      message: 'Could not add project',
      detail: error.message,
      type: 'error',
      persistent: true,
    });
  }
});

projectNameInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') projectPathInput.focus();
  if (e.key === 'Escape') hideAddProjectModal();
});
projectPathInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') projectConfirmBtn.click();
  if (e.key === 'Escape') hideAddProjectModal();
});

// ============================================================
// File tree
// ============================================================

// 展開中のディレクトリを絶対パスで覚えておく。ツリーは再読込のたびに
// 作り直されるため、DOM 側に状態を持たせると毎回失われる。
const expandedTreePaths = new Set();

// Phase 5 S1: Tree filter state.
// treeIndex holds the flat recursive file listing from fs:indexTree.
// treeFilterActive tracks whether the filter is currently applied.
// savedExpansionState preserves the pre-filter expansion state for restoration.
let treeIndex = null; // { files, count, durationMs, truncated }
let treeFilterActive = false;
let savedExpansionState = null; // Set of expanded paths before filter
let filterTimeout = null;
let filterVisiblePaths = null; // Set of paths visible in current filter
let treeIndexGeneration = 0; // increments on each build to reject stale results
let fileTreeLoadGeneration = 0;

async function loadFileTree(dirPath, { preserveState = true } = {}) {
  const generation = ++fileTreeLoadGeneration;
  const previousScroll = fileTree.scrollTop;
  const previousSelection = preserveState ? focusedTreeEntry?.path || null : null;
  if (!preserveState) expandedTreePaths.clear();

  fileTree.innerHTML = '';
  fileTree.setAttribute('role', 'tree');
  fileTree.setAttribute('aria-label', 'Project files');
  let entries;
  try {
    entries = await window.api.readDir(dirPath);
  } catch (error) {
    if (generation === fileTreeLoadGeneration) {
      showToast({
        key: 'file-tree-load-error',
        message: 'Could not read project files',
        detail: error.message,
        type: 'error',
        persistent: true,
      });
    }
    return;
  }
  if (generation !== fileTreeLoadGeneration) return;
  for (const entry of entries) {
    fileTree.appendChild(createTreeItem(entry, 0));
  }

  if (!preserveState) {
    focusedTreeEntry = null;
    return;
  }

  await restoreTreeExpansion(fileTree, () => generation === fileTreeLoadGeneration);
  if (generation !== fileTreeLoadGeneration) return;
  restoreTreeSelection(previousSelection);
  fileTree.scrollTop = previousScroll;
}

// 展開状態は親から順に復元する。子は展開して初めて DOM に現れるため、
// 再帰的にたどる必要がある。
async function restoreTreeExpansion(container, isCurrent = () => true) {
  const items = Array.from(container.children).filter((el) => el.classList.contains('tree-item'));
  for (const el of items) {
    if (!isCurrent()) return;
    if (!el.dataset.isDirectory || !expandedTreePaths.has(el.dataset.path)) continue;
    await el.__pmExpand?.();
    if (!isCurrent()) return;
    const children = el.nextElementSibling;
    if (children?.classList.contains('tree-children')) {
      await restoreTreeExpansion(children, isCurrent);
    }
  }
}

function restoreTreeSelection(selectedPath) {
  if (!selectedPath) return;
  const el = fileTree.querySelector(`.tree-item[data-path="${cssEscape(selectedPath)}"]`);
  // 再読込中にフォーカスを奪うと入力中のターミナルからカーソルが飛ぶ。
  // 選択の見た目だけ戻し、キーボードフォーカスは動かさない。
  if (el) selectTreeEntry(el, el.__pmEntry, { focus: false });
}

function cssEscape(value) {
  return window.CSS?.escape ? window.CSS.escape(value) : value.replace(/["\\]/g, '\\$&');
}

// ============================================================
// Phase 5 S1: Tree filter
// ============================================================

// Build (or rebuild) the tree index for the current project.
// Called on project selection, tree reload, and file/folder create/delete.
async function buildTreeIndex(dirPath) {
  if (!dirPath) return;
  const projectId = activeProjectId;
  const project = projects.get(projectId);
  if (!project || project.path !== dirPath) return;
  const gen = ++treeIndexGeneration;
  try {
    const result = await window.api.indexTree(dirPath);
    // Reject stale results from a previous project switch.
    if (gen !== treeIndexGeneration || activeProjectId !== projectId || projects.get(projectId)?.path !== dirPath) return;
    treeIndex = result;
    // If the user typed a filter while the index was building, reapply it.
    if (treeFilterInput && treeFilterInput.value && treeFilterInput.value.trim()) {
      applyTreeFilter(treeFilterInput.value);
    }
  } catch (e) {
    if (gen !== treeIndexGeneration) return;
    console.error('[tree-filter] indexTree failed:', e);
    treeIndex = null;
  }
}

// Apply a filter query to the file tree.
// Matches file names with partial (substring) matching.
// Folders that contain matching descendants are shown expanded.
function applyTreeFilter(query) {
  if (!query || !query.trim() || !treeIndex) {
    clearTreeFilter();
    return;
  }
  const lower = query.toLowerCase().trim();

  // Find matching files (substring match on name, not path).
  const matchingFiles = treeIndex.files.filter(
    (f) => !f.isDirectory && f.name.toLowerCase().includes(lower),
  );

  if (matchingFiles.length === 0) {
    // Show empty tree with a "no results" message.
    if (!treeFilterActive) {
      savedExpansionState = new Set(expandedTreePaths);
      treeFilterActive = true;
    }
    expandedTreePaths.clear();
    fileTree.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'tree-filter-empty';
    empty.textContent = 'No matching files';
    fileTree.appendChild(empty);
    return;
  }

  // Build a path→entry map for O(1) ancestor lookup.
  const pathMap = new Map();
  for (const f of treeIndex.files) {
    pathMap.set(f.path, f);
  }

  // Collect all paths that need to be visible:
  // matching files + all their ancestor directories.
  const visiblePaths = new Set();
  for (const m of matchingFiles) {
    visiblePaths.add(m.path);
    let p = m.parentPath;
    while (p) {
      visiblePaths.add(p);
      const parent = pathMap.get(p);
      p = parent?.parentPath || null;
    }
  }
  filterVisiblePaths = visiblePaths;

  // Save expansion state on first filter activation.
  if (!treeFilterActive) {
    savedExpansionState = new Set(expandedTreePaths);
    treeFilterActive = true;
  }

  // Render filtered tree: all visible paths are shown expanded.
  expandedTreePaths.clear();
  for (const p of visiblePaths) expandedTreePaths.add(p);

  fileTree.innerHTML = '';
  fileTree.setAttribute('role', 'tree');
  fileTree.setAttribute('aria-label', 'Project files (filtered)');

  // Build a parent->children map from the index for efficient rendering.
  const childrenMap = new Map(); // parentPath -> [entries]
  for (const f of treeIndex.files) {
    if (!visiblePaths.has(f.path)) continue;
    const parent = f.parentPath || null;
    if (!childrenMap.has(parent)) childrenMap.set(parent, []);
    childrenMap.get(parent).push(f);
  }

  // Render top-level entries (parentPath === null).
  renderFilteredChildren(null, 0, childrenMap, fileTree);
}

function renderFilteredChildren(parentPath, depth, childrenMap, container) {
  const children = childrenMap.get(parentPath) || [];
  for (const entry of children) {
    const item = createTreeItem(entry, depth);
    container.appendChild(item);
    if (entry.isDirectory) {
      // Mark as expanded and recursively render children.
      item.dataset.expanded = 'true';
      item.setAttribute('aria-expanded', 'true');
      const childContainer = document.createElement('div');
      childContainer.className = 'tree-children';
      childContainer.setAttribute('role', 'group');
      renderFilteredChildren(entry.path, depth + 1, childrenMap, childContainer);
      container.appendChild(childContainer);
    }
  }
}

// Clear the filter state. Does NOT reload the tree — callers are
// responsible for calling loadFileTree() afterwards. This prevents
// double-rendering when callers also call loadFileTree().
function clearTreeFilter() {
  if (!treeFilterActive) return;
  treeFilterActive = false;
  filterVisiblePaths = null;
  expandedTreePaths.clear();
  if (savedExpansionState) {
    for (const p of savedExpansionState) expandedTreePaths.add(p);
    savedExpansionState = null;
  }
}

// Return the set of paths visible in the current filter.
// Used by expandEntry to show only filtered children when opening folders.
function getVisiblePathsForFilter() {
  return filterVisiblePaths || new Set();
}

// Toggle the filter bar visibility.
function toggleTreeFilter() {
  if (treeFilterBar.classList.contains('hidden')) {
    treeFilterBar.classList.remove('hidden');
    treeFilterInput.focus();
    treeFilterInput.select();
  } else {
    closeTreeFilter();
    // Reload the tree to show the full (unfiltered) view.
    const project = projects.get(activeProjectId);
    if (project) loadFileTree(project.path);
  }
}

// Close the filter bar and clear the filter state.
// Does NOT reload the tree — callers are responsible for calling
// loadFileTree() if they need the tree re-rendered. This prevents
// double-rendering when the caller also calls loadFileTree().
function closeTreeFilter() {
  clearTimeout(filterTimeout);
  filterTimeout = null;
  treeFilterBar.classList.add('hidden');
  treeFilterInput.value = '';
  treeFilterClearBtn.classList.add('hidden');
  clearTreeFilter();
}

// Clear the filter input but keep the bar open.
// Reloads the tree to show the full (unfiltered) view.
function clearFilterInput() {
  treeFilterInput.value = '';
  treeFilterClearBtn.classList.add('hidden');
  if (treeFilterActive) {
    clearTreeFilter();
    const project = projects.get(activeProjectId);
    if (project) loadFileTree(project.path);
  }
  treeFilterInput.focus();
}

// Debounced filter input handler.
if (treeFilterInput) {
  treeFilterInput.addEventListener('input', () => {
    // Show/hide clear button based on input content.
    if (treeFilterInput.value) {
      treeFilterClearBtn.classList.remove('hidden');
    } else {
      treeFilterClearBtn.classList.add('hidden');
    }
    clearTimeout(filterTimeout);
    filterTimeout = setTimeout(() => {
      const query = treeFilterInput.value;
      if (!query || !query.trim()) {
        // Empty query: restore the normal tree.
        if (treeFilterActive) {
          clearTreeFilter();
          const project = projects.get(activeProjectId);
          if (project) loadFileTree(project.path);
        }
        return;
      }
      applyTreeFilter(query);
    }, 80);
  });
  // Escape in the filter input is handled by the keybinding registry
  // (tree_filter_clear, when: treeFocus). No individual handler needed.
}

// Search button toggles the filter bar.
if (treeSearchBtn) {
  treeSearchBtn.addEventListener('click', () => {
    toggleTreeFilter();
  });
}

// Close button in the filter bar.
if (treeFilterCloseBtn) {
  treeFilterCloseBtn.addEventListener('click', () => {
    const project = projects.get(activeProjectId);
    closeTreeFilter();
    if (project) void loadFileTree(project.path);
  });
}

// Clear button inside the input.
if (treeFilterClearBtn) {
  treeFilterClearBtn.addEventListener('click', () => {
    clearFilterInput();
  });
}

let focusedTreeEntry = null;

function selectTreeEntry(el, entry, { focus = true } = {}) {
  fileTree.querySelectorAll('.tree-item[aria-selected="true"]').forEach((item) => {
    item.setAttribute('aria-selected', 'false');
    item.tabIndex = -1;
  });
  focusedTreeEntry = entry;
  el.setAttribute('aria-selected', 'true');
  el.tabIndex = 0;
  if (focus) el.focus();
}

function getTreeCreateParent(projectPath) {
  if (!focusedTreeEntry) return projectPath;
  return focusedTreeEntry.isDirectory
    ? focusedTreeEntry.path
    : pathDirname(focusedTreeEntry.path);
}

// ============================================================
// File tree header actions
// ============================================================

treeReloadBtn.addEventListener('click', async () => {
  const project = projects.get(activeProjectId);
  if (!project) return;
  // Close filter bar so reload shows the full tree, not stale filtered view.
  const projectId = activeProjectId;
  const selection = projectSelectionGeneration;
  closeTreeFilter();
  await loadFileTree(project.path);
  if (activeProjectId !== projectId || projectSelectionGeneration !== selection) return;
  buildTreeIndex(project.path);
});

treeNewFileBtn.addEventListener('click', async () => {
  const projectId = activeProjectId;
  const projectSelection = projectSelectionGeneration;
  const project = projects.get(projectId);
  if (!project) return;
  const parentPath = getTreeCreateParent(project.path);
  const name = await showPrompt('New File', `Create in: ${parentPath}`, '');
  if (!name || activeProjectId !== projectId || projectSelectionGeneration !== projectSelection) return;
  const filePath = joinPath(parentPath, name);
  const result = await window.api.createFile(filePath);
  if (activeProjectId !== projectId || projectSelectionGeneration !== projectSelection) return;
  if (!result.success) {
    showToast({ key: 'create-file-error', message: 'Create file failed', detail: result.error, type: 'error', persistent: true });
    return;
  }
  // 作成先が畳まれていると結果が見えないので開いておく
  if (activeProjectId !== projectId || projectSelectionGeneration !== projectSelection) return;
  if (parentPath !== project.path) expandedTreePaths.add(parentPath);
  closeTreeFilter();
  await loadFileTree(project.path);
  if (activeProjectId !== projectId || projectSelectionGeneration !== projectSelection) return;
  buildTreeIndex(project.path);

  openFileInEditor(filePath, name.split(/[\\/]/).pop());

});

treeNewFolderBtn.addEventListener('click', async () => {
  const projectId = activeProjectId;
  const projectSelection = projectSelectionGeneration;
  const project = projects.get(projectId);
  if (!project) return;
  const parentPath = getTreeCreateParent(project.path);
  const name = await showPrompt('New Folder', `Create in: ${parentPath}`, '');
  if (!name || activeProjectId !== projectId || projectSelectionGeneration !== projectSelection) return;
  const dirPath = joinPath(parentPath, name);
  const result = await window.api.createDir(dirPath);
  if (activeProjectId !== projectId || projectSelectionGeneration !== projectSelection) return;
  if (!result.success) {
    showToast({ key: 'create-folder-error', message: 'Create folder failed', detail: result.error, type: 'error', persistent: true });
    return;
  }
  if (parentPath !== project.path) expandedTreePaths.add(parentPath);
  closeTreeFilter();
  await loadFileTree(project.path);
  if (activeProjectId !== projectId || projectSelectionGeneration !== projectSelection) return;
  buildTreeIndex(project.path);
});


function createTreeItem(entry, depth) {
  const el = document.createElement('div');
  el.className = 'tree-item';
  el.style.paddingLeft = (12 + depth * 16) + 'px';
  el.tabIndex = -1;
  el.setAttribute('role', 'treeitem');
  el.setAttribute('aria-selected', 'false');
  if (entry.isDirectory) el.setAttribute('aria-expanded', 'false');
  // 再読込後に状態を復元するための手がかり
  el.dataset.path = entry.path;
  if (entry.isDirectory) el.dataset.isDirectory = 'true';
  el.__pmEntry = entry;
  // A6: tooltip with full path
  el.title = entry.path;
  el.innerHTML = `<span class="tree-icon">${entry.isDirectory ? TREE_ICONS.folder : TREE_ICONS.file}</span><span class="tree-name">${escapeHtml(entry.name)}</span>`;

  const expandEntry = async () => {
    if (!entry.isDirectory || el.dataset.expanded === 'true') return;
    el.dataset.expanded = 'true';
    el.setAttribute('aria-expanded', 'true');
    expandedTreePaths.add(entry.path);

    let children;
    if (treeFilterActive && treeIndex) {
      // フィルタ中はインデックスからフィルタ済みの子を取得する。
      // readDir を使うと未フィルタの全子要素で上書きされてしまう。
      const visiblePaths = getVisiblePathsForFilter();
      children = treeIndex.files.filter(
        (f) => f.parentPath === entry.path && visiblePaths.has(f.path),
      );
    } else {
      children = await window.api.readDir(entry.path);
    }
    const container = document.createElement('div');
    container.className = 'tree-children';
    container.setAttribute('role', 'group');
    for (const child of children) {
      container.appendChild(createTreeItem(child, depth + 1));
    }
    el.after(container);
  };

  const collapseEntry = () => {
    if (!entry.isDirectory) return;
    el.dataset.expanded = 'false';
    el.setAttribute('aria-expanded', 'false');
    expandedTreePaths.delete(entry.path);
    const next = el.nextElementSibling;
    if (next && next.classList.contains('tree-children')) next.remove();
  };

  // 再読込時に外から展開を復元できるようにする
  el.__pmExpand = expandEntry;

  const activateEntry = async () => {
    if (entry.isDirectory) {
      if (el.dataset.expanded === 'true') collapseEntry();
      else await expandEntry();
    } else {
      dispatch('open_preview', { path: entry.path, name: entry.name });
    }
  };

  el.addEventListener('click', async () => {
    selectTreeEntry(el, entry);
    if (entry.isDirectory) await activateEntry();
  });

  el.addEventListener('keydown', async (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    e.preventDefault();
    await activateEntry();
  });

  el.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    // 右クリックした対象を選択状態にする。メニューの操作対象と、
    // 新規作成の親（getTreeCreateParent）が見えているものと一致する。
    selectTreeEntry(el, entry);
    showContextMenu(e.clientX, e.clientY, entry);
  });

  if (!entry.isDirectory) {
    el.draggable = true;
    el.addEventListener('dragstart', (e) => {
      e.dataTransfer.effectAllowed = 'copy';
      e.dataTransfer.setData(INTERNAL_FILE_MIME, entry.path);
      e.dataTransfer.setData('text/plain', entry.path);
    });

    el.addEventListener('dblclick', (e) => {
      e.preventDefault();
      e.stopPropagation();
      // A4: double-click always opens in preview (read-only)
      selectTreeEntry(el, entry);
      activateEntry();
    });
  }

  return el;
}

function insertPathToTerminal(filePath) {
  if (activeTabId === null) return;
  const t = tabs.get(activeTabId);
  if (t?.launchState === 'running') {
    window.api.ptyWrite(t.ptyId, filePath);
    clearTerminalWaitingForUserInput(activeTabId);
  } else if (t) {
    showToast({ key: 'terminal-path-not-ready', message: 'Wait for the terminal to start before inserting a path.' });
  }
}

function insertNameToTerminal(filePath) {
  if (activeTabId === null) return;
  const t = tabs.get(activeTabId);
  if (t?.launchState === 'running') {
    const name = filePath.split(/[\\/]/).pop();
    window.api.ptyWrite(t.ptyId, name);
    clearTerminalWaitingForUserInput(activeTabId);
  } else if (t) {
    showToast({ key: 'terminal-name-not-ready', message: 'Wait for the terminal to start before inserting a name.' });
  }
}

// ============================================================
// Context menu
// ============================================================

let contextMenuEntry = null;

function showContextMenu(x, y, entry) {
  hideTabContextMenu();
  contextMenuEntry = entry;
  contextMenu.querySelector('[data-action="preview"]').classList.toggle('hidden', entry.isDirectory);
  contextMenu.querySelector('[data-action="edit"]').classList.toggle('hidden', entry.isDirectory);
  contextMenu.querySelector('[data-action="open-os"]').classList.toggle('hidden', entry.isDirectory);
  contextMenu.querySelector('[data-action="open-explorer"]').classList.toggle('hidden', !entry.isDirectory);
  contextMenu.classList.remove('hidden');
  contextMenu.style.left = x + 'px';
  contextMenu.style.top = y + 'px';
}

function hideContextMenu() {
  contextMenu.classList.add('hidden');
  contextMenuEntry = null;
}

contextMenu.addEventListener('click', (e) => {
  const action = e.target.dataset.action;
  if (!action || !contextMenuEntry) return;

  if (action === 'preview' && !contextMenuEntry.isDirectory) {
    // A4: always open in preview (read-only)
    dispatch('open_preview', { path: contextMenuEntry.path, name: contextMenuEntry.name });
  } else if (action === 'edit' && !contextMenuEntry.isDirectory) {
    // A4: edit in central main area
    dispatch('open_file', { path: contextMenuEntry.path, name: contextMenuEntry.name });
  } else if (action === 'open-os') {
    window.api.openInOs(contextMenuEntry.path);
  } else if (action === 'open-explorer' && contextMenuEntry.isDirectory) {
    window.api.openInOs(contextMenuEntry.path);
  } else if (action === 'copy-path') {
    window.api.clipboardWriteText(contextMenuEntry.path);
    showToast({ key: 'copy-path', message: 'Path copied', detail: contextMenuEntry.path });
  } else if (action === 'insert-path') {
    insertPathToTerminal(contextMenuEntry.path);
  } else if (action === 'insert-name') {
    insertNameToTerminal(contextMenuEntry.path);
  } else if (action === 'delete') {
    showDeleteConfirm(contextMenuEntry);
  }
  hideContextMenu();
});

document.addEventListener('click', () => hideContextMenu());
document.addEventListener('contextmenu', (e) => {
  if (!e.target.closest('.tree-item')) hideContextMenu();
});


// ============================================================
// A5: Tab context menu (per tab kind)
// ============================================================

let tabContextTarget = null; // { kind, tabId, filePath, previewPath }

function showTabContextMenu(x, y, target) {
  // タブ側の contextmenu は stopPropagation するため document 側の hide が走らない。
  // 2つのメニューが同時に開くと、古い方が前のターゲットに対して発火する。
  hideContextMenu();
  tabContextTarget = target;
  tabContextMenu.innerHTML = '';
  const items = buildTabMenuItems(target);
  for (const item of items) {
    const el = document.createElement('div');
    el.className = 'context-menu-item' + (item.danger ? ' context-menu-danger' : '');
    el.dataset.action = item.action;
    if (item.paneIndex !== undefined) el.dataset.paneIndex = String(item.paneIndex);
    el.textContent = item.label;
    tabContextMenu.appendChild(el);
  }
  tabContextMenu.classList.remove('hidden');
  tabContextMenu.style.left = x + 'px';
  tabContextMenu.style.top = y + 'px';
}

function hideTabContextMenu() {
  tabContextMenu.classList.add('hidden');
  tabContextTarget = null;
}

function buildTabMenuItems(target) {
  switch (target.kind) {
    case 'terminal': {
      const terminal = tabs.get(target.tabId);
      const binding = getTerminalAgentBinding(target.tabId);
      const isDevin = isDevinCommand(terminal?.command);
      const items = [
        { action: 'rename', label: 'Rename Tab' },
      ];
      if (isDevin) {
        items.push(binding
          ? { action: 'unbind-devin', label: 'Unbind Devin Cloud Session' }
          : { action: 'bind-devin', label: 'Bind Devin Cloud Session…' });
      }
      items.push({ action: 'copy-cwd', label: 'Copy cwd' });
      // B1: right-click move (spec §4.4 — no drag & drop).
      if (panes.length > 1) {
        panes.forEach((p, i) => {
          if (p !== paneOfTab(target.tabId)) {
            items.push({ action: 'move-to-pane', label: `Move to Pane ${i + 1}`, paneIndex: i });
          }
        });
      }
      items.push({ action: 'close', label: 'Close', danger: true });
      return items;
    }
    case 'preview':
    case 'browser':
    case 'editor-file': {
      const items = [
        { action: 'copy-path', label: 'Copy Path' },
        { action: 'open-os', label: 'Open in OS' },
      ];
      // B1: right-click move (spec §4.4 — no drag & drop).
      if (panes.length > 1) {
        panes.forEach((p, i) => {
          items.push({ action: 'move-to-pane', label: `Move to Pane ${i + 1}`, paneIndex: i });
        });
      }
      items.push({ action: 'close', label: 'Close', danger: true });
      return items;
    }
    case 'search':
    case 'sessions':
      return [
        { action: 'close', label: 'Close', danger: true },
      ];
    default:
      return [];
  }
}

tabContextMenu.addEventListener('click', (e) => {
  const action = e.target.dataset.action;
  if (!action || !tabContextTarget) return;
  const t = tabContextTarget;
  hideTabContextMenu();

  if (action === 'close') {
    if (t.kind === 'terminal') dispatch('close_terminal', { tabId: t.tabId });
    else if (t.kind === 'preview' || t.kind === 'browser') closePreviewTab(t.previewPath);
    else if (t.kind === 'editor-file') closeEditorTab(t.filePath);
    else if (t.kind === 'search') closeSearchTab();
    else if (t.kind === 'sessions') closeSessionHistoryTab();
  } else if (action === 'copy-path') {
    if (t.filePath) {
      window.api.clipboardWriteText(t.filePath);
      showToast({ key: 'copy-path', message: 'Path copied', detail: t.filePath });
    }
  } else if (action === 'open-os') {
    if (t.filePath) window.api.openInOs(t.filePath);
  } else if (action === 'copy-cwd') {
    const term = tabs.get(t.tabId);
    if (term?.cwd) {
      window.api.clipboardWriteText(term.cwd);
      showToast({ key: 'copy-cwd', message: 'Working directory copied', detail: term.cwd });
    }
  } else if (action === 'move-to-pane') {
    const paneIndex = Number(e.target.dataset.paneIndex);
    if (t.kind === 'terminal') {
      dispatch('tab_move_to_pane', { tabId: t.tabId, paneIndex });
    } else {
      // Preview / browser / editor tabs carry their path.
      dispatch('tab_move_to_pane', { filePath: t.previewPath || t.filePath, paneIndex });
    }
  } else if (action === 'rename') {
    if (t.kind === 'terminal') renameTerminalTab(t.tabId);
  } else if (action === 'bind-devin') {
    void bindDevinSession(t.tabId);
  } else if (action === 'unbind-devin') {
    void unbindDevinSession(t.tabId);
  }
});

function isDevinCommand(command) {
  return normalizeRendererCommand(command) === 'devin';
}

async function bindDevinSession(tabId) {
  const terminal = tabs.get(tabId);
  if (!terminal || !Number.isInteger(terminal.ptyId)) return;
  const current = getTerminalAgentBinding(tabId);
  const sessionId = await showPrompt(
    'Connect Devin Notifications',
    'Devin Cloud session ID (devin-...) or session URL:',
    current?.sessionId || '',
  );
  if (!sessionId) return;
  const result = await window.api.devinBind(terminal.ptyId, sessionId);
  if (!result?.ok) {
    showToast({
      key: `devin-bind-${tabId}`,
      message: 'Could not bind Devin session',
      detail: result?.error || 'Unknown error',
      type: 'error',
      persistent: true,
    });
    return;
  }
  dispatch('agent_session_bound', { tabId, ...result.binding });
  terminal.devinSessionId = result.binding.sessionId;
  void saveLayout();
  showToast({
    key: `devin-bound-${tabId}`,
    message: 'Devin Cloud session connected',
    detail: result.binding.sessionId,
  });
}

async function unbindDevinSession(tabId) {
  const terminal = tabs.get(tabId);
  if (!terminal) return;
  terminal.devinSessionId = null;
  if (Number.isInteger(terminal.ptyId)) await window.api.devinUnbind(terminal.ptyId);
  dispatch('agent_session_unbound', { tabId });
  void saveLayout();
  showToast({ key: `devin-unbound-${tabId}`, message: 'Devin Cloud session disconnected' });
}

// hook:setup runs on every project switch, so a report would repeat each
// time. Remember which (project, tool, outcome) triples were already
// surfaced and only speak up on a change.
const reportedHookSetups = new Set();

// hook:setup returns one result per agent. Most are silent successes; the
// interesting ones are `skipped` (something else already owns the config
// slot) and failures, because both mean "this agent will not report".
function summarizeHookSetup(results) {
  if (!Array.isArray(results)) return [];
  const notes = [];
  for (const r of results) {
    if (!r || typeof r.tool !== 'string') continue;
    const label = TERMINAL_LABELS[r.tool] || r.tool;
    if (r.success === false) {
      notes.push({ tool: r.tool, type: 'error', message: `${label} hook setup failed`, detail: r.error || 'Unknown error' });
    } else if (r.skipped) {
      // Codex only: notify is a single-value slot that Project Mixer
      // refuses to overwrite, so resume and turn badges stay off.
      notes.push({
        tool: r.tool,
        type: 'warn',
        message: `${label} notify is already configured`,
        detail: r.note || 'Project Mixer did not modify it.',
        persistent: true,
      });
    }
  }
  return notes;
}

// Ask which of several devin sessions to resume. Reuses the prompt modal
// with a numbered list; the returned value is a session object so the
// caller's ambiguity wording stays accurate.
async function promptDevinSessionChoice(sessions, label = 'Devin') {
  const lines = sessions.slice(0, 10).map((s, i) => {
    const title = s.title ? `"${s.title}"` : s.id;
    return `${i + 1}. ${title}\n   ${s.id}`;
  });
  const answer = await showPrompt(
    `Resume ${label} Session`,
    `Which session?\n\n${lines.join('\n')}\n\n0. Start a new session\nEnter a number (or an exact session id):`,
    '1',
  );
  if (!answer) return null;
  const trimmed = String(answer).trim();
  if (trimmed === '0') return { id: null, fresh: true };
  const exact = sessions.find((s) => s.id === trimmed);
  if (exact) return exact;
  const index = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
  if (Number.isInteger(index) && index >= 1 && index <= Math.min(sessions.length, 10)) {
    return sessions[index - 1];
  }
  return null;
}

async function reportHookSetup(projectPath) {
  let results = null;
  try {
    results = await window.api.hookSetup(projectPath);
  } catch {
    return;
  }
  for (const note of summarizeHookSetup(results)) {
    const key = `hook-setup:${projectPath}:${note.tool}:${note.type}`;
    if (reportedHookSetups.has(key)) continue;
    reportedHookSetups.add(key);
    showToast({
      key,
      message: note.message,
      detail: note.detail,
      type: note.type,
      persistent: Boolean(note.persistent),
    });
  }
}

document.addEventListener('click', () => hideTabContextMenu());
document.addEventListener('click', () => previewContextMenu.classList.add('hidden'));
document.addEventListener('contextmenu', (e) => {
  if (!e.target.closest('#tab-context-menu')) hideTabContextMenu();
  if (!e.target.closest('#preview-context-menu')) previewContextMenu.classList.add('hidden');
});

function renameTerminalTab(tabId) {
  const t = tabs.get(tabId);
  if (!t) return;
  // t.command は起動コマンド（送信方式判定・待機検出・レイアウト復元に使う機能状態）。
  // 表示名は t.label に分けて持つ。ここを混ぜると改名したタブが復元できなくなる。
  showPrompt('Rename Tab', 'Enter new label:', t.label).then((newName) => {
    if (!newName) return;
    t.label = newName;
    const labelEl = t.tabElement.querySelector('.tab-label');
    if (labelEl) labelEl.textContent = newName;
    updateSendTarget();
    saveLayout();
  });
}

// ============================================================
// Delete confirmation modal
// ============================================================

let pendingDeleteEntry = null;

function showDeleteConfirm(entry) {
  pendingDeleteEntry = entry;
  const typeStr = entry.isDirectory ? 'folder' : 'file';
  deleteConfirmMessage.innerHTML = `Are you sure you want to delete this ${typeStr}?<br><code>${escapeHtml(entry.path)}</code>`;
  deleteConfirmModal.classList.remove('hidden');
}

function hideDeleteConfirm() {
  deleteConfirmModal.classList.add('hidden');
  pendingDeleteEntry = null;
}

deleteCancelBtn.addEventListener('click', hideDeleteConfirm);

deleteConfirmBtn.addEventListener('click', async () => {
  if (!pendingDeleteEntry) return;
  const entry = pendingDeleteEntry;
  hideDeleteConfirm();
  const projectId = activeProjectId;
  const result = await window.api.deleteFile(entry.path);
  if (!result.success) {
    showToast({ key: 'delete-error', message: 'Delete failed', detail: result.error, type: 'error', persistent: true });
    return;
  }
  const pathsToClose = new Set();
  for (const filePath of openFiles.keys()) {
    if (isPathWithin(filePath, entry.path)) pathsToClose.add(filePath);
  }
  for (const [previewPath, preview] of previewFiles) {
    if (isPathWithin(preview.path, entry.path)) pathsToClose.add(previewPath);
  }
  for (const filePath of pathsToClose) {
    if (openFiles.has(filePath)) closeEditorTab(filePath);
    else if (previewFiles.has(filePath)) closePreviewTab(filePath);
  }
  if (activeProjectId === projectId) {
    const project = projects.get(projectId);
    if (project) {
      closeTreeFilter();
      await loadFileTree(project.path);
      buildTreeIndex(project.path);
    }
  }
});

// ============================================================
// Prompt modal (for new file/folder naming)
// ============================================================

let promptResolve = null;

function showPrompt(title, label, defaultValue) {
  if (promptResolve) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    promptTitle.textContent = title;
    promptLabel.textContent = label;
    promptInput.value = defaultValue || '';
    promptResolve = resolve;
    promptModal.classList.remove('hidden');
    setTimeout(() => {
      if (promptResolve) promptInput.focus();
    }, 0);
  });
}

function hidePrompt(value) {
  promptModal.classList.add('hidden');
  const r = promptResolve;
  promptResolve = null;
  if (r) r(value);
}

promptCancelBtn.addEventListener('click', () => hidePrompt(null));
promptConfirmBtn.addEventListener('click', () => hidePrompt(promptInput.value.trim()));
promptInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    hidePrompt(promptInput.value.trim());
  }
  if (e.key === 'Escape') {
    e.preventDefault();
    hidePrompt(null);
  }
});

// ============================================================
// Confirm modal (yes/no confirmation for external link navigation etc.)
// ============================================================

function showConfirm(title, message) {
  if (confirmResolve) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    confirmTitle.textContent = title;
    confirmMessage.textContent = message;
    confirmResolve = resolve;
    confirmModal.classList.remove('hidden');
    setTimeout(() => {
      if (confirmResolve) confirmOkBtn.focus();
    }, 0);
  });
}

function hideConfirm(value) {
  confirmModal.classList.add('hidden');
  const r = confirmResolve;
  confirmResolve = null;
  if (r) r(value);
}

confirmCancelBtn.addEventListener('click', () => hideConfirm(false));
confirmOkBtn.addEventListener('click', () => hideConfirm(true));
confirmModal.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.preventDefault();
    hideConfirm(false);
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    hideConfirm(true);
  }
});

// ============================================================
// Editor management (D8: tabs below terminal, scratch = Composer)
// ============================================================

const SCRATCH_PATH = '__scratch__';
// path -> { path, name, content, originalContent, state, scrollTop, tabEl, isScratch }
// Main files: `state` (CM6 EditorState) is authoritative; `content` mirrors
// state.doc for legacy readers and scratch. Scratch stays a plain string.
let openFiles = new Map();
let previewFiles = new Map(); // previewPath -> { path, name, tabEl, isPreview, previewPath, projectId }
let activeFilePath = null;
let activePreviewPath = null;
let activeSurface = 'editor'; // 'editor' | 'preview', restored per project
let activeComposerPath = SCRATCH_PATH;
const openFileRequests = new Map();
let activeMainView = 'terminal'; // 'terminal' | 'file' | 'preview'
let activeMainFilePath = null;
let previewReturnView = 'terminal';
let previewReturnFilePath = null;
let lastSentContent = '';
let lastSentTabPath = null;
let agentPreviewCounter = 0;
const projectEditorStates = new Map();
let activeEditorProjectId = null;
let editorStateInitialized = false;

// Phase 8 / B1: flat pane model (D24). No nesting — the terminal container
// has a single direction ('row' | 'column') and panes split it evenly.
// One pane is exactly the pre-B1 behavior.
const MAX_PANES = 4;
const PANE_LAYOUT_MODES = new Set(['single', 'row', 'column', 'grid', 't']);
const PANE_LAYOUT_LABELS = {
  single: 'Single',
  row: 'Split right',
  column: 'Split down',
  grid: '2 × 2 grid',
  t: 'T-shape',
};
let panes = []; // [{ id, tabIds: [], activeTabId, size, slot }] for the active project
let activePaneId = null;
let paneDirection = 'row'; // 'row' = side-by-side, 'column' = stacked
let paneLayoutMode = 'single';
let gridTrackSizes = { cols: [0.5, 0.5], rows: [0.5, 0.5] };
let nextPaneId = 1;
const paneEls = new Map(); // paneId -> { root, header, tabBar, body }
// Pane skeletons for projects that have no full editor state yet (e.g.
// background terminals created by loadLayout before the project is opened).
const projectPaneSkeletons = new Map(); // projectId -> { panes, activePaneId }
// Pane skeletons persisted in layout.json from the previous session.
let savedPaneLayouts = {};
let savedNonTerminalTabs = [];
const SCRATCH_COMPACT_HEIGHT = 112;
const SCRATCH_DEFAULT_EXPANDED_HEIGHT = 220;
let savedScratchEditorHeight = SCRATCH_DEFAULT_EXPANDED_HEIGHT;
let scratchCollapsed = false;
let scratchExpanded = false;

let draggedEditorTab = null;

// Phase 4.5 A1/A2: single CM6 EditorView; per-file EditorState lives in
// openFiles entries and is swapped in via setState on tab switch.
let currentlyMountedPath = null;

const editorKit = createEditorKit({
  parent: fileEditorMount,
  doc: '',
  onDocChanged: (update) => {
    const f = openFiles.get(currentlyMountedPath);
    if (!f) return;
    f.state = update.state;
    f.content = update.state.doc.toString();
    dispatch('update_editor_content', { filePath: f.path, content: f.content });
  },
  onSelectionChanged: (update) => {
    const f = openFiles.get(currentlyMountedPath);
    if (!f) return;
    // Cursor-only transactions carry no doc change: keep the per-file state
    // in sync so selection readers (A4 pointing, get_focus) see live values.
    f.state = update.state;
    dispatch('update_editor_selection');
    // S3 follow-up: keep the find bar's "index / total" in sync while the
    // user moves the cursor with the bar open on the editor surface. Do NOT
    // re-set the search query here — repainting decorations on every cursor
    // move disturbs the native selection and collapses multi-cursor.
    if (findOpen && findMode === 'editor') updateEditorFindCount();
  },
});
const fileEditorView = editorKit.view;

// Scratch composer (D8): the lower surface is a second CM6 view so it gets
// the same editor features as the main editor (multi-cursor, selection
// rendering, history). The doc mirrors the active composer tab's content
// (SCRATCH_PATH or a temporary composer tab).
const scratchKit = createEditorKit({
  parent: scratchEditorMount,
  doc: '',
  onDocChanged: (update) => {
    const f = openFiles.get(activeComposerPath) || openFiles.get(SCRATCH_PATH);
    if (!f) return;
    f.content = update.state.doc.toString();
    if (f.isScratch) setState({ scratchContent: f.content });
    if (f.path === SCRATCH_PATH) queueScratchDraftSave();
    updateScratchCounts();
    dispatch('update_editor_content', { filePath: f.path, content: f.content });
  },
  onSelectionChanged: () => {
    dispatch('update_editor_selection');
    if (findOpen && findMode === 'scratch') updateEditorFindCount();
  },
});
const scratchView = scratchKit.view;

// Scratch composer stats: characters, lines, and approximate tokens.
// Token count is a rough estimate (no tokenizer dependency): latin words
// cost ~1.3 tokens each, CJK chars ~0.6 — always shown with ～ and an
// explanatory tooltip.
function estimateTokens(text) {
  const latinWords = (text.match(/[A-Za-z0-9_]+/g) || []).length;
  const cjkChars = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]/g) || []).length;
  return Math.max(0, Math.round(latinWords * 1.3 + cjkChars * 0.6));
}

function updateScratchCounts() {
  if (!scratchCounts) return;
  const text = scratchView.state.doc.toString();
  if (!text) {
    scratchCounts.textContent = '';
    return;
  }
  const lines = text.split('\n').length;
  scratchCounts.textContent = `${text.length} chars · ${lines} lines · ～${estimateTokens(text)} tok`;
}

// Replace the whole scratch doc (composer switch, undo last send, clear).
function setScratchDoc(content) {
  if (scratchView.state.doc.toString() !== content) {
    scratchView.dispatch({ changes: { from: 0, to: scratchView.state.doc.length, insert: content } });
  }
}

function syncMountedFileScroll() {
  const f = currentlyMountedPath !== null ? openFiles.get(currentlyMountedPath) : null;
  if (f) f.scrollTop = fileEditorView.scrollDOM.scrollTop;
}

function mountFileDoc(f, { focus = true } = {}) {
  syncMountedFileScroll();
  currentlyMountedPath = f.path;
  if (fileEditorView.state !== f.state) {
    fileEditorView.setState(f.state);
  }
  fileEditorView.scrollDOM.scrollTop = f.scrollTop || 0;
  updateEditorDirty(f.path);
  if (focus) fileEditorView.focus();
  requestAnimationFrame(() => fileEditorView.requestMeasure());
  updateEditorCursorState();
}

function saveCurrentEditorState() {
  if (!editorStateInitialized) return;
  projectEditorStates.set(activeEditorProjectId, {
    openFiles,
    activeFilePath,
    activePreviewPath,
    activeSurface,
    activeComposerPath,
    activeMainView,
    activeMainFilePath,
    previewReturnView,
    previewReturnFilePath,
    lastSentContent,
    lastSentTabPath,
    // B1: pane structure is per-project state.
    panes: panes.map((p) => ({
      id: p.id,
      tabIds: [...p.tabIds],
      activeTabId: p.activeTabId,
      size: p.size,
      slot: p.slot ?? null,
      view: p.view && p.view.type !== 'terminal' ? { ...p.view } : null,
    })),
    activePaneId,
    paneDirection,
    paneLayoutMode,
    gridTrackSizes: { cols: [...gridTrackSizes.cols], rows: [...gridTrackSizes.rows] },
    nextPaneId,
  });
}

async function restoreSkeletonPaneViews(projectId, paneList, isCurrent = () => true) {
  let searchRestored = false;
  let sessionsRestored = false;
  for (const pane of paneList) {
    if (!isCurrent()) return;
    const view = pane.view;
    if (!view) continue;
    if (view.type === 'file' && view.path) {
      await openFileInEditor(view.path, view.path.split(/[\\/]/).pop(), {
        activate: false,
        paneId: pane.id,
      });
      if (!isCurrent()) return;
      if (!openFiles.has(view.path)) pane.view = null;
    } else if (view.type === 'preview' && view.path) {
      const prefix = `preview:${projectId}:`;
      let sourcePath = view.sourcePath || null;
      if (!sourcePath && view.path.startsWith(prefix)) {
        sourcePath = view.path.slice(prefix.length);
        const agentMarker = sourcePath.lastIndexOf(':agent:');
        if (agentMarker >= 0) sourcePath = sourcePath.slice(0, agentMarker);
      }
      if (sourcePath) {
        await openFileInPreview(sourcePath, sourcePath.split(/[\\/]/).pop(), {
          projectId,
          previewPath: view.path,
          activate: false,
          allowOs: false,
          paneId: pane.id,
        });
        if (!isCurrent()) return;
      }
      if (!previewFiles.has(view.path)) pane.view = null;
    } else if (view.type === 'search') {
      if (searchRestored) {
        pane.view = null;
      } else {
        if (searchTabEl) {
          insertTabIntoPane(searchTabEl, pane.id);
          searchTabEl._paneId = pane.id;
        } else {
          createSearchTab(pane.id);
        }
        searchRestored = true;
      }
    } else if (view.type === 'sessions') {
      if (sessionsRestored) {
        pane.view = null;
      } else {
        if (sessionsTabEl) {
          insertTabIntoPane(sessionsTabEl, pane.id);
          sessionsTabEl._paneId = pane.id;
        } else {
          createSessionHistoryTab(pane.id);
        }
        sessionsRestored = true;
      }
    } else {
      pane.view = null;
    }
  }
}

async function restoreNonTerminalTabs(projectId, paneList, isCurrent = () => true) {
  const entries = savedNonTerminalTabs.filter((entry) => entry.projectId === projectId);
  let searchRestored = false;
  let attentionRestored = false;
  let sessionsRestored = false;
  for (const entry of entries) {
    if (!isCurrent()) return;
    const pane = paneList[entry.paneIndex];
    if (!pane) continue;
    if (entry.type === 'file' && entry.path) {
      await openFileInEditor(entry.path, entry.name || entry.path.split(/[\\/]/).pop(), {
        activate: false,
        paneId: pane.id,
      });
    } else if (entry.type === 'preview' && entry.path && entry.previewPath) {
      await openFileInPreview(entry.path, entry.name || entry.path.split(/[\\/]/).pop(), {
        projectId,
        previewPath: entry.previewPath,
        activate: false,
        allowOs: false,
        paneId: pane.id,
      });
    } else if (entry.type === 'search') {
      if (searchRestored) continue;
      if (searchTabEl) {
        insertTabIntoPane(searchTabEl, pane.id);
        searchTabEl._paneId = pane.id;
      } else {
        createSearchTab(pane.id);
      }
      searchRestored = true;
    } else if (entry.type === 'attention') {
      if (attentionRestored) continue;
      if (attentionTabEl) {
        insertTabIntoPane(attentionTabEl, pane.id);
        attentionTabEl._paneId = pane.id;
      } else {
        createAttentionTab(pane.id);
      }
      attentionRestored = true;
    } else if (entry.type === 'sessions') {
      if (sessionsRestored) continue;
      if (sessionsTabEl) {
        insertTabIntoPane(sessionsTabEl, pane.id);
        sessionsTabEl._paneId = pane.id;
      } else {
        createSessionHistoryTab(pane.id);
      }
      sessionsRestored = true;
    }
    if (!isCurrent()) return;
  }
}

async function switchProjectEditor(projectId) {
  if (editorStateInitialized && activeEditorProjectId === projectId) return;
  const selectionGeneration = projectSelectionGeneration;

  saveCurrentEditorState();
  syncMountedFileScroll();
  openFiles.forEach((f) => { if (f.tabEl) f.tabEl.style.display = 'none'; });
  // Hide all preview tabs, will show matching ones below
  previewFiles.forEach((f) => { f.tabEl.style.display = 'none'; });

  activeEditorProjectId = projectId;
  const state = projectEditorStates.get(projectId);
  let adoptedSkeleton = false;
  if (state) {
    openFiles = state.openFiles;
    activeFilePath = state.activeFilePath;
    activePreviewPath = getPreviewForProject(previewFiles, projectId, state.activePreviewPath);
    activeSurface = state.activeSurface === 'preview' && activePreviewPath ? 'preview' : 'editor';
    activeComposerPath = state.activeComposerPath && state.openFiles.has(state.activeComposerPath)
      ? state.activeComposerPath
      : SCRATCH_PATH;
    // 'search' is a live-only value (single search instance) — restoring it
    // would show the terminal while the focus context still says search.
    activeMainView = ['terminal', 'file', 'preview'].includes(state.activeMainView)
      ? state.activeMainView
      : 'terminal';
    activeMainFilePath = state.activeMainFilePath && state.openFiles.has(state.activeMainFilePath)
      ? state.activeMainFilePath
      : null;
    previewReturnView = state.previewReturnView || 'terminal';
    previewReturnFilePath = state.previewReturnFilePath && state.openFiles.has(state.previewReturnFilePath)
      ? state.previewReturnFilePath
      : null;
    lastSentContent = state.lastSentContent;
    lastSentTabPath = state.lastSentTabPath;
     paneLayoutMode = normalizePaneLayoutMode(
       state.paneLayoutMode,
       state.panes?.length > 1 ? state.paneDirection : 'single',
     );
     if (state.gridTrackSizes && Array.isArray(state.gridTrackSizes.cols) && Array.isArray(state.gridTrackSizes.rows)) {
       gridTrackSizes = { cols: [...state.gridTrackSizes.cols], rows: [...state.gridTrackSizes.rows] };
     }
    // B1: restore pane structure (validated against live tabs).
    panes = Array.isArray(state.panes) && state.panes.length > 0
      ? state.panes
        .map((p) => ({
          id: p.id,
          tabIds: (p.tabIds || []).filter((id) => tabs.has(id)),
          activeTabId: p.activeTabId !== null && tabs.has(p.activeTabId) ? p.activeTabId : null,
          size: Number(p.size) || 0,
          slot: Number.isInteger(p.slot) ? p.slot : null,
          view: p.view && p.view.type !== 'terminal' ? { ...p.view } : null,
        }))
        .filter((p) => paneLayoutMode === 'grid' || paneLayoutMode === 't' || p.tabIds.length > 0 || p.view)
      : [];
    if (panes.length === 0) {
      panes = [createEmptyPane(0)];
    }
    if (paneLayoutMode === 'grid' || paneLayoutMode === 't') {
      const targetCount = paneLayoutMode === 'grid' ? MAX_PANES : 3;
      while (panes.length < targetCount) panes.push(createEmptyPane(panes.length));
      normalizePaneSlots();
    }
    // Monotonic raise ONLY — per-project counters can be much lower, and a
    // lowered global counter makes splitFocusedPane allocate ids that
    // collide with skeleton/state panes adopted later.
    nextPaneId = Math.max(nextPaneId, Number(state.nextPaneId) || 1, ...panes.map((p) => p.id + 1));
    activePaneId = panes.some((p) => p.id === state.activePaneId) ? state.activePaneId : panes[0].id;
    paneDirection = state.paneDirection === 'column' ? 'column' : 'row';
    openFiles.forEach((f) => { if (f.tabEl) f.tabEl.style.display = ''; });
  } else {
    openFiles = new Map();
    activeFilePath = null;
    activePreviewPath = null;
    activeSurface = 'editor';
    activeComposerPath = SCRATCH_PATH;
    activeMainView = 'terminal';
    activeMainFilePath = null;
    previewReturnView = 'terminal';
    previewReturnFilePath = null;
    lastSentContent = '';
    lastSentTabPath = null;
    // B1: adopt a pane skeleton if background terminals were already filed
    // into this project before it was ever opened.
    const sk = projectPaneSkeletons.get(projectId);
    adoptedSkeleton = Boolean(sk && sk.panes.length > 0);
     paneLayoutMode = normalizePaneLayoutMode(
       sk?.layoutMode,
       sk?.panes?.length > 1 ? sk?.direction : 'single',
     );
     if (sk?.gridTrackSizes && Array.isArray(sk.gridTrackSizes.cols) && Array.isArray(sk.gridTrackSizes.rows)) {
       gridTrackSizes = { cols: [...sk.gridTrackSizes.cols], rows: [...sk.gridTrackSizes.rows] };
     }
    paneDirection = sk?.direction === 'column' ? 'column' : 'row';
    panes = sk && sk.panes.length > 0
      ? sk.panes.map((p) => ({ ...p, view: p.view && p.view.type !== 'terminal' ? { ...p.view } : null }))
      : [];
    if (panes.length === 0) panes = [createEmptyPane(0)];
    if (paneLayoutMode === 'grid' || paneLayoutMode === 't') {
      const targetCount = paneLayoutMode === 'grid' ? MAX_PANES : 3;
      while (panes.length < targetCount) panes.push(createEmptyPane(panes.length));
      normalizePaneSlots();
    }
    // Skeleton pane ids came from the global counter — never let the next
    // allocation collide with them.
    if (panes.length > 0) {
      nextPaneId = Math.max(nextPaneId, ...panes.map((p) => p.id + 1));
    }
    activePaneId = sk ? sk.activePaneId : null;
    projectPaneSkeletons.delete(projectId);
    editorStateInitialized = true;
    initScratchTab();
    saveCurrentEditorState();
  }

  if (adoptedSkeleton) {
    renderPanes();
    await restoreSkeletonPaneViews(
      projectId,
      panes,
      () => activeEditorProjectId === projectId && projectSelectionGeneration === selectionGeneration,
    );
    if (activeEditorProjectId !== projectId || projectSelectionGeneration !== selectionGeneration) return;
    await restoreNonTerminalTabs(
      projectId,
      panes,
      () => activeEditorProjectId === projectId && projectSelectionGeneration === selectionGeneration,
    );
    if (activeEditorProjectId !== projectId || projectSelectionGeneration !== selectionGeneration) return;
  }

  // Show preview tabs for this project
  previewFiles.forEach((f) => {
    if (f.projectId === projectId) {
      f.tabEl.style.display = '';
    }
  });

  activePreviewPath = getPreviewForProject(previewFiles, projectId, activePreviewPath);

  editorStateInitialized = true;
  const composer = openFiles.get(activeComposerPath) || openFiles.get(SCRATCH_PATH);
  if (composer) selectComposerTab(composer, { focus: false });
  const focusedView = focusedPane()?.view;
  if (focusedView?.type === 'file' && openFiles.has(focusedView.path)) {
    activeMainView = 'file';
    activeSurface = 'editor';
    switchEditorTab(focusedView.path, { focus: false });
  } else if (focusedView?.type === 'preview' && previewFiles.has(focusedView.path)) {
    activeMainView = 'preview';
    activeSurface = 'preview';
    await switchPreviewTab(focusedView.path);
    if (activeEditorProjectId !== projectId || projectSelectionGeneration !== selectionGeneration) return;
  } else if (focusedView?.type === 'search' && searchTabEl) {
    activeMainView = 'search';
    activeSurface = 'search';
    activateSearchTab();
  } else if (focusedView?.type === 'attention' && attentionTabEl) {
    activeMainView = 'attention';
    activeSurface = 'attention';
    activateAttentionTab();
  } else if (activeMainView === 'preview' && activePreviewPath) {
    await switchPreviewTab(activePreviewPath);
    if (activeEditorProjectId !== projectId || projectSelectionGeneration !== selectionGeneration) return;
  } else if (activeMainView === 'file' && activeMainFilePath) {
    switchEditorTab(activeMainFilePath, { focus: false });
  } else {
    const terminalId = projectActiveTab.get(projectId);
    if (terminalId !== undefined && tabs.has(terminalId)) switchTab(terminalId, { focus: false });
    else showMainSurface('terminal');
    activeMainView = 'terminal';
  }

  // B1: rebuild the pane DOM for the restored project and show each pane's
  // active terminal.
  validatePaneViews();
  renderPanes();
  showPaneActiveTerminals();
}

function removeProjectEditorState(projectId) {
  const state = projectEditorStates.get(projectId);
  if (state) {
    state.openFiles.forEach((f) => f.tabEl.remove());
    projectEditorStates.delete(projectId);
  }
  // Remove preview tabs for this project
  const previewToRemove = [];
  previewFiles.forEach((f, path) => {
    if (f.projectId === projectId) {
      f.tabEl.remove();
      previewToRemove.push(path);
    }
  });
  previewToRemove.forEach((p) => previewFiles.delete(p));
  if (!isPreviewForProject(previewFiles.get(activePreviewPath), activeEditorProjectId)) {
    activePreviewPath = null;
    activeSurface = 'editor';
    hidePreviewPane();
  }
  if (activeEditorProjectId === projectId) {
    editorStateInitialized = false;
    activeEditorProjectId = null;
    openFiles = new Map();
    activeFilePath = null;
    activeComposerPath = SCRATCH_PATH;
    activeMainView = 'terminal';
    activeMainFilePath = null;
    previewReturnView = 'terminal';
    previewReturnFilePath = null;
    lastSentContent = '';
    lastSentTabPath = null;
    panes = [];
    activePaneId = null;
    paneDirection = 'row';
    paneLayoutMode = 'single';
    nextPaneId = 1;
    paneEls.clear();
    switchProjectEditor(null);
  }
}

function makeEditorTabDraggable(tabEl, path) {
  tabEl.draggable = true;
  tabEl.addEventListener('dragstart', (e) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', path);
    draggedEditorTab = tabEl;
    draggedNonTerminalTab = tabEl; // B6: also track for pane D&D
    tabEl.classList.add('dragging');
  });
  tabEl.addEventListener('dragend', () => {
    tabEl.classList.remove('dragging');
    tabEl.parentElement?.querySelectorAll('.editor-tab').forEach(t => t.classList.remove('drag-over'));
    document.querySelectorAll('.pane-tab-bar-drag-over').forEach((el) => el.classList.remove('pane-tab-bar-drag-over'));
    document.querySelectorAll('.terminal-pane-item.drop-target').forEach((el) => el.classList.remove('drop-target'));
    draggedEditorTab = null;
    draggedNonTerminalTab = null;
  });
  tabEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  });
  tabEl.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (draggedEditorTab && tabEl !== draggedEditorTab) {
      tabEl.classList.add('drag-over');
    }
  });
  tabEl.addEventListener('dragleave', () => {
    tabEl.classList.remove('drag-over');
  });
  tabEl.addEventListener('drop', (e) => {
    e.preventDefault();
    tabEl.classList.remove('drag-over');
    if (!draggedEditorTab || draggedEditorTab === tabEl) return;
    if (draggedEditorTab.parentElement === tabEl.parentElement) {
      // Same-bar reorder — consume here so the pane bar's cross-pane
      // handler doesn't also fire and steal focus.
      e.stopPropagation();
      tabEl.parentElement.insertBefore(draggedEditorTab, tabEl);
    }
    // Different bar: let it bubble to the pane bar for cross-pane move.
  });
}

function initScratchTab() {
  const tabEl = document.createElement('div');
  tabEl.dataset.path = SCRATCH_PATH;

  // Crash-safe draft: restore unsent scratch text for this project.
  const drafts = loadScratchDrafts();
  const draft = activeEditorProjectId ? drafts[activeEditorProjectId] : null;
  const scratchData = {
    path: SCRATCH_PATH,
    name: 'scratch',
    content: typeof draft === 'string' ? draft : '',
    originalContent: '',
    tabEl,
    isScratch: true,
  };
  openFiles.set(SCRATCH_PATH, scratchData);
  activeFilePath = SCRATCH_PATH;
  activeComposerPath = SCRATCH_PATH;
  showEditorPane();
}

// Unsent scratch text survives app restarts (per project). Debounced so
// typing never blocks on storage; flushed on unload for crash safety.
const SCRATCH_DRAFTS_KEY = 'pm-scratch-drafts';
let scratchDraftTimer = null;
let pendingScratchDraft = null;

function loadScratchDrafts() {
  try {
    return JSON.parse(localStorage.getItem(SCRATCH_DRAFTS_KEY)) || {};
  } catch {
    return {};
  }
}

function flushScratchDraft() {
  if (scratchDraftTimer) {
    clearTimeout(scratchDraftTimer);
    scratchDraftTimer = null;
  }
  const pending = pendingScratchDraft;
  pendingScratchDraft = null;
  if (!pending) return;
  try {
    const all = loadScratchDrafts();
    if (pending.content) {
      all[pending.projectId] = pending.content;
    } else {
      delete all[pending.projectId];
    }
    localStorage.setItem(SCRATCH_DRAFTS_KEY, JSON.stringify(all));
  } catch {
    // Storage full / unavailable: drafts are best-effort.
  }
}

function queueScratchDraftSave() {
  const f = openFiles.get(activeComposerPath) || openFiles.get(SCRATCH_PATH);
  if (!f || !f.isScratch) return;
  const next = {
    projectId: activeEditorProjectId,
    filePath: f.path,
    content: f.content,
  };
  if (pendingScratchDraft && (
    pendingScratchDraft.projectId !== next.projectId
    || pendingScratchDraft.filePath !== next.filePath
  )) {
    flushScratchDraft();
  }
  pendingScratchDraft = next;
  if (scratchDraftTimer) clearTimeout(scratchDraftTimer);
  scratchDraftTimer = setTimeout(() => {
    scratchDraftTimer = null;
    flushScratchDraft();
  }, 1000);
}
window.addEventListener('beforeunload', () => {
  flushScratchDraft();
  saveCurrentEditorState();
  void saveLayout();
});

// ============================================================
// File preview (image / html / markdown)
// ============================================================

const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico'];
const HTML_EXTS  = ['.html', '.htm'];
const MD_EXTS    = ['.md', '.markdown'];

function getExt(name) {
  const i = name.lastIndexOf('.');
  return i >= 0 ? name.slice(i).toLowerCase() : '';
}
function isImage(name)    { return IMAGE_EXTS.includes(getExt(name)); }
function isHtml(name)     { return HTML_EXTS.includes(getExt(name)); }
function isMarkdown(name) { return MD_EXTS.includes(getExt(name)); }
function isPreviewable(name) {
  return isImage(name) || isHtml(name) || isMarkdown(name);
}

function encodeFilePath(pathname) {
  return String(pathname)
    .split('/')
    .map((segment) => encodeURIComponent(segment).replace(/%3A/gi, ':'))
    .join('/');
}

function toFileUrl(filePath) {
  let normalized = String(filePath).replace(/\\/g, '/');
  if (normalized.startsWith('//')) {
    const unc = normalized.slice(2);
    const slash = unc.indexOf('/');
    const host = slash >= 0 ? unc.slice(0, slash) : unc;
    const pathname = slash >= 0 ? unc.slice(slash) : '/';
    return `file://${encodeURIComponent(host)}${encodeFilePath(pathname)}`;
  }
  if (!normalized.startsWith('/')) normalized = `/${normalized}`;
  return `file://${encodeFilePath(normalized)}`;
}

function fileUrlToPath(url, platform = IS_WIN) {
  const parsed = new URL(url);
  if (parsed.protocol !== 'file:') throw new Error('Not a file URL');
  const pathname = decodeURIComponent(parsed.pathname);
  const host = parsed.hostname && parsed.hostname !== 'localhost'
    ? decodeURIComponent(parsed.hostname)
    : '';
  let result = host ? `//${host}${pathname}` : pathname;
  if (platform === 'win32') {
    if (/^\/[A-Za-z]:\//.test(result)) result = result.slice(1);
    result = result.replace(/\//g, '\\');
  }
  return result;
}

function pathDirname(p) {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  if (i < 0) return '';
  if (i === 2 && /^[A-Za-z]:[\\/]/.test(p)) return p.slice(0, 3);
  return p.slice(0, i) || (p[0] === '/' ? '/' : '');
}

function normalizeComparablePath(value) {
  let normalized = String(value).replace(/\\/g, '/');
  while (normalized.length > 1 && normalized.endsWith('/')) normalized = normalized.slice(0, -1);
  return IS_WIN ? normalized.toLowerCase() : normalized;
}

function isPathWithin(candidate, root) {
  const normalizedCandidate = normalizeComparablePath(candidate);
  const normalizedRoot = normalizeComparablePath(root);
  if (normalizedCandidate === normalizedRoot) return true;
  const boundary = normalizedRoot.endsWith('/') ? normalizedRoot : `${normalizedRoot}/`;
  return normalizedCandidate.startsWith(boundary);
}

function joinPath(base, sub) {
  // Normalize separators and join. Handles Windows backslash paths.
  const sep = base.includes('\\') && !base.includes('/') ? '\\' : '/';
  const trimmedBase = base.replace(/[\\/]+$/, '');
  const trimmedSub = sub.replace(/^[\\/]+/, '');
  return trimmedBase + sep + trimmedSub.replace(/\//g, sep);
}

const MD_CSS = `
body { margin:0; padding:24px; color:#c8ccd4; background:#1c1f24; font-family:${PREVIEW_FONT}; font-size:13px; line-height:1.6; }
a { color:#4d8480; }
h1,h2,h3,h4,h5,h6 { color:#f0f2f5; margin-top:24px; margin-bottom:16px; line-height:1.25; }
h1 { font-size:2em; border-bottom:1px solid #2e333b; padding-bottom:.3em; }
h2 { font-size:1.5em; border-bottom:1px solid #2e333b; padding-bottom:.3em; }
code { background:#23272e; padding:.2em .4em; border-radius:6px; font-family:${PREVIEW_FONT}; font-size:85%; }
pre { background:#23272e; padding:16px; border-radius:6px; overflow:auto; }
pre code { background:transparent; padding:0; font-size:100%; }
blockquote { border-left:4px solid #2e333b; color:#6b7280; margin:0; padding:0 16px; }
table { border-collapse:collapse; }
th,td { border:1px solid #2e333b; padding:6px 13px; }
img { max-width:100%; }
hr { border:0; border-top:1px solid #2e333b; }
`;

function getPreviewScrollbarCss() {
  const tokens = getComputedStyle(document.documentElement);
  const names = [
    '--scrollbar-size',
    '--scrollbar-border',
    '--scrollbar-radius',
    '--scrollbar-track',
    '--scrollbar-thumb',
    '--scrollbar-thumb-hover',
  ];
  const resolveToken = (name, seen = new Set()) => {
    if (seen.has(name)) return '';
    seen.add(name);
    return tokens.getPropertyValue(name).trim().replace(/var\((--[\w-]+)\)/g, (_match, nested) => (
      resolveToken(nested, seen)
    ));
  };
  const guestTokens = names.map((name) => `${name}:${resolveToken(name)};`).join('');
  return `:root{${guestTokens}}\n${sharedScrollbarCss}`;
}

// ページ内アンカー（目次リンク）を自前で処理する。
// <base> を置いているため `#foo` は file:// のベース URL に解決され、
// 素のままだとページ内移動ではなく「別ページへの遷移」になってしまう。
// executeJavaScript はページの CSP の影響を受けないので注入できる。
//
// ついでに:
// - 全リンクのクリックを preventDefault し、webview のナビゲーションを阻止する。
//   <webview> の will-navigate の preventDefault() は効かないため、
//   ゲストページ側でクリックを止める必要がある。
// - リンクURLは console.log の特殊プレフィックス経由でrendererに通知する。
// - contextmenu イベントをキャッチし、選択テキストとリンクURLを
//   window.__pmContextMenu に保存する。
const PREVIEW_ANCHOR_SCRIPT = `(() => {
  if (window.__pmAnchorsBound) return true;
  window.__pmAnchorsBound = true;
  document.addEventListener('click', (event) => {
    const link = event.target.closest && event.target.closest('a[href]');
    if (!link) return;
    const href = link.getAttribute('href') || '';
    if (href.startsWith('#') && href !== '#') {
      event.preventDefault();
      let id = href.slice(1);
      try { id = decodeURIComponent(id); } catch (e) { /* 生の値のまま使う */ }
      const target = document.getElementById(id)
        || document.getElementsByName(id)[0]
        || document.getElementById(href.slice(1));
      if (target) target.scrollIntoView({ block: 'start' });
      return;
    }
    // 全リンクのデフォルト遷移を阻止。
    // will-navigate の preventDefault() が <webview> で効かないため。
    event.preventDefault();
    // リンクURLを console.log 経由で renderer に通知。
    // CSP で postMessage が使えないため、console-message イベントで受ける。
    const url = link.href;
    if (url) console.log('__pm_navigate:' + url);
  }, true);
  document.addEventListener('contextmenu', (event) => {
    const link = event.target.closest && event.target.closest('a[href]');
    const selection = window.getSelection ? window.getSelection().toString() : '';
    window.__pmContextMenu = {
      clientX: event.clientX,
      clientY: event.clientY,
      linkHref: link ? link.href : null,
      linkText: link ? link.textContent : null,
      hasSelection: !!(selection && selection.trim()),
      selection: selection || '',
    };
  }, true);
  return true;
})()`;

previewWebview.addEventListener('dom-ready', () => {
  previewWebview.insertCSS(getPreviewScrollbarCss()).catch((error) => {
    console.warn('[preview] Failed to apply scrollbar style:', error);
  });
  guestJs(previewWebview.executeJavaScript(PREVIEW_ANCHOR_SCRIPT), 2000, 'bind in-page anchors').catch((error) => {
    console.warn('[preview] Failed to bind in-page anchors:', error);
  });});

// プレビュー内のナビゲーションを制御する。
// ゲストページ側でクリックを preventDefault しているので、
// webview の will-navigate は発火しない（または発火しても無視）。
// リンクURLは console.log の特殊プレフィックス経由で通知される。
//
// - file:// の相対リンク → PM のプレビュー機構で開く
// - http(s):// の外部リンク → モーダルで確認してから OS ブラウザで開く
// - それ以外 → 無視
previewWebview.addEventListener('console-message', async (e) => {
  // e.message はゲストページの console.log の出力
  const msg = e.message;
  if (!msg || typeof msg !== 'string') return;
  const prefix = '__pm_navigate:';
  if (!msg.startsWith(prefix)) return;
  const url = msg.slice(prefix.length).trim();

  if (url.startsWith('file://')) {
    try {
      const filePath = fileUrlToPath(url);
      const name = filePath.split(/[/\\]/).pop();
      dispatch('open_preview', { path: filePath, name });
    } catch (error) {
      console.warn('[preview] Failed to handle navigation to', url, error);
    }
    return;
  }

  if (url.startsWith('http://') || url.startsWith('https://')) {
    const ok = await showConfirm('Open external link?', url);
    if (ok) {
      window.api.openInOs(url);
    }
    return;
  }

  // その他のプロトコル（mailto:, tel: 等）は無視
});

// will-navigate はフォールバック。ゲスト側で preventDefault できなかった
// 場合（JS無効化時など）の最終防波堤。ただし <webview> では
// preventDefault() が効かないことがあるため、ここで止められない場合は
// console-message 経由の処理に頼る。
previewWebview.addEventListener('will-navigate', (e) => {
  const url = e.url;
  if (!url || url === previewWebview.src) return;
  // ゲスト側で処理済みのはずなので、念のためブロックだけする
  e.preventDefault();
});

// ============================================================
// Preview context menu (copy selection, link actions)
// ============================================================

let previewContextInfo = null;

previewWebview.addEventListener('contextmenu', async (e) => {
  e.preventDefault();
  // ゲストページから contextmenu 情報を取得
  try {
    const info = await guestJs(previewWebview.executeJavaScript(`window.__pmContextMenu || null`), 1500, 'context menu info');
    previewContextInfo = info;
  } catch {
    previewContextInfo = null;
  }

  // webviewの座標系はゲストページ内。rendererの座標系に変換するため、
  // webview要素の画面上の位置を加える。
  const rect = previewWebview.getBoundingClientRect();
  const x = rect.left + (info?.clientX || e.clientX - rect.left);
  const y = rect.top + (info?.clientY || e.clientY - rect.top);

  showPreviewContextMenu(x, y, previewContextInfo);
});

function showPreviewContextMenu(x, y, info) {
  previewContextMenu.innerHTML = '';
  const items = [];

  // 選択テキストがある場合：コピー
  if (info?.hasSelection) {
    items.push({ action: 'copy-selection', label: 'Copy' });
  }

  // リンク上の場合：URL関連のメニュー
  if (info?.linkHref) {
    const href = info.linkHref;
    if (items.length > 0) items.push({ separator: true });
    items.push({ action: 'link-open-tab', label: 'Open Link in New Tab', url: href });
    items.push({ action: 'link-open-browser', label: 'Open Link in Browser', url: href });
    items.push({ action: 'link-open-os', label: 'Open Link in OS', url: href });
    items.push({ action: 'link-copy', label: 'Copy Link Address', url: href });
  }

  if (items.length === 0) return;

  for (const item of items) {
    if (item.separator) {
      const sep = document.createElement('div');
      sep.className = 'context-menu-separator';
      previewContextMenu.appendChild(sep);
      continue;
    }
    const el = document.createElement('div');
    el.className = 'context-menu-item';
    el.dataset.action = item.action;
    if (item.url) el.dataset.url = item.url;
    el.textContent = item.label;
    previewContextMenu.appendChild(el);
  }

  previewContextMenu.classList.remove('hidden');
  previewContextMenu.style.left = Math.min(x, window.innerWidth - 200) + 'px';
  previewContextMenu.style.top = Math.min(y, window.innerHeight - 200) + 'px';
}

previewContextMenu.addEventListener('click', async (e) => {
  const item = e.target.closest('.context-menu-item');
  if (!item) return;
  const action = item.dataset.action;
  const url = item.dataset.url;
  previewContextMenu.classList.add('hidden');

  if (action === 'copy-selection' && previewContextInfo?.selection) {
    try {
      await navigator.clipboard.writeText(previewContextInfo.selection);
      showToast({ key: 'preview-copy', message: 'Copied' });
    } catch {}
  } else if (action === 'link-open-tab' && url) {
    // file:// はPMのプレビューで開く、http(s):// はブラウザタブで開く
    if (url.startsWith('file://')) {
      try {
        const filePath = fileUrlToPath(url);
        const name = filePath.split(/[/\\]/).pop();
        dispatch('open_preview', { path: filePath, name });
      } catch {}
    } else {
      // ブラウザタブとして開く
      openBrowserUrl(url);
    }
  } else if (action === 'link-open-browser' && url) {
    const ok = await showConfirm('Open external link?', url);
    if (ok) window.api.openInOs(url);
  } else if (action === 'link-open-os' && url) {
    const ok = await showConfirm('Open external link?', url);
    if (ok) window.api.openInOs(url);
  } else if (action === 'link-copy' && url) {
    try {
      await navigator.clipboard.writeText(url);
      showToast({ key: 'preview-copy', message: 'Copied', detail: url });
    } catch {}
  }
});

// Preview loading indicator: the switch pipeline (file read, scroll capture
// gate, guest load) can take seconds on a busy guest. Without an explicit
// processing state the human cannot tell a slow load from a dead click — and
// a superseded switch used to leave the previous file on screen silently.
let previewLoadingPath = null;

function beginPreviewLoading(previewPath, name) {
  previewLoadingPath = previewPath;
  if (previewLoadingLabel) previewLoadingLabel.textContent = `Loading ${name}…`;
  previewLoading?.classList.remove('hidden');
}

function endPreviewLoading(previewPath) {
  // A newer load owns the indicator once it has begun; never hide for it.
  if (previewPath && previewLoadingPath !== previewPath) return;
  previewLoadingPath = null;
  previewLoading?.classList.add('hidden');
}

async function openFileInPreview(filePath, name, options = {}) {
  const projectId = options.projectId ?? activeEditorProjectId;
  const projectSelection = projectSelectionGeneration;
  let activate = options.activate !== false;
  const allowOs = options.allowOs !== false;
  const paneId = options.paneId ?? null;
  const previewPath = options.previewPath || makePreviewPath(projectId, filePath);
  beginPreviewLoading(previewPath, name);
  if (shouldOpenInOsByName(name)) {
    endPreviewLoading(previewPath);
    if (allowOs) {
      await window.api.openInOs(filePath);
      showToast({ key: `open-os:${filePath}`, message: 'Opened with the default app', detail: name });
    }
    return { shown: false, previewPath: null, reason: 'file type is not supported by the preview' };
  }
  if (previewFiles.has(previewPath)) {
    let loaded = true;
    if (activate) {
      loaded = await switchPreviewTab(previewPath, { preserveAttention: options.preserveAttention });
    } else {
      endPreviewLoading(previewPath);
    }
    return {
      shown: loaded && activate && activeEditorProjectId === projectId && activePreviewPath === previewPath,
      previewPath,
      reason: !loaded
        ? 'preview was superseded before it finished rendering'
        : (activate ? 'reused existing preview tab' : 'existing preview tab left in background'),
    };
  }

  let initialContent;
  if (!isImage(name)) {
    const result = await window.api.readFile(filePath);
    if (!result.success) {
      endPreviewLoading(previewPath);
      return { shown: false, previewPath: null, reason: result.error || 'failed to read file' };
    }
    // The user may have switched projects while the read was in flight —
    // park the preview in its own project, never in the new project's panes.
    if (activeEditorProjectId !== projectId) {
      activate = false;
    } else if (projectSelectionGeneration !== projectSelection) {
      endPreviewLoading(previewPath);
      return { shown: false, previewPath: null, reason: 'project changed while preview was loading' };
    }
    if (result.isBinary) {
      endPreviewLoading(previewPath);
      if (allowOs) {
        await window.api.openInOs(filePath);
        showToast({ key: `open-os:${filePath}`, message: 'Opened binary with the default app', detail: name });
      }
      return { shown: false, previewPath: null, reason: 'binary file cannot be previewed' };
    }
    initialContent = result.content;
  }

  if (previewFiles.has(previewPath)) {
    if (activate) {
      await switchPreviewTab(previewPath, { preserveAttention: options.preserveAttention });
    } else {
      endPreviewLoading(previewPath);
    }
    return {
      shown: activate && activeEditorProjectId === projectId && activePreviewPath === previewPath,
      previewPath,
      reason: activate ? 'reused concurrently opened preview tab' : 'preview was superseded before it finished rendering',
    };
  }

  const fileData = {
    path: filePath,
    name,
    tabEl: null,
    isPreview: true,
    previewPath,
    projectId,
    initialContent,
    scrollPosition: { x: 0, y: 0 },
    paneId: paneId ?? focusedPane()?.id ?? null,
  };

  const tabEl = createMainTab({
    kind: 'preview',
    ident: { key: 'path', value: previewPath },
    label: name,
    actions: {
      onSwitch: () => dispatch('switch_tab', { filePath: previewPath }),
      onClose: () => dispatch('close_tab', { filePath: previewPath }),
      onContext: (_v, x, y) => showTabContextMenu(x, y, { kind: 'preview', previewPath, filePath }),
    },
  });
  // A6: tooltip with full path
  tabEl.title = `Preview — ${filePath}`;

  insertTabIntoPane(tabEl, paneId);
  fileData.tabEl = tabEl;
  fileData.paneId = fileData.paneId ?? focusedPane()?.id ?? null;
  previewFiles.set(previewPath, fileData);

  // Tabs belonging to another project are prepared in the background. They
  // become visible when the human switches to that project themselves.
  tabEl.style.display = projectId === activeEditorProjectId ? '' : 'none';

  if (activate && projectId === activeEditorProjectId) {
    // NOTE: do NOT showPreviewPane() here before switchPreviewTab. At this
    // point activePreviewPath still points at the PREVIOUS preview, so
    // hosting would re-host the old file into the focused pane and rewrite
    // its tab's paneId — the "first tab migrates to the other pane" bug.
    // switchPreviewTab sets activePreviewPath first and shows the pane itself.
    try {
      const loaded = await switchPreviewTab(previewPath, { preserveAttention: options.preserveAttention });
      if (!loaded || activePreviewPath !== previewPath) {
        return { shown: false, previewPath, reason: 'preview was superseded before it finished rendering' };
      }
    } catch (error) {
      closePreviewTab(previewPath);
      endPreviewLoading(previewPath);
      return { shown: false, previewPath: null, reason: error.message || 'failed to render preview' };
    }
    return { shown: true, previewPath, reason: 'opened in preview pane' };
  }

  endPreviewLoading(previewPath);
  return {
    shown: false,
    previewPath,
    reason: projectId === activeEditorProjectId
      ? 'preview tab created without activation'
      : 'preview tab created in another project',
  };
}

async function openBrowserUrl(value) {
  const url = normalizeLocalBrowserUrl(value);
  if (!url) {
    showToast({
      key: 'browser-url-error',
      message: 'Only local HTTP URLs can be opened',
      detail: 'Use localhost, 127.0.0.1, or [::1]',
      type: 'error',
      persistent: true,
    });
    return;
  }

  const projectId = activeEditorProjectId;
  const previewPath = `browser:${projectId || 'global'}:${url}`;
  if (previewFiles.has(previewPath)) {
    await switchPreviewTab(previewPath);
    return;
  }

  const name = getBrowserTabLabel(url);
  const fileData = {
    path: url,
    name,
    tabEl: null,
    isPreview: true,
    isBrowser: true,
    previewPath,
    projectId,
    scrollPosition: { x: 0, y: 0 },
    paneId: focusedPane()?.id ?? null,
  };
  const tabEl = createMainTab({
    kind: 'browser',
    ident: { key: 'path', value: previewPath },
    label: name,
    actions: {
      onSwitch: () => dispatch('switch_tab', { filePath: previewPath }),
      onClose: () => dispatch('close_tab', { filePath: previewPath }),
      onContext: (_v, x, y) => showTabContextMenu(x, y, { kind: 'browser', previewPath, filePath: url }),
    },
  });
  tabEl.title = url;

  insertTabIntoPane(tabEl);
  fileData.tabEl = tabEl;
  previewFiles.set(previewPath, fileData);
  await switchPreviewTab(previewPath);
}

let pendingPreviewLoad = null;
let pendingPreviewScrollCapture = Promise.resolve();
let previewSwitchSerial = 0;

// A guest executeJavaScript can hang forever (never resolve NOR reject)
// when the guest WebContents was destroyed mid-flight (pane moves, aborted
// loads). Anything awaiting such a promise freezes that whole flow —
// notably switchPreviewTab awaits the shared pendingPreviewScrollCapture,
// so one poisoned capture kills ALL later preview switches. Every guest
// call site must go through this timeout.
function guestJs(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => {
      console.warn(`[preview] guest call timed out after ${ms}ms: ${label}`);
      resolve(null);
    }, ms)),
  ]);
}

async function capturePreviewScroll(f) {
  if (!f) return;
  try {
    const position = await guestJs(previewWebview.executeJavaScript(`(() => {
      const root = document.scrollingElement || document.documentElement;
      return { x: root.scrollLeft || window.scrollX || 0, y: root.scrollTop || window.scrollY || 0 };
    })()`), 1500, 'capture scroll');
    if (position && Number.isFinite(position.x) && Number.isFinite(position.y)) {
      f.scrollPosition = { x: position.x, y: position.y };
    }
  } catch (error) {
    console.warn('[preview] Failed to capture scroll position:', error);
  }
}

function queueVisiblePreviewScrollCapture() {
  const preview = previewFiles.get(activePreviewPath);
  pendingPreviewScrollCapture = capturePreviewScroll(preview);
  return pendingPreviewScrollCapture;
}

async function restorePreviewScroll(f) {
  if (!f || !f.scrollPosition) return;
  const { x, y } = f.scrollPosition;
  if (!x && !y) return;
  try {
    await guestJs(previewWebview.executeJavaScript(`(() => {
      const root = document.scrollingElement || document.documentElement;
      root.scrollLeft = ${Number(x) || 0};
      root.scrollTop = ${Number(y) || 0};
      return { x: root.scrollLeft, y: root.scrollTop };
    })()`), 1500, 'restore scroll');
  } catch (error) {
    console.warn('[preview] Failed to restore scroll position:', error);
  }
}

function loadPreviewUrl(url, revealRange = null, scrollPosition = null) {
  // Assigning src is safe before the webview's initial dom-ready event.
  // loadURL() would reject until the guest WebContents has been created.
  if (pendingPreviewLoad) pendingPreviewLoad.cancel();
  // Same document already loaded (e.g. re-showing after a pane move that
  // kept the guest alive): skip the reload, just re-apply scroll/reveal.
  // Re-assigning an identical src aborts the current load (ERR_ABORTED noise)
  // and restarts the whole settling pipeline for no benefit.
  try {
    if (previewWebview.getURL() === url) {
      previewWebview.classList.add('settling');
      const done = (async () => {
        try {
          if (revealRange) {
            await guestJs(previewWebview.executeJavaScript(`(() => {
              const target = document.querySelector('[data-pm-line="${revealRange.start}"]');
              if (target) target.scrollIntoView({ block: 'center' });
              return !!target;
            })()`), 2000, 'reveal line (same url)');
          } else if (scrollPosition && (scrollPosition.x || scrollPosition.y)) {
            await guestJs(previewWebview.executeJavaScript(`(() => {
              const root = document.scrollingElement || document.documentElement;
              root.scrollLeft = ${Number(scrollPosition.x) || 0};
              root.scrollTop = ${Number(scrollPosition.y) || 0};
              return true;
            })()`), 2000, 'restore scroll (same url)');
          }
        } catch (error) {
          console.warn('[preview] Failed to re-apply scroll:', error);
        }
        previewWebview.classList.remove('settling');
        return true;
      })();
      return guestJs(done, 4000, 'same-url reposition');
    }
  } catch { /* getURL unavailable before first load — fall through */ }
  // スクロール位置は dom-ready のうちに当てる。読み込み完了後に当てると
  // 先頭で描画されてから動くため、その移動が見えてしまう。
  // 位置が確定するまではゲストページ内で visibility:hidden にして
  // 描画を隠す。ホスト側の #preview-webview.settling だけでは
  // webview のゲストコンテンツまで隠れないため、ゲスト側にも注入する。
  previewWebview.classList.add('settling');
  const loaded = new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      previewWebview.removeEventListener('dom-ready', onReady);
      clearTimeout(timeoutId);
      previewWebview.classList.remove('settling');
      if (pendingPreviewLoad?.finish === finish) pendingPreviewLoad = null;
      resolve(value);
    };
    const onReady = async () => {
      // ゲストページを隠す（スクロール前に隠さないと先頭が見える）
      try {
        await guestJs(previewWebview.executeJavaScript(`(() => {
          document.documentElement.style.visibility = 'hidden';
          return true;
        })()`), 2000, 'hide guest');
      } catch { /* 初回 dom-ready ではゲストが準備中の可能性 */ }

      if (revealRange) {
        try {
          await guestJs(previewWebview.executeJavaScript(`(() => {
            const target = document.querySelector('[data-pm-line="${revealRange.start}"]');
            if (target) target.scrollIntoView({ block: 'center' });
            return !!target;
          })()`), 2000, 'reveal line');
        } catch (error) {
          console.warn('[preview] Failed to reveal line:', error);
        }
      } else if (scrollPosition && (scrollPosition.x || scrollPosition.y)) {
        try {
          await guestJs(previewWebview.executeJavaScript(`(() => {
            const root = document.scrollingElement || document.documentElement;
            root.scrollLeft = ${Number(scrollPosition.x) || 0};
            root.scrollTop = ${Number(scrollPosition.y) || 0};
            return { x: root.scrollLeft, y: root.scrollTop };
          })()`), 2000, 'restore scroll on load');
        } catch (error) {
          console.warn('[preview] Failed to restore scroll position:', error);
        }
      }

      // スクロール位置が確定してからゲストページを表示
      try {
        await guestJs(previewWebview.executeJavaScript(`(() => {
          document.documentElement.style.visibility = '';
          return true;
        })()`), 2000, 'unhide guest');
      } catch { /* ゲストが既に破棄されている場合は無視 */ }

      finish(true);
    };
    const timeoutId = setTimeout(() => finish(false), 10000);
    pendingPreviewLoad = { finish, cancel: () => finish(false) };
    previewWebview.addEventListener('dom-ready', onReady);
  });
  previewWebview.src = url;
  return loaded;
}

function loadPreviewHtml(html, revealRange = null, scrollPosition = null) {
  return loadPreviewUrl(`data:text/html;charset=UTF-8,${encodeURIComponent(html)}`, revealRange, scrollPosition);
}

// marked v18 は見出しに id を付けない（headerIds は廃止された）。
// 目次リンクは GitHub 互換のスラッグを指すため、同じ規則で id を補う。
function slugifyHeading(text) {
  return String(text).trim().toLowerCase()
    .replace(/[ -⁯⸀-⹿\\'!"#$%&()*+,./:;<=>?@[\]^`{|}~]/g, '')
    .replace(/\s+/g, '-');
}

function addHeadingIds(doc) {
  const used = new Map();
  for (const heading of doc.querySelectorAll('h1, h2, h3, h4, h5, h6')) {
    if (heading.id) continue;
    const base = slugifyHeading(heading.textContent);
    if (!base) continue;
    const seen = used.get(base) || 0;
    used.set(base, seen + 1);
    heading.id = seen === 0 ? base : `${base}-${seen}`;
  }
}

function buildSafePreviewDocument(source, baseUrl, extraStyle = '', { headingIds = false } = {}) {
  const sanitized = DOMPurify.sanitize(source, { WHOLE_DOCUMENT: true });
  const doc = new DOMParser().parseFromString(sanitized, 'text/html');
  doc.querySelectorAll('base, meta[http-equiv]').forEach((el) => el.remove());
  if (headingIds) addHeadingIds(doc);

  const csp = doc.createElement('meta');
  csp.httpEquiv = 'Content-Security-Policy';
  csp.content = PREVIEW_CSP;
  doc.head.prepend(csp);

  const base = doc.createElement('base');
  base.href = baseUrl;
  doc.head.appendChild(base);

  const style = doc.createElement('style');
  style.textContent = `body { font-family:${PREVIEW_FONT}; }\n${extraStyle}`;
  doc.head.appendChild(style);

  return `<!DOCTYPE html>${doc.documentElement.outerHTML}`;
}

function isActivePreview(f) {
  if (!f || activeEditorProjectId !== f.projectId) return false;
  if (activePreviewPath === f.previewPath) return true;
  // B1: a preview hosted (visible) in ANY pane keeps loading even when the
  // global attention moved elsewhere — otherwise touching another pane
  // aborts this pane's in-flight load.
  return panes.some((p) => p.view && p.view.type === 'preview' && p.view.path === f.previewPath);
}

function isPreviewVisibleAnywhere(f) {
  if (!f) return false;
  if (mainSurface.dataset.surface === 'preview' && activePreviewPath === f.previewPath) return true;
  return panes.some((p) => p.view && p.view.type === 'preview' && p.view.path === f.previewPath);
}

async function readPreviewText(f, allowOs = true) {
  if (f.initialContent !== undefined) {
    const content = f.initialContent;
    f.initialContent = undefined;
    return content;
  }

  const result = await window.api.readFile(f.path);
  if (!result.success || !isActivePreview(f)) return null;
  if (result.isBinary) {
    if (allowOs) {
      await window.api.openInOs(f.path);
      showToast({ key: `open-os:${f.path}`, message: 'Opened binary with the default app', detail: f.name });
    }
    if (isActivePreview(f)) closePreviewTab(f.previewPath);
    return null;
  }
  return result.content;
}

function buildLinePreviewDocument(content, baseUrl, line, endLine) {
  const lines = String(content).split('\n');
  const range = clampLineRange(line, endLine, lines.length);
  const lineHtml = lines.map((value, index) => {
    const lineNumber = index + 1;
    const escaped = escapeHtml(value || ' ');
    const highlighted = lineNumber >= range.start && lineNumber <= range.end ? ' pm-highlight' : '';
    return `<span class="pm-source-line${highlighted}" data-pm-line="${lineNumber}"><span class="pm-line-number">${lineNumber}</span><span class="pm-line-text">${escaped}</span></span>`;
  }).join('');
  const css = `${MD_CSS}
body { padding:0; }
.pm-source { margin:0; padding:18px 0; overflow:visible; background:#0d1117; }
.pm-source-line { display:flex; min-height:1.45em; white-space:pre; }
.pm-line-number { box-sizing:border-box; flex:0 0 5em; padding:0 1em; color:#6e7681; text-align:right; user-select:none; }
.pm-line-text { flex:1; padding-right:24px; }
.pm-highlight { background:rgba(210,153,34,.24); box-shadow:inset 3px 0 #d29922; }
`;
  const source = `<body><pre class="pm-source"><code>${lineHtml}</code></pre></body>`;
  return {
    html: buildSafePreviewDocument(source, baseUrl, css),
    range,
  };
}

async function loadPreviewContent(f, reveal = null, allowOs = true) {
  // 前回見ていた位置。描画前に当てるため読み込み経路へ渡す。
  const restoreTo = reveal ? null : f.scrollPosition || null;

  if (f.isBrowser) {
    if (!isActivePreview(f)) return false;
    return await loadPreviewUrl(f.path, null, restoreTo);
  }
  if (isImage(f.name)) {
    if (!isActivePreview(f)) return false;
    return await loadPreviewUrl(toFileUrl(f.path), null, restoreTo);
  }

  if (reveal?.line) {
    const content = await readPreviewText(f, allowOs);
    if (content === null || !isActivePreview(f)) return false;
    const baseUrl = toFileUrl(pathDirname(f.path)) + '/';
    const document = buildLinePreviewDocument(content, baseUrl, reveal.line, reveal.endLine);
    return await loadPreviewHtml(document.html, document.range);
  }

  if (isHtml(f.name)) {
    const content = await readPreviewText(f, allowOs);
    if (content === null || !isActivePreview(f)) return false;
    const baseUrl = toFileUrl(pathDirname(f.path)) + '/';
    return await loadPreviewHtml(buildSafePreviewDocument(content, baseUrl), null, restoreTo);
  } else if (isMarkdown(f.name)) {
    const content = await readPreviewText(f, allowOs);
    if (content === null || !isActivePreview(f)) return false;
    const baseUrl = toFileUrl(pathDirname(f.path)) + '/';
    const markdownHtml = `<body class="markdown-body">${marked.parse(content)}</body>`;
    return await loadPreviewHtml(buildSafePreviewDocument(markdownHtml, baseUrl, MD_CSS, { headingIds: true }), null, restoreTo);
  } else {
    // A4: show text/code files as a safe read-only preview.
    const content = await readPreviewText(f, allowOs);
    if (content === null || !isActivePreview(f)) return false;
    const baseUrl = toFileUrl(pathDirname(f.path)) + '/';
    const escaped = content
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
    const codeHtml = `<body class="markdown-body"><pre><code>${escaped}</code></pre></body>`;
    return await loadPreviewHtml(buildSafePreviewDocument(codeHtml, baseUrl, MD_CSS), null, restoreTo);
  }
}

function showPreviewPane() {
  showMainSurface('preview');
}

function hidePreviewPane() {
  // B6: switchEditorTab sets activeFilePath = activeMainFilePath before
  // showMainSurface('file'), so hostSurfaceInPane picks the correct path.
  // Calling showMainSurface('file') directly would use activeFilePath, which
  // may still point at the preview path being hidden.
  if (activeMainFilePath && openFiles.has(activeMainFilePath)) {
    switchEditorTab(activeMainFilePath, { focus: false });
  } else {
    showMainSurface('terminal');
  }
}

async function switchPreviewTab(previewPath, { preserveAttention = false, reveal = null } = {}) {
  const f = previewFiles.get(previewPath);
  if (!isPreviewForProject(f, activeEditorProjectId)) return false;

  const serial = ++previewSwitchSerial;
  const previous = previewFiles.get(activePreviewPath);
  // Visibility of the outgoing preview must be judged BEFORE activation
  // replaces activePreviewPath — afterwards it is invisible by definition.
  const previousVisible = isPreviewVisibleAnywhere(previous);

  // Activate the clicked tab FIRST, synchronously: the tab highlight, the
  // pane and activePreviewPath must respond to the click immediately. The
  // guest round-trips below can take seconds; a superseding switch may abort
  // this one, and activation used to be stuck behind them — leaving the
  // human's file in the background with the already-open preview on screen.
  // The remaining wait is now announced by the loading indicator instead.
  if (activeMainView !== 'preview') {
    previewReturnView = activeMainView;
    previewReturnFilePath = activeMainFilePath;
  }
  activateMainTab(f.tabEl);
  f.tabEl.classList.remove('notified');
  activePreviewPath = previewPath;
  activeMainView = 'preview';
  showPreviewPane();
  if (!preserveAttention) {
    activeSurface = 'preview';
    commitAttention({ isPreview: true, activeFilePath: previewPath, cursorLine: null, selection: null });
  }
  saveCurrentEditorState();
  void saveLayout();
  beginPreviewLoading(previewPath, f.name);
  try {
    // Belt-and-braces: the shared capture promise always settles (guestJs
    // timeout inside capturePreviewScroll), but never let a stuck capture
    // block tab switching — a missed scroll position is cosmetic.
    await guestJs(pendingPreviewScrollCapture, 2500, 'pre-switch capture gate');
    if (serial !== previewSwitchSerial || activeEditorProjectId !== f.projectId || previewFiles.get(previewPath) !== f) return false;
    // Capture the outgoing preview's scroll wherever it is visible (focused
    // surface or a hosted pane), not just the legacy single surface. This
    // must finish before the new content replaces the guest page, but it no
    // longer delays activation — the pane already shows the loading state.
    if (previous && previousVisible) {
      await capturePreviewScroll(previous);
    }
    if (serial !== previewSwitchSerial || activeEditorProjectId !== f.projectId || previewFiles.get(previewPath) !== f) return false;

    // スクロール復元は loadPreviewContent の中（描画前）で行う。
    // ここで当てると先頭で描画されてから動くのが見えてしまう。
    const loaded = await loadPreviewContent(f, reveal);
    if (!loaded || serial !== previewSwitchSerial || !isActivePreview(f)) return false;
    // dom-ready 経由で復元されなかった場合のフォールバック
    if (!reveal) await restorePreviewScroll(f);
    return true;
  } catch (error) {
    // The tab is already active; say WHY the content did not follow instead
    // of silently showing the previous file under the new tab.
    console.error('[preview] Failed to load:', error);
    showToast({ key: `preview-load:${previewPath}`, message: 'Preview failed to load', detail: f.name, type: 'error' });
    return false;
  } finally {
    if (serial === previewSwitchSerial) endPreviewLoading(previewPath);
  }
}

function closePreviewTab(previewPath) {
  const f = previewFiles.get(previewPath);
  if (!f) return;

  // B1: the pane that hosted this preview (if any). Closing must only affect
  // that pane — never reset the focused pane's layout as a side effect.
  const hostPane = panes.find((p) => p.view && p.view.type === 'preview' && p.view.path === previewPath) || null;
  const wasFocusedPreview = activeMainView === 'preview'
    && activePreviewPath === previewPath
    && focusedPane()?.view?.path === previewPath;
  const projectId = f.projectId;
  f.tabEl.remove();
  previewFiles.delete(previewPath);

  if (activePreviewPath === previewPath) {
    previewSwitchSerial++;
    const nextPath = getNextPreviewForProject(previewFiles, projectId, previewPath);
    if (nextPath) {
      if (wasFocusedPreview) {
        void switchPreviewTab(nextPath);
      } else {
        activePreviewPath = nextPath;
        if (hostPane) {
          hostPane.view = { type: 'preview', path: nextPath };
          placeSurfaces();
        }
      }
    } else {
      activePreviewPath = null;
      activeSurface = 'editor';
      if (hostPane) {
        hostPane.view = null;
        if (wasFocusedPreview) {
          if (previewReturnView === 'file' && previewReturnFilePath && openFiles.has(previewReturnFilePath)) {
            switchEditorTab(previewReturnFilePath, { focus: false });
          } else {
            const terminalId = hostPane.activeTabId !== null && tabs.has(hostPane.activeTabId)
              ? hostPane.activeTabId
              : hostPane.tabIds[hostPane.tabIds.length - 1];
            if (terminalId !== undefined && tabs.has(terminalId)) {
              switchTab(terminalId, { focus: false });
            } else {
              activeMainView = 'terminal';
              showMainSurface('terminal');
              const composer = openFiles.get(activeComposerPath) || openFiles.get(SCRATCH_PATH);
              commitAttention({
                activeFilePath: composer?.path || null,
                isPreview: false,
                cursorLine: null,
                selection: null,
                scratchContent: composer?.content || '',
              });
            }
          }
        } else {
          placeSurfaces();
          mainSurface.dataset.surface = focusedPane()?.view?.type || 'terminal';
        }
      } else if (wasFocusedPreview && previewReturnView === 'file' && previewReturnFilePath && openFiles.has(previewReturnFilePath)) {
        switchEditorTab(previewReturnFilePath, { focus: false });
      } else if (wasFocusedPreview && activeTabId !== null && tabs.has(activeTabId)) {
        switchTab(activeTabId, { focus: false });
      } else if (wasFocusedPreview) {
        activeMainView = 'terminal';
        showMainSurface('terminal');
        const composer = openFiles.get(activeComposerPath) || openFiles.get(SCRATCH_PATH);
        commitAttention({
          activeFilePath: composer?.path || null,
          isPreview: false,
          cursorLine: null,
          selection: null,
          scratchContent: composer?.content || '',
        });
      }
      previewReturnView = 'terminal';
      previewReturnFilePath = null;
    }
  }
  saveCurrentEditorState();
  void saveLayout();
}

async function openFileInEditor(filePath, name, { activate = true, paneId = null } = {}) {
  const projectId = activeEditorProjectId;
  const projectSelection = projectSelectionGeneration;
  const requestKey = `${projectId}\u0000${filePath}`;
  const existingRequest = openFileRequests.get(requestKey);
  if (existingRequest) {
    await existingRequest;
    if (activate && openFiles.has(filePath)) switchEditorTab(filePath);
    return;
  }
  const request = (async () => {
    if (shouldOpenInOsByName(name)) {
      await window.api.openInOs(filePath);
      showToast({ key: `open-os:${filePath}`, message: 'Opened with the default app', detail: name });
      return;
    }
    if (openFiles.has(filePath)) {
      if (activate) switchEditorTab(filePath);
      return;
    }

    const result = await window.api.readFile(filePath);
    if (!result.success) return;
    if (activeEditorProjectId !== projectId || projectSelectionGeneration !== projectSelection) return;
    if (result.isBinary) {
      await window.api.openInOs(filePath);
      showToast({ key: `open-os:${filePath}`, message: 'Opened binary with the default app', detail: name });
      return;
    }

    // EditorState.create normalizes CRLF to LF: keep the doc text and the
    // dirty-detection baseline in normalized form, and restore the file's
    // own EOL when saving (applyEol in saveActiveFile).
    const state = editorKit.createState(result.content);
    const fileData = {
      path: filePath,
      name,
      content: state.doc.toString(),
      originalContent: state.doc.toString(),
      eol: detectEol(result.content),
      state,
      scrollTop: 0,
      tabEl: null,
      isScratch: false,
      projectId,
    };

    const tabEl = createMainTab({
      kind: 'file',
      ident: { key: 'path', value: filePath },
      label: name,
      actions: {
        onSwitch: () => dispatch('switch_tab', { filePath }),
        onClose: () => dispatch('close_tab', { filePath }),
        onContext: (_v, x, y) => showTabContextMenu(x, y, { kind: 'editor-file', filePath }),
      },
    });
    // A6: tooltip with full path
    tabEl.title = `Edit — ${filePath}`;

    makeEditorTabDraggable(tabEl, filePath);
    insertTabIntoPane(tabEl, paneId);
    fileData.tabEl = tabEl;
    fileData.paneId = paneId ?? focusedPane()?.id ?? null;
    openFiles.set(filePath, fileData);

    if (activate) switchEditorTab(filePath);
  })();
  openFileRequests.set(requestKey, request);
  try {
    await request;
  } finally {
    if (openFileRequests.get(requestKey) === request) openFileRequests.delete(requestKey);
  }
}

function switchEditorTab(filePath, { focus = true } = {}) {
  // Preview tabs are handled by switchPreviewTab
  if (previewFiles.has(filePath)) {
    return switchPreviewTab(filePath);
  }
  const f = openFiles.get(filePath);
  if (!f) return;

  activeSurface = 'editor';
  commitAttention({ activeFilePath: filePath, isPreview: false });
  if (f.isScratch) {
    selectComposerTab(f, { focus });
    setState({ scratchContent: f.content });
    saveCurrentEditorState();
    void saveLayout();
    return;
  }

  activateMainTab(f.tabEl);
  activeMainFilePath = filePath;
  activeMainView = 'file';
  showMainSurface('file');
  mountFileDoc(f, { focus });
  saveCurrentEditorState();
  void saveLayout();
  return true;
}

function selectComposerTab(file, { focus = true } = {}) {
  if (!file?.isScratch) return;
  openFiles.forEach((candidate) => {
    if (candidate.isScratch) setTabSelected(candidate.tabEl, candidate === file);
  });
  activeComposerPath = file.path;
  activeSurface = 'editor';
  setScratchDoc(file.content);
  updateScratchCounts();
  commitAttention({ activeFilePath: file.path, isPreview: false, scratchContent: file.content });
  if (focus) {
    setScratchCollapsed(false);
    scratchView.focus();
  }
  updateEditorCursorState();
}

function closeEditorTab(filePath) {
  // Preview tabs are handled by closePreviewTab
  if (previewFiles.has(filePath)) {
    closePreviewTab(filePath);
    return;
  }
  const f = openFiles.get(filePath);
  if (!f || f.isScratch) return;
  // B1: the pane hosting this file (if any) — closing affects only it.
  const hostPane = panes.find((p) => p.view && p.view.type === 'file' && p.view.path === filePath) || null;
  const wasMainFile = !f.isScratch && activeMainView === 'file' && activeMainFilePath === filePath;

  f.tabEl.remove();
  openFiles.delete(filePath);

  // Any pane still hosting this file's view must drop it — the document is
  // gone. Mirrors closePreviewTab.
  if (hostPane) {
    hostPane.view = null;
    placeSurfaces();
    mainSurface.dataset.surface = focusedPane()?.view?.type || 'terminal';
  }
  if (f.paneId !== undefined && f.paneId !== null) {
    const pane = getPane(f.paneId);
    if (pane && pane.view?.type === 'file' && pane.view.path === filePath) pane.view = null;
  }

  if (f.isScratch && activeComposerPath === filePath) {
    activeComposerPath = SCRATCH_PATH;
    switchEditorTab(SCRATCH_PATH);
  } else if (wasMainFile) {
    activeMainFilePath = null;
    if (activeTabId !== null && tabs.has(activeTabId)) {
      switchTab(activeTabId, { focus: false });
    } else {
      showMainSurface('terminal');
      switchEditorTab(activeComposerPath, { focus: false });
    }
  } else if (activeFilePath === filePath) {
    switchEditorTab(activeComposerPath, { focus: false });
  }
  if (activeMainFilePath === filePath) activeMainFilePath = null;
  saveCurrentEditorState();
  void saveLayout();
}

function showEditorPane() {
  editorPane.classList.remove('hidden');
  splitter.classList.toggle('hidden', scratchCollapsed);
  if (scratchCollapsed) {
    applyScratchHeight(34);
  } else {
    // Always show at saved height — no focus-based expand/shrink.
    editorPane.classList.add('expanded');
    applyScratchHeight(clampScratchExpandedHeight(savedScratchEditorHeight));
  }
}

function clampScratchExpandedHeight(height) {
  return Math.max(SCRATCH_COMPACT_HEIGHT, Math.min(height, window.innerHeight - 120));
}

function applyScratchHeight(height) {
  editorPane.style.height = `${height}px`;
  editorPane.style.flexBasis = `${height}px`;
  requestAnimationFrame(handleResize);
}

appMenuBtn.addEventListener('click', async (event) => {
  event.stopPropagation();
  const rect = appMenuBtn.getBoundingClientRect();
  appMenuBtn.setAttribute('aria-expanded', 'true');
  try {
    await window.api.menuPopup(rect.left, rect.bottom);
  } finally {
    appMenuBtn.setAttribute('aria-expanded', 'false');
  }
});

function setScratchExpanded(expanded) {
  scratchExpanded = !scratchCollapsed && Boolean(expanded);
  editorPane.classList.toggle('expanded', scratchExpanded);
  applyScratchHeight(scratchExpanded
    ? clampScratchExpandedHeight(savedScratchEditorHeight)
    : SCRATCH_COMPACT_HEIGHT);
}

function setScratchCollapsed(collapsed) {
  scratchCollapsed = Boolean(collapsed);
  editorPane.classList.toggle('collapsed', scratchCollapsed);
  splitter.classList.toggle('hidden', scratchCollapsed);
  scratchCollapseBtn.setAttribute('aria-expanded', scratchCollapsed ? 'false' : 'true');
  scratchCollapseBtn.title = scratchCollapsed ? 'Expand Scratch' : 'Collapse Scratch';
  scratchCollapseBtn.setAttribute('aria-label', scratchCollapseBtn.title);
  try {
    localStorage.setItem('pm-scratch-collapsed', scratchCollapsed ? 'true' : 'false');
  } catch {}
  if (scratchCollapsed) {
    scratchExpanded = false;
    editorPane.classList.remove('expanded');
    applyScratchHeight(34);
  } else {
    // Always show at saved height — no focus-based expand/shrink.
    scratchExpanded = true;
    editorPane.classList.add('expanded');
    applyScratchHeight(clampScratchExpandedHeight(savedScratchEditorHeight));
  }
}

scratchCollapseBtn.addEventListener('click', () => {
  setScratchCollapsed(!scratchCollapsed);
  if (!scratchCollapsed) scratchView.focus();
});

// No focusin/focusout handlers — scratch size is stable regardless of focus.
// Size changes only via collapse button and splitter drag.

function hideEditorPane() {
  editorPane.classList.add('hidden');
  splitter.classList.add('hidden');
  requestAnimationFrame(handleResize);
}

function updateEditorDirty(filePath) {
  const f = openFiles.get(filePath);
  if (!f || f.isScratch) return;
  const dirty = isDocDirty(f.state, f.originalContent);
  const dirtyEl = f.tabEl.querySelector('.editor-tab-dirty');
  if (dirtyEl) {
    if (dirty) dirtyEl.classList.remove('hidden');
    else dirtyEl.classList.add('hidden');
  }
}

function appendToScratch(text) {
  const targetPath = openFiles.has(activeComposerPath) ? activeComposerPath : SCRATCH_PATH;
  const target = openFiles.get(targetPath);
  if (!target) return;
  const sep = target.content && !target.content.endsWith('\n') ? '\n' : '';
  target.content += sep + text + '\n';
  if (target.isScratch) {
    setState({ scratchContent: target.content });
  }
  if (targetPath === activeComposerPath) {
    // Append in place and scroll to the end so the inserted text is visible.
    const end = scratchView.state.doc.length;
    scratchView.dispatch({
      changes: { from: end, insert: sep + text + '\n' },
      selection: { anchor: end + sep.length + text.length + 1 },
      effects: scrollToEndEffect(scratchView),
    });
  }
  switchEditorTab(targetPath);
}

function updateEditorContent(filePath, content) {
  if (!filePath) return;
  const f = openFiles.get(filePath);
  if (f) {
    f.content = content;
    if (f.isScratch) {
      setState({ scratchContent: f.content });
    } else if (!f.isScratch) {
      updateEditorDirty(filePath);
    }
    updateEditorCursorState();
  }
}

// Update cursor/selection state for get_focus
function updateEditorCursorState() {
  const f = activeFilePath ? openFiles.get(activeFilePath) : null;
  if (!f || f.isPreview) {
    setState({ cursorLine: null, selection: null });
    return;
  }
  if (f.isScratch) {
    const line = getCursorLine(scratchView.state);
    const selection = getSelectionLines(scratchView.state);
    setState({ cursorLine: line, selection });
    return;
  }
  const state = f.state || fileEditorView.state;
  setState({ cursorLine: getCursorLine(state), selection: getSelectionLines(state) });
}

async function saveActiveFile() {
  if (!activeFilePath) return;
  const filePath = activeFilePath;
  const f = openFiles.get(filePath);
  if (!f || f.isScratch) return;

  const baseline = f.content;
  const text = applyEol(f.content, f.eol || '\n');
  const result = await window.api.writeFile(filePath, text);
  if (result.success && openFiles.get(filePath) === f) {
    f.originalContent = baseline;
    updateEditorDirty(filePath);
  }
}

// ============================================================
// Send to terminal (D8: bracketed paste)
// ============================================================

function buildPushFocusContext({ project, activeFilePath, isPreview, selectedText, selectionRange }) {
  const parts = [];
  parts.push('--- context ---');
  if (project) {
    parts.push(`project: ${project.name}`);
  }
  if (activeFilePath) {
    const label = isPreview ? 'preview' : 'file';
    parts.push(`${label}: ${activeFilePath}`);
  }
  if (selectionRange) {
    if (selectionRange.startLine === selectionRange.endLine) {
      parts.push(`selection: line ${selectionRange.startLine}`);
    } else {
      parts.push(`selection: lines ${selectionRange.startLine}-${selectionRange.endLine}`);
    }
  }
  parts.push('--- end context ---');
  return parts.join('\n');
}

// Phase 8 / D24 minimal verification: append the visible pane composition
// so the agent receives the attention distribution at send time. Describes
// what is ACTUALLY on screen per pane (terminal or hosted surface); returns
// '' when the main area is not split (single pane = no distribution).
function buildPaneContextSummary() {
  if (panes.length <= 1) return '';
  const dir = paneLayoutMode === 'grid'
    ? '2 x 2 grid'
    : paneDirection === 'column' ? 'vertically stacked' : 'side-by-side';
  const lines = panes.map((p, i) => {
    let label;
    if (p.view && p.view.type !== 'terminal') {
      label = p.view.type === 'preview' ? `preview: ${p.view.path || '?'}` : `${p.view.type}: ${p.view.path || '?'}`;
    } else {
      const tid = p.activeTabId !== null && tabs.has(p.activeTabId)
        ? p.activeTabId
        : p.tabIds[p.tabIds.length - 1];
      const t = tabs.get(tid);
      label = t ? `terminal: ${t.label}` : 'empty';
    }
    return `- pane ${i + 1}${p.id === activePaneId ? ' [keyboard focus]' : ''}: ${label}`;
  });
  return ['--- panes ---', `${panes.length} panes ${dir}:`, ...lines, '--- end panes ---'].join('\n');
}

// B1: the send destination follows the focused pane. When the focused pane
// hosts a surface or is empty, fall back to the global activeTabId.
function sendTargetTabId() {
  const focused = focusedPane();
  if (focused && !focused.view && focused.activeTabId !== null && tabs.has(focused.activeTabId)) {
    return focused.activeTabId;
  }
  return activeTabId;
}

function sendToTerminal(text, tabId, raw = false) {
  if (tabId !== undefined) {
    switchTab(tabId);
  }
  const targetId = sendTargetTabId();
  if (targetId === null) return;
  const t = tabs.get(targetId);
  if (!t) return;
  if (t.launchState !== 'running') {
    showToast({ key: 'terminal-not-running', message: 'This terminal is not ready. Open it and wait for startup before sending.' });
    return;
  }

  const hasExplicitText = typeof text === 'string';
  const focusState = getState();
  const f = openFiles.get(activeComposerPath) || openFiles.get(SCRATCH_PATH);
  if (!f && !hasExplicitText) return;

  const selectedText = f
    ? scratchView.state.selection.ranges.map((r) => scratchView.state.sliceDoc(r.from, r.to)).join('\n')
    : '';
  let contentToSend = hasExplicitText ? text : (selectedText || f.content);
  if (!contentToSend) return;

  // 3.1 push: append focus context to the message
  // raw=true (quick-send footer) sends EXACTLY what the user typed — the
  // footer is a typing surface (shell `npm test` must not gain metadata).
  if (!raw && pushFocusCheckbox.checked) {
    const attention = resolveAttentionFile(focusState, previewFiles);
    const ctx = buildPushFocusContext({
      project: projects.get(focusState.activeProjectId),
      activeFilePath: attention.filePath,
      isPreview: attention.isPreview,
      selectedText,
      selectionRange: focusState.selection,
    });
    if (ctx) {
      contentToSend = contentToSend + '\n' + ctx;
    }
  }
  // B1 / D24: visible pane composition rides along on every scratch send
  // when the main area is split (independent of the context checkbox — it
  // describes the layout, not the file focus).
  if (!raw) {
    const paneCtx = buildPaneContextSummary();
    if (paneCtx) {
      contentToSend = contentToSend + '\n' + paneCtx;
    }
  }

  const lineCount = contentToSend.split('\n').length;
  if (lineCount > 50) {
    if (!confirm(`Send ${lineCount} lines to terminal?`)) return;
  }

  // D8: 複数行の指示を1回で送る（ツール別の bracketed paste 挙動差を吸収）
  // 送信方式は terminalSendModes で管理。新ツールは DEFAULT_TERMINAL_SEND_MODES に1行足すか、
  // layout.json の terminalSendModes でユーザー上書き。
  // 'paste'（デフォルト）は TUI の bracketed paste mode 状態を xterm.js の公開API
  // (terminal.modes.bracketedPasteMode) で実行時に判定し、有効なら \n を変換せず
  // bracket で囲み、無効なら \n→\r 変換して送る。xterm.js の paste() が \n を \r に
  // 変換してから bracket で囲むため bracket 内に \r が混入し TUI の実装差で挙動が
  // 変わる問題を回避する（本来の bracketed paste は \n をそのまま送るのが仕様）。
  const cmd = (t.command || '').toLowerCase();
  const mode = terminalSendModes[cmd] || 'paste';
  if (mode === 'bracketed') {
    window.api.ptyWrite(t.ptyId, '\x1b[200~' + contentToSend + '\x1b[201~');
    window.api.ptyWrite(t.ptyId, '\r');
  } else if (mode === 'raw') {
    window.api.ptyWrite(t.ptyId, contentToSend);
    window.api.ptyWrite(t.ptyId, '\r');
  } else {
    // 'paste'（デフォルト）: TUI の bracketed paste mode 状態に応じて動的切り替え
    if (t.terminal.modes && t.terminal.modes.bracketedPasteMode) {
      // TUI が bracketed paste を有効 → \n を \r に変換せずそのまま bracket で囲む
      window.api.ptyWrite(t.ptyId, '\x1b[200~' + contentToSend + '\x1b[201~');
    } else {
      // TUI が bracketed paste を無効 → \n を \r に変換して送る（shell が期待する形式）
      window.api.ptyWrite(t.ptyId, contentToSend.replace(/\r?\n/g, '\r'));
    }
    window.api.ptyWrite(t.ptyId, '\r');
  }
  clearTerminalWaitingForUserInput(targetId);
  flashScratchTargetPane(targetId);

  if (f?.isScratch && !hasExplicitText) {
    lastSentContent = f.content;
    lastSentTabPath = activeComposerPath;
    f.content = '';
    setScratchDoc('');
    setState({ scratchContent: '', cursorLine: null, selection: null });
    const sentPaneNo = paneNumberOf(targetId);
    showToast({
      key: 'send-to-terminal',
      message: sentPaneNo ? `Sent to ${t.label} (pane ${sentPaneNo})` : `Sent to ${t.label}`,
      detail: pushFocusCheckbox.checked ? 'context attached' : '',
      duration: 4000,
      actionLabel: 'Undo',
      onAction: () => dispatch('undo_last_send'),
    });
    // Move focus to the receiving terminal so the user can immediately interact.
    switchTab(targetId);
  }
}

function undoLastSend() {
  if (!lastSentContent) return;
  const target = openFiles.get(lastSentTabPath || SCRATCH_PATH);
  if (!target) return;
  target.content = lastSentContent;
  if (target.isScratch) {
    setState({ scratchContent: target.content });
  }
  if (activeComposerPath === (lastSentTabPath || SCRATCH_PATH)) {
    setScratchDoc(target.content);
  }
  lastSentContent = '';
  switchEditorTab(lastSentTabPath || SCRATCH_PATH);
  scratchView.focus();
}

sendBtn.addEventListener('click', () => dispatch('send_to_terminal', {}));
pushFocusCheckbox.addEventListener('change', () => saveLayout());

function paneNumberOf(tabId) {
  if (panes.length <= 1) return null;
  const pane = paneOfTab(tabId);
  if (!pane) return null;
  const index = panes.findIndex((p) => p.id === pane.id);
  return index === -1 ? null : index + 1;
}

function updateSendTarget() {
  const targetId = sendTargetTabId();
  const t = targetId !== null ? tabs.get(targetId) : null;
  if (!t) {
    sendTarget.textContent = 'no terminal';
    sendTarget.title = 'Open a terminal to enable send';
    sendBtn.disabled = true;
  } else {
    const paneNo = paneNumberOf(t.id);
    sendTarget.textContent = paneNo ? `${t.label} · pane ${paneNo}` : t.label;
    sendTarget.title = 'Send destination (follows pane focus)';
    sendBtn.disabled = t.launchState !== 'running';
  }
}

// ---- Quick send (per-tab composer in each pane footer) --------------------
// Each pane footer hosts the composer of its ACTIVE terminal tab. Drafts and
// send history live per tab, so switching tabs swaps the input content and
// the destination is spatially obvious: you type where you want to send.
const quickSendStates = new Map(); // tabId -> { draft, history: string[], histIndex }
function quickSendState(tabId) {
  let s = quickSendStates.get(tabId);
  if (!s) {
    s = { draft: '', history: [], histIndex: -1 };
    quickSendStates.set(tabId, s);
  }
  return s;
}

function autosizeQuickSend(textarea) {
  const lineHeight = 18;
  const maxHeight = lineHeight * 5 + 8;
  textarea.style.height = 'auto';
  textarea.style.height = `${Math.min(textarea.scrollHeight, maxHeight)}px`;
  textarea.style.overflowY = textarea.scrollHeight > maxHeight ? 'auto' : 'hidden';
}

function syncQuickSendBars() {
  paneEls.forEach((els, paneId) => {
    const pane = getPane(paneId);
    const textarea = els.quickSend?.querySelector('textarea');
    if (!pane || !textarea) return;
    const tabId = pane.activeTabId;
    const t = tabId !== null ? tabs.get(tabId) : null;
    if (!t) {
      textarea.value = '';
      textarea.disabled = true;
      textarea.placeholder = '';
      return;
    }
    textarea.disabled = false;
    textarea.dataset.tabId = tabId;
    textarea.placeholder = `send to ${t.label}`;
    const s = quickSendState(tabId);
    if (textarea.value !== s.draft) {
      textarea.value = s.draft;
      autosizeQuickSend(textarea);
    }
  });
}

function sendQuickSend(textarea) {
  const paneId = Number(textarea.closest('.terminal-pane-item')?.dataset.paneId);
  const pane = getPane(paneId);
  const tabId = pane ? pane.activeTabId : null;
  const text = textarea.value.replace(/\s+$/, '');
  if (!pane || tabId === null || !tabs.has(tabId) || !text) return;
  // Unstarted terminal: let send_to_terminal surface its toast, but keep the
  // draft — the user's text must not vanish into a dead session.
  if (tabs.get(tabId).launchState !== 'running') {
    void dispatch('send_to_terminal', { text, tabId, raw: true }).catch(() => {});
    return;
  }
  const s = quickSendState(tabId);
  if (s.history[s.history.length - 1] !== text) s.history.push(text);
  if (s.history.length > 100) s.history.shift();
  s.histIndex = -1;
  s.draft = '';
  textarea.value = '';
  autosizeQuickSend(textarea);
  void dispatch('send_to_terminal', { text, tabId, raw: true })
    .then(() => textarea.focus())
    .catch(() => textarea.focus());
}

// Send feedback: brief bottom-edge pulse on the receiving pane (the flash
// replaces the old full-box outline work — footer composer made the
// destination spatially obvious, so only momentary feedback remains).
function flashScratchTargetPane(targetId) {
  const pane = paneOfTab(targetId);
  const root = pane ? paneEls.get(pane.id)?.root : null;
  if (!root) return;
  root.classList.remove('pane-sent-flash');
  void root.offsetWidth;
  root.classList.add('pane-sent-flash');
  setTimeout(() => root.classList.remove('pane-sent-flash'), 900);
}

// ============================================================
// Splitter drag
// ============================================================

let splitterDragging = false;
let splitterStartY = 0;
let splitterStartHeight = 0;

splitter.addEventListener('mousedown', (e) => {
  if (scratchCollapsed) return;
  splitterDragging = true;
  scratchExpanded = true;
  editorPane.classList.add('expanded');
  // サイズ変更開始時にフォーカスをscratchエリアに移動する。
  // これにより、ドラッグ中に focusout で expanded が解除されるのを防ぐ。
  scratchView.focus();
  splitterStartY = e.clientY;
  splitterStartHeight = editorPane.offsetHeight;
  document.body.style.cursor = 'ns-resize';
  e.preventDefault();
});

document.addEventListener('mousemove', (e) => {
  if (!splitterDragging) return;
  const delta = splitterStartY - e.clientY;
  const newHeight = clampScratchExpandedHeight(splitterStartHeight + delta);
  applyScratchHeight(newHeight);
});

document.addEventListener('mouseup', () => {
  if (splitterDragging) {
    splitterDragging = false;
    savedScratchEditorHeight = clampScratchExpandedHeight(editorPane.offsetHeight);
    try {
      localStorage.setItem('pm-scratch-expanded-height', String(savedScratchEditorHeight));
    } catch {}
    document.body.style.cursor = '';
    // No focus-based shrink — keep the height the user dragged to.
  }
});

// ============================================================
// Terminal management
// ============================================================

// File path patterns for link detection in terminal output.
// Matches absolute paths (Windows drive letter or POSIX /) and relative
// paths that contain a dot in the filename (to reduce false positives).
// The path portion excludes ':' so that :line:col suffix is captured
// separately and not included in the file path.
const FILE_PATH_RE = /(?:[A-Za-z]:[\\/](?:[^\s'"<>|*?:]+[\\/])*[^\s'"<>|*?:]+|\/(?:[^\s'"<>|*?:]+[\\/])*[^\s'"<>|*?:]+|[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-][^\s'"<>|*?:]*)(?::(\d+))?(?::(\d+))?/g;

// Extensions that are better opened in preview rather than the text editor.
const PREVIEW_EXTENSIONS = new Set([
  '.md', '.markdown', '.html', '.htm', '.png', '.jpg', '.jpeg', '.gif',
  '.webp', '.svg', '.bmp', '.ico',
]);

function resolveFilePath(candidate, cwd) {
  // Normalize backslashes to forward slashes for consistent handling.
  let p = candidate.replace(/\\/g, '/');
  // Absolute Windows path (D:/...) or POSIX absolute path (/...)
  if (/^[A-Za-z]:\//.test(p) || p.startsWith('/')) {
    return candidate;
  }
  // Relative path — resolve against the terminal's cwd.
  if (!cwd) return null;
  const base = cwd.replace(/\\/g, '/').replace(/\/$/, '');
  return `${base}/${candidate}`;
}

function registerFilePathLinkProvider(terminal, { cwd, projectId }) {
  terminal.registerLinkProvider({
    provideLinks: (bufferLineNumber, callback) => {
      const line = terminal.buffer.active.getLine(bufferLineNumber - 1);
      if (!line) {
        callback([]);
        return;
      }
      const text = line.translateToString(true);
      const links = [];
      FILE_PATH_RE.lastIndex = 0;
      let match;
      while ((match = FILE_PATH_RE.exec(text)) !== null) {
        const [fullMatch, lineNum, colNum] = match;
        // Strip optional :line:col suffix to get the pure file path.
        const pathOnly = fullMatch.replace(/:\d+$/, '').replace(/:\d+$/, '');
        // Filter: require at least one path separator or drive prefix,
        // and a dot in the last segment (reduces false positives on
        // plain words like "foo" or "test").
        const lastSlash = Math.max(pathOnly.lastIndexOf('/'), pathOnly.lastIndexOf('\\'));
        const lastSegment = pathOnly.slice(lastSlash + 1);
        if (!lastSegment.includes('.')) continue;
        if (!pathOnly.includes('/') && !pathOnly.includes('\\')) continue;

        const startCol = match.index + 1; // xterm uses 1-based columns
        const endCol = startCol + fullMatch.length;
        const resolved = resolveFilePath(pathOnly, cwd);
        if (!resolved) continue;

        links.push({
          range: { start: { x: startCol, y: bufferLineNumber }, end: { x: endCol, y: bufferLineNumber } },
          text: fullMatch,
          activate: (_event, _text) => {
            // xterm's activate callback does not await or catch, so wrap
            // the async call to prevent unhandled rejections.
            openTerminalLinkFile(resolved, lineNum, colNum, projectId).catch((e) => {
              console.error('[terminal-link] failed to open:', e);
            });
          },
          hover: () => {},
          leave: () => {},
        });
      }
      callback(links);
    },
  });
}

async function openTerminalLinkFile(filePath, lineNum, colNum, projectId) {
  const name = filePath.split(/[/\\]/).pop();
  const ext = name.lastIndexOf('.') >= 0 ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
  // Switch to the owning project if different from active.
  if (projectId && projectId !== activeProjectId) {
    await dispatch('select_project', { projectId });
    if (activeProjectId !== projectId) return;
  }
  const line = lineNum ? parseInt(lineNum, 10) : 0;
  if (PREVIEW_EXTENSIONS.has(ext)) {
    const shown = await dispatch('open_preview', { path: filePath, name });
    if (line > 0 && shown?.shown && shown.previewPath) {
      await dispatch('preview_reveal', { previewPath: shown.previewPath, line });
    }
  } else {
    await dispatch('open_file', { path: filePath, name });
    // Jump to the line in the textarea editor.
    if (line > 0 && activeMainFilePath === filePath) {
      jumpEditorToLine(line);
    }
  }
}

// Scroll the editor to a specific 1-based line number and highlight it.
function jumpEditorToLine(line, endLine) {
  revealLine(fileEditorView, line, endLine);
  updateEditorCursorState();
}

// A3: reveal a line in the editor surface (show_file pointing for
// text/code files). Opens the file if needed, then highlights the range.
async function revealInEditor(filePath, line, endLine) {
  if (!openFiles.has(filePath)) {
    const name = filePath.split(/[/\\]/).pop();
    await openFileInEditor(filePath, name);
  }
  if (openFiles.has(filePath) && activeMainFilePath !== filePath) {
    switchEditorTab(filePath);
  }
  if (activeMainFilePath !== filePath) {
    return { revealed: false, reason: 'file could not be opened in the editor' };
  }
  jumpEditorToLine(line, endLine);
  return { revealed: true, inEditor: true, filePath };
}

let suppressLayoutSave = false;
let restoringTerminals = false;

async function createTerminal(command, cwd, projectId, savedLabel, resumeSessionId, options = {}) {
  const termEl = document.createElement('div');
  termEl.className = 'terminal-instance';
  termEl.style.display = 'block';
  // B1: only the terminal's own project may host it in a visible pane.
  // Background-project terminals (loadLayout restores every project) park in
  // #terminal-parking — OUTSIDE #terminal-container so renderPanes' rebuild
  // can never destroy them — hidden until their project is selected.
  const targetIsActive = projectId === activeProjectId;
  let ownerPane = null;
  if (targetIsActive) {
    ensureDefaultPane();
    ownerPane = focusedPane() || panes[0];
    (paneEls.get(ownerPane.id)?.body || terminalContainer).appendChild(termEl);
  } else {
    termEl.style.display = 'none';
    terminalParking.appendChild(termEl);
  }

  const tabId = ++tabCounter;
  const label = savedLabel || command.replace('.exe', '');
  const tabEl = createMainTab({
    kind: 'terminal',
    ident: { key: 'id', value: tabId },
    label,
    actions: {
      onSwitch: () => dispatch('focus_terminal', { tabId }),
      onClose: () => dispatch('close_terminal', { tabId }),
      onContext: (_v, x, y) => showTabContextMenu(x, y, { kind: 'terminal', tabId }),
    },
  });

  tabEl.draggable = true;
  tabEl.addEventListener('dragstart', (e) => {
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', String(tabId));
    draggedTerminalTab = tabEl;
    tabEl.classList.add('dragging');
  });
  tabEl.addEventListener('dragend', () => {
    tabEl.classList.remove('dragging');
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('drag-over'));
    document.querySelectorAll('.pane-tab-bar-drag-over').forEach((el) => el.classList.remove('pane-tab-bar-drag-over'));
    document.querySelectorAll('.terminal-pane-item.drop-target').forEach((el) => el.classList.remove('drop-target'));
    draggedTerminalTab = null;
  });
  tabEl.addEventListener('dragover', (e) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  });
  tabEl.addEventListener('dragenter', (e) => {
    e.preventDefault();
    if (draggedTerminalTab && tabEl !== draggedTerminalTab) {
      tabEl.classList.add('drag-over');
    }
  });
  tabEl.addEventListener('dragleave', () => {
    tabEl.classList.remove('drag-over');
  });
  tabEl.addEventListener('drop', (e) => {
    e.preventDefault();
    tabEl.classList.remove('drag-over');
    if (!draggedTerminalTab || draggedTerminalTab === tabEl) return;
    // B6: reorder within whatever tab bar the dragged tab currently lives in.
    // Consume same-bar drops so the pane bar's cross-pane handler doesn't
    // also fire; foreign drops bubble up for cross-pane move.
    const parent = draggedTerminalTab.parentElement;
    if (parent && parent.contains(tabEl)) {
      e.stopPropagation();
      parent.insertBefore(draggedTerminalTab, tabEl);
    }
  });

  // B6: place the tab in the focused pane's tab bar (or shared bar as fallback).
  // Background-project terminals (ownerPane === null) stay in the shared bar
  // — they are hidden until their project is selected, at which point
  // showProjectTabs / renderPanes moves them into the correct pane tab bar.
  const ownerPaneEl = ownerPane ? paneEls.get(ownerPane.id) : null;
  if (ownerPaneEl?.tabBar) ownerPaneEl.tabBar.appendChild(tabEl);
  else tabBar.insertBefore(tabEl, newTabBtn);

  const t = {
    id: tabId, projectId, command, cwd, label, termEl, tabElement: tabEl,
    resumeSessionId: resumeSessionId || null,
    devinSessionId: options.devinSessionId || null,
    restored: Boolean(options.restored),
    launchState: 'dormant', terminal: null, fitAddon: null, ptyId: null,
    pinnedToBottom: true, outputFollowRevision: 0, userScrollActive: false,
  };
  t.launch = createTerminalLauncher({
    start: (isCurrent) => startTerminalRuntime(t, isCurrent),
    dispose: disposeTerminalRuntime,
    onChange: (state, error) => {
      t.launchState = state;
      renderTerminalLaunchState(t, error);
      updateSendTarget();
    },
  });
  tabs.set(tabId, t);
  renderTerminalLaunchState(t);
  // B1: register the tab in a pane of its OWN project. For the active
  // project that is the currently focused pane; for background projects it
  // is the persisted pane state (so loadLayout restores stay per-project).
  // Re-check AFTER the ptyCreate await: the user may have switched projects
  // while the PTY was spawning, and the pre-await flag is then stale.
  if (projectId === activeProjectId) {
    ensureDefaultPane();
    const createdPane = focusedPane() || panes[0];
    if (!createdPane.tabIds.includes(tabId)) createdPane.tabIds.push(tabId);
    createdPane.activeTabId = tabId;
    const createdBody = paneEls.get(createdPane.id)?.body;
    if (createdBody && termEl.parentElement !== createdBody) createdBody.appendChild(termEl);
    // The tab element may have been placed in another pane's bar while the
    // PTY was spawning (ownerPane was captured pre-await). Re-home it so
    // element and membership never disagree.
    const createdBar = paneEls.get(createdPane.id)?.tabBar;
    if (createdBar && tabEl.parentElement !== createdBar) createdBar.appendChild(tabEl);
  } else {
    // The project went to background mid-spawn: park the terminal outside
    // the pane container so re-renders can never destroy it.
    if (termEl.parentElement !== terminalParking) terminalParking.appendChild(termEl);
    termEl.style.display = 'none';
    registerBackgroundTabPane(projectId, tabId);
  }

  if (options.deferStart) {
    termEl.style.display = 'none';
    tabEl.style.display = projectId === activeProjectId ? '' : 'none';
  } else {
    if (projectId === activeProjectId) switchTab(tabId);
    else tabEl.style.display = 'none';
    await ensureTerminalStarted(tabId);
  }
  if (!suppressLayoutSave) void saveLayout();
  return tabId;
}

function renderTerminalLaunchState(t, error = null) {
  t.tabElement.dataset.launchState = t.launchState;
  if (!['dormant', 'starting', 'failed'].includes(t.launchState) || t.terminal) return;
  const panel = document.createElement('div');
  panel.className = 'terminal-launch-state';
  panel.setAttribute('role', 'status');
  const message = document.createElement('p');
  message.textContent = t.launchState === 'failed'
    ? `Could not start ${t.label}: ${error?.message || 'Unknown error'}`
    : t.launchState === 'starting' ? `Starting ${t.label}…` : 'Open this tab to start its terminal.';
  panel.appendChild(message);
  if (t.launchState === 'failed') {
    const retry = document.createElement('button');
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => { void ensureTerminalStarted(t.id, { retry: true }).catch(() => {}); });
    panel.appendChild(retry);
  }
  t.termEl.replaceChildren(panel);
}

function disposeTerminalRuntime(resource) {
  if (!resource) return;
  resource.abort?.abort();
  if (Number.isInteger(resource.ptyId)) {
    const buffer = ptyOutputBuffers.get(resource.ptyId);
    if (buffer?.timer) clearTimeout(buffer.timer);
    ptyOutputBuffers.delete(resource.ptyId);
    void window.api.devinUnbind(resource.ptyId).catch(() => {});
    void window.api.ptyKill(resource.ptyId).catch(() => {});
  }
  if (resource.terminal) {
    dropWebglRenderer(resource.terminal);
    resource.terminal.dispose();
  }
}

function ensureTerminalStarted(tabId, options) {
  const t = tabs.get(tabId);
  if (!t) return Promise.resolve(null);
  return t.launch.ensure(options).then((resource) => {
    if (resource && tabs.get(tabId) === t && isTerminalVisible(t)) {
      resizeTerminalToContainer(t);
      if (activeTabId === tabId) t.terminal?.focus();
    }
    return resource;
  });
}

let visibleTerminalStartFrame = null;
function requestVisibleTerminalStarts() {
  if (restoringTerminals || visibleTerminalStartFrame !== null) return;
  visibleTerminalStartFrame = requestAnimationFrame(() => {
    visibleTerminalStartFrame = null;
    if (restoringTerminals) return;
    for (const t of tabs.values()) {
      if (t.launchState === 'dormant' && isTerminalVisible(t)) {
        void ensureTerminalStarted(t.id).catch(() => {});
      }
    }
  });
}

// A missing per-tab ID is never silently replaced with another tab's latest
// conversation. Legacy tabs resolve their identity only when first opened.
async function resolveDeferredSession(t, isCurrent) {
  if (!t.restored || t.resumeSessionId || t.devinSessionId) return;
  const result = deferredSessionQueue.then(() => resolveDeferredSessionNow(t, isCurrent));
  deferredSessionQueue = result.catch(() => {});
  return result;
}

let deferredSessionQueue = Promise.resolve();
async function resolveDeferredSessionNow(t, isCurrent) {
  if (!isCurrent()) return;
  const name = normalizeRendererCommand(t.command);
  if (!RESUME_SUPPORTED.has(name)) return;
  let candidates = [];
  if (name === 'devin') {
    const found = await window.api.devinLatestSession(t.cwd || projects.get(t.projectId)?.path);
    candidates = found?.ok ? found.all || [] : [];
  } else {
    const found = await window.api.sessionsList(t.cwd || projects.get(t.projectId)?.path, [name]);
    candidates = found?.ok ? found.sessions.map((s) => ({ id: s.sessionId, title: s.title })) : [];
  }
  if (!isCurrent()) return;
  if (candidates.length) {
    const chosen = await promptDevinSessionChoice(candidates, t.label);
    if (!isCurrent()) return;
    if (!chosen) throw new Error('Session selection cancelled. Retry to select a session.');
    t.resumeSessionId = chosen.id;
    t.restored = false;
    void saveLayout();
    return;
  }
  const fresh = await showConfirm('Session identity unavailable',
    `No saved session ID is available for ${t.label}. Start a new session?`);
  if (!isCurrent()) return;
  if (!fresh) throw new Error('No session was started. Retry to select or start a session.');
  t.restored = false;
  void saveLayout();
}

async function startTerminalRuntime(t, isCurrent) {
  await resolveDeferredSession(t, isCurrent);
  if (!isCurrent()) return null;
  const { id: tabId, command, cwd, projectId, termEl } = t;
  const resource = { terminal: null, fitAddon: null, ptyId: null, abort: new AbortController() };
  const { abort } = resource;
  try {
    const terminal = new Terminal({
      fontSize: 13,
      fontFamily: PREVIEW_FONT,
      theme: { background: '#1c1f24', foreground: '#c8ccd4', cursor: '#f0f2f5', selectionBackground: '#2e333b' },
      cursorBlink: true,
      disableStdin: true,
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    // Web links addon: makes URLs in terminal output clickable.
    // Custom handler routes localhost URLs to PM's browser tab and
    // external URLs to the OS default browser.
    terminal.loadAddon(new WebLinksAddon((event, uri) => {
      const isLocal = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(uri);
      if (isLocal) {
        dispatch('open_browser', { url: uri });
      } else {
        window.api.openInOs(uri);
      }
    }));

    resource.terminal = terminal;
    resource.fitAddon = fitAddon;
    termEl.replaceChildren();
    await new Promise((resolve) => requestAnimationFrame(resolve));
    if (!isCurrent()) return resource;
    terminal.open(termEl);
    // Skip GPU acquisition for terminals parked hidden for background
    // projects — they get it from ensureWebglRenderer when first shown.
    if (isTerminalVisible(t)) ensureWebglRenderer(terminal);
    fitAddon.fit();

    // ターミナルのコピー機能（Electron は標準コンテキストメニューが出ないため自前で実装）
    // - 右クリック: 選択範囲をコピー → 選択解除（Windows Terminal / PuTTY と同じ挙動）
    // - Ctrl+Shift+C: 同上（VSCode / GNOME Terminal と同じ挙動）
    function copyTerminalSelection() {
      const selection = terminal.getSelection();
      if (selection) {
        window.api.clipboardWriteText(selection);
        terminal.clearSelection();
      }
    }
    termEl.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      copyTerminalSelection();
    }, { signal: abort.signal });

    // Phase 5 S0: xterm key handling. PM intercepts only application-owned
    // shortcuts in the terminal: Ctrl+Shift+* on Windows/Linux and Cmd+* on
    // macOS. Plain Ctrl keys must still reach the shell as control characters.
    // The global document keydown handler dispatches the command; this handler
    // just prevents xterm from consuming the key.
    terminal.attachCustomKeyEventHandler((e) => {
      const applicationShortcut = (e.ctrlKey && e.shiftKey) || (IS_MAC && e.metaKey);
      if (applicationShortcut) {
        const ctx = new Set(['terminalFocus']);
        const binding = matchBinding(e, ctx, ACTIVE_BINDINGS);
        if (binding) return false; // don't pass to xterm/shell
      }
      return true; // pass to shell
    });

    const ptyId = await window.api.ptyCreate({
      command, args: [], cwd: cwd || undefined, projectId: projectId || null,
      cols: terminal.cols, rows: terminal.rows,
      resumeSessionId: t.resumeSessionId || t.devinSessionId || undefined,
    });
    resource.ptyId = ptyId;
    if (!isCurrent()) return resource;
    Object.assign(t, { terminal, fitAddon, ptyId });
    t.tabElement.dataset.ptyId = String(ptyId);
    terminal.onData((data) => {
      if (tabs.get(tabId) === t && t.ptyId === ptyId) window.api.ptyWrite(ptyId, data);
    });
    // xterm onData also carries terminal-generated protocol replies such as
    // focus-in (ESC [ I). Treat only actual keyboard, paste, and composition
    // events as user input so opening a focused TUI tab cannot clear waiting.
    terminal.onKey(({ key, domEvent }) => {
      const isCopyShortcut = IS_MAC
        ? domEvent.metaKey && !domEvent.ctrlKey && (domEvent.key === 'C' || domEvent.key === 'c')
        : domEvent.ctrlKey && domEvent.shiftKey && (domEvent.key === 'C' || domEvent.key === 'c');
      if (key && !isCopyShortcut) clearTerminalWaitingForUserInput(tabId);
    });
    termEl.addEventListener('paste', () => clearTerminalWaitingForUserInput(tabId), { capture: true, signal: abort.signal });
    termEl.addEventListener('compositionend', (event) => {
      if (event.data) clearTerminalWaitingForUserInput(tabId);
    }, { capture: true, signal: abort.signal });

    // Devin 3000.4.16 emits the same semantic terminal notification as OSC 9
    // and OSC 777. Register both and deduplicate them in the adapter.
    registerDevinTerminalNotifications(terminal, command, (notification) => {
      dispatch('agent_notification_received', {
        tabId,
        projectId,
        ...notification,
      });
    });

    // File path link provider: detect file paths (absolute or relative) with
    // optional line/column numbers in terminal output and make them clickable.
    // Clicking opens the file in PM's editor or preview.
    registerFilePathLinkProvider(terminal, { cwd, projectId });

    function finishUserScroll() {
      requestAnimationFrame(() => {
        const current = tabs.get(tabId);
        if (!current) return;
        updateTerminalScrollPosition(current, terminal.buffer.active);
        current.userScrollActive = false;
      });
    }

    // xterm's scroll event also fires for content-driven movement. Only use it
    // while a wheel or scrollbar interaction proves that the user is scrolling.
    terminal.onScroll(() => {
      const current = tabs.get(tabId);
      if (current) updateTerminalScrollPosition(current, terminal.buffer.active);
    });

    // Invalidate already queued write callbacks before xterm processes a user
    // scroll. Without this, an older callback can pull the viewport back down.
    termEl.addEventListener('wheel', (event) => {
      const current = tabs.get(tabId);
      if (!current) return;
      invalidateTerminalFollow(current);
      current.userScrollActive = true;
      if (event.deltaY < 0) current.pinnedToBottom = false;
      finishUserScroll();
    }, { capture: true, passive: true, signal: abort.signal });

    termEl.addEventListener('pointerdown', (event) => {
      if (!(event.target instanceof Element) || !event.target.closest('.xterm-viewport')) return;
      const current = tabs.get(tabId);
      if (!current) return;
      invalidateTerminalFollow(current);
      current.userScrollActive = true;
      current.pinnedToBottom = false;

      const finishPointerScroll = (pointerEvent) => {
        if (pointerEvent.pointerId !== event.pointerId) return;
        window.removeEventListener('pointerup', finishPointerScroll, { capture: true, signal: abort.signal });
        window.removeEventListener('pointercancel', finishPointerScroll, { capture: true, signal: abort.signal });
        finishUserScroll();
      };
      window.addEventListener('pointerup', finishPointerScroll, { capture: true, signal: abort.signal });
      window.addEventListener('pointercancel', finishPointerScroll, { capture: true, signal: abort.signal });
    }, { capture: true, signal: abort.signal });

    terminal.options.disableStdin = false;
    await window.api.ptyAttach(ptyId);
    if (!isCurrent()) return resource;
    if (t.devinSessionId) {
      try {
        const result = await window.api.devinBind(ptyId, t.devinSessionId);
        if (result?.ok && isCurrent()) dispatch('agent_session_bound', { tabId, provider: 'devin', sessionId: t.devinSessionId });
      } catch (error) {
        console.warn('[terminal] Could not restore Devin monitoring:', error);
      }
    } else if (normalizeRendererCommand(command) === 'devin' && t.resumeSessionId) {
      dispatch('agent_session_bound', { tabId, provider: 'devin', sessionId: t.resumeSessionId });
    }
    if (isCurrent()) void saveLayout();
    return resource;
  } catch (error) {
    disposeTerminalRuntime(resource);
    if (isCurrent()) {
      t.terminal = null; t.fitAddon = null; t.ptyId = null;
      delete t.tabElement.dataset.ptyId;
    }
    throw error;
  }
}

function showProjectTabs(projectId) {
  // Hide all tabs and terminal elements
  tabs.forEach((t) => {
    const visible = t.projectId === projectId;
    t.tabElement.style.display = visible ? '' : 'none';
    t.termEl.style.display = 'none'; // always hide terminal, switchTab will show the active one
    t.tabElement.classList.remove('active');
  });
  // B6: move visible terminal tabs into their owner pane's tab bar.
  tabs.forEach((t) => {
    if (t.projectId !== projectId) return;
    const pane = paneOfTab(t.id);
    const dest = pane ? paneEls.get(pane.id)?.tabBar : null;
    if (dest && t.tabElement.parentElement !== dest) dest.appendChild(t.tabElement);
  });

  // Restore last active tab for this project, or pick first visible
  let restoreId = focusedPane()?.activeTabId ?? projectActiveTab.get(projectId);
  if (restoreId === undefined || !tabs.has(restoreId) || tabs.get(restoreId).projectId !== projectId) {
    for (const [tid, t] of tabs) {
      if (t.projectId === projectId) { restoreId = tid; break; }
    }
  }

  const focusedView = focusedPane()?.view;
  if (focusedView) {
    activeMainView = focusedView.type === 'file' ? 'file' : focusedView.type;
    activeSurface = focusedView.type === 'preview' ? 'preview' : 'editor';
    commitAttention({
      activeTerminalTabId: null,
      activeFilePath: focusedView.path || null,
      isPreview: focusedView.type === 'preview',
    });
    if (focusedView.type === 'file' && openFiles.has(focusedView.path)) {
      switchEditorTab(focusedView.path, { focus: false });
    } else if (focusedView.type === 'preview' && previewFiles.has(focusedView.path)) {
      void switchPreviewTab(focusedView.path);
    } else if (focusedView.type === 'search') {
      activateSearchTab();
    }
    updateSendTarget();
  } else if (restoreId !== undefined && tabs.has(restoreId)) {
    if (activeMainView === 'terminal') {
      switchTab(restoreId);
    } else {
      projectActiveTab.set(projectId, restoreId);
      commitAttention({ activeTerminalTabId: restoreId });
      updateSendTarget();
    }
  } else {
    commitAttention({ activeTerminalTabId: null });
    updateSendTarget();
  }
  // B1: every visible pane shows its own active terminal.
  showPaneActiveTerminals();
}

// ============================================================
// Phase 8 / B1: panes
// ============================================================

function normalizePaneLayoutMode(mode, fallback = 'single') {
  return PANE_LAYOUT_MODES.has(mode) ? mode : fallback;
}

function createEmptyPane(slot = null) {
  return { id: nextPaneId++, tabIds: [], activeTabId: null, size: 0, view: null, slot };
}

function normalizePaneSlots() {
  if (paneLayoutMode !== 'grid' && paneLayoutMode !== 't') {
    panes.forEach((pane) => { pane.slot = null; });
    return;
  }
  const usedSlots = new Set();
  let nextSlot = 0;
  panes.forEach((pane) => {
    while (usedSlots.has(nextSlot)) nextSlot++;
    if (!Number.isInteger(pane.slot) || usedSlots.has(pane.slot)) pane.slot = nextSlot;
    usedSlots.add(pane.slot);
    nextSlot++;
  });
}

function startGridResize(axis, event) {
  event.preventDefault();
  const container = terminalContainer;
  const rect = container.getBoundingClientRect();
  const onMove = (e) => {
    if (axis === 'col') {
      const ratio = Math.min(0.8, Math.max(0.2, (e.clientX - rect.left) / rect.width));
      gridTrackSizes.cols = [ratio, 1 - ratio];
      container.style.setProperty('--grid-cols', `${ratio}fr ${1 - ratio}fr`);
    } else {
      const ratio = Math.min(0.8, Math.max(0.2, (e.clientY - rect.top) / rect.height));
      gridTrackSizes.rows = [ratio, 1 - ratio];
      container.style.setProperty('--grid-rows', `${ratio}fr ${1 - ratio}fr`);
    }
  };
  const onUp = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
  };
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
}
  function ensureDefaultPane() {
  if (panes.length === 0) {
    panes = [{ id: nextPaneId++, tabIds: [], activeTabId: null, size: 0, view: null }];
  }
  if (!panes.some((p) => p.id === activePaneId)) {
    activePaneId = panes[0].id;
  }
}

function getPane(id) {
  return panes.find((p) => p.id === id) || null;
}

function focusedPane() {
  ensureDefaultPane();
  return getPane(activePaneId);
}

function paneOfTab(tabId) {
  return panes.find((p) => p.tabIds.includes(tabId)) || null;
}

// B1: normalize pane membership — drop ids of dead terminals, dedupe ids
// claimed by multiple panes (first pane wins), and repair dangling
// activeTabIds. Without this, a single corrupted array makes tabs render in
// the wrong pane or jump panes on close.
function normalizePaneMembership() {
  const seen = new Set();
  panes.forEach((p) => {
    p.tabIds = p.tabIds.filter((id) => {
      if (!tabs.has(id) || seen.has(id)) return false;
      seen.add(id);
      return true;
    });
    if (p.activeTabId === null || !p.tabIds.includes(p.activeTabId)) {
      p.activeTabId = p.tabIds.length > 0 ? p.tabIds[p.tabIds.length - 1] : null;
    }
  });
  if (!panes.some((p) => p.id === activePaneId)) {
    activePaneId = panes.length > 0 ? panes[0].id : null;
  }
}

// B1: remap non-terminal tab membership off a retired pane id so file/
// preview tabs don't silently migrate to the focus fallback later.
function retirePaneMembership(deadId, survivorId) {
  if (deadId === survivorId) return;
  openFiles.forEach((f) => {
    if (f.paneId === deadId) f.paneId = survivorId;
  });
  previewFiles.forEach((f) => {
    if (f.paneId === deadId) f.paneId = survivorId;
  });
  if (typeof searchTabEl !== 'undefined' && searchTabEl && searchTabEl._paneId === deadId) {
    searchTabEl._paneId = survivorId;
  }
}

// B1: drop hosted views whose tab no longer exists (stale after project
// switch / restart). Called after pane restore so placeSurfaces never shows
// an orphaned surface.
function validatePaneViews() {
  panes.forEach((p) => {
    if (!p.view || p.view.type === 'terminal') return;
    const path = p.view.path;
    const alive = (p.view.type === 'file' && openFiles.has(path))
      || (p.view.type === 'preview' && previewFiles.has(path))
      || (p.view.type === 'search' && typeof searchTabEl !== 'undefined' && searchTabEl);
    if (!alive) p.view = null;
  });
}

// B1: file a background-project terminal into that project's persisted pane
// state so it can never bleed into the visible panes of another project.
function registerBackgroundTabPane(projectId, tabId) {
  const state = projectEditorStates.get(projectId);
  if (state && Array.isArray(state.panes) && state.panes.length > 0) {
    const p = state.panes.find((x) => x.id === state.activePaneId) || state.panes[0];
    if (!p.tabIds.includes(tabId)) p.tabIds.push(tabId);
    p.activeTabId = tabId;
    return;
  }
  let sk = projectPaneSkeletons.get(projectId);
  if (!sk || sk.panes.length === 0) {
    sk = { panes: [{ id: nextPaneId, tabIds: [], activeTabId: null, size: 0 }], activePaneId: nextPaneId };
    nextPaneId += 1;
    projectPaneSkeletons.set(projectId, sk);
  }
  const p = sk.panes.find((x) => x.id === sk.activePaneId) || sk.panes[0];
  if (!p.tabIds.includes(tabId)) p.tabIds.push(tabId);
  p.activeTabId = tabId;
}

function updatePaneFocusClasses() {
  paneEls.forEach((els, id) => {
    els.root.classList.toggle('focused', id === activePaneId && panes.length > 1);
  });
}

function applyPaneSizes() {
  if (paneLayoutMode === 'grid') {
    panes.forEach((p) => {
      const els = paneEls.get(p.id);
      if (!els) return;
      els.root.style.width = '';
      els.root.style.height = '';
      els.root.style.flexBasis = '';
      els.root.style.flexGrow = '';
    });
    return;
  }
  const horizontal = paneDirection !== 'column';
  panes.forEach((p, index) => {
    const els = paneEls.get(p.id);
    if (!els) return;
    // Width/height alone lose to the flex-basis:0% in .terminal-pane-item —
    // always set flexBasis so restored sizes actually apply. Sized panes are
    // pinned with grow:0 (except the last, which absorbs slack); unsized
    // panes share the remainder equally.
    if (p.size > 0) {
      if (horizontal) {
        els.root.style.width = p.size + 'px';
      } else {
        els.root.style.height = p.size + 'px';
      }
      els.root.style.flexBasis = p.size + 'px';
      els.root.style.flexGrow = index === panes.length - 1 ? 1 : 0;
    }
  });
}

function addPaneSplitter(leftPane, rightPane) {
  const leftEls = paneEls.get(leftPane.id);
  const rightEls = paneEls.get(rightPane.id);
  // Validate BEFORE touching the DOM so a missing element can never leave a
  // stray splitter at the end of the container.
  if (!leftEls || !rightEls) return;
  const splitterEl = document.createElement('div');
  const horizontal = paneDirection === 'column';
  splitterEl.className = 'pane-splitter' + (horizontal ? ' horizontal' : '');
  // Insert between the two panes.
  terminalContainer.insertBefore(splitterEl, rightEls.root);
  makePaneSplitter(splitterEl, leftEls.root, rightEls.root, leftPane, rightPane, horizontal);
}

// B1: dedicated pane splitter. Unlike the shared makeVSplitter/makeHSplitter
// it (a) clamps against the terminal container instead of the whole window
// (sidebar/tree widths must not leak into pane geometry), (b) uses pointer
// capture so mouseup is never missed (a missed mouseup left document-level
// mousemove handlers driving the layout on mere hover), (c) owns no
// document listeners, so re-renders cannot accumulate ghost handlers, and
// (d) pins both sides with flex-grow:0 — with grow:1 everywhere the leftover
// space is shared equally and the edge never lands on the cursor.
function makePaneSplitter(splitterEl, prevRoot, nextRoot, prevState, nextState, horizontal) {
  const MIN = 120;
  const isLastNext = () => {
    const items = [...terminalContainer.querySelectorAll(':scope > .terminal-pane-item')];
    return items.length > 0 && items[items.length - 1] === nextRoot;
  };
  const pin = (root, v, grow) => {
    if (horizontal) {
      root.style.height = v + 'px';
    } else {
      root.style.width = v + 'px';
    }
    // Flex containers honor flex-basis over width/height.
    root.style.flexBasis = v + 'px';
    root.style.flexGrow = grow;
  };
  splitterEl.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    try { splitterEl.setPointerCapture(e.pointerId); } catch { /*_mouse input */ }
    splitterEl.classList.add('dragging');
    document.body.style.cursor = horizontal ? 'ns-resize' : 'ew-resize';
    const startPos = horizontal ? e.clientY : e.clientX;
    const startBasis = horizontal ? prevRoot.offsetHeight : prevRoot.offsetWidth;
    const onMove = (ev) => {
      // Pointer capture retargets all moves here; ignore buttonless moves
      // (e.g. capture lost after an outside-window release).
      if (ev.buttons !== undefined && ev.buttons !== null && (ev.buttons & 1) === 0 && ev.type === 'pointermove' && !splitterEl.hasPointerCapture?.(ev.pointerId)) return;
      const containerSize = horizontal ? terminalContainer.clientHeight : terminalContainer.clientWidth;
      const splitSize = horizontal ? splitterEl.offsetHeight : splitterEl.offsetWidth;
      const delta = (horizontal ? ev.clientY : ev.clientX) - startPos;
      const max = Math.max(MIN, containerSize - MIN - splitSize);
      const v = Math.max(MIN, Math.min(startBasis + delta, max));
      pin(prevRoot, v, 0);
      // Pin the neighbor too (measured live), except the last pane which
      // keeps grow:1 to absorb rounding slack.
      const nextSize = horizontal ? nextRoot.offsetHeight : nextRoot.offsetWidth;
      pin(nextRoot, Math.max(MIN, nextSize), isLastNext() ? 1 : 0);
      handleResize();
    };
    const onUp = () => {
      splitterEl.classList.remove('dragging');
      document.body.style.cursor = '';
      const v = horizontal ? prevRoot.offsetHeight : prevRoot.offsetWidth;
      const nv = horizontal ? nextRoot.offsetHeight : nextRoot.offsetWidth;
      prevState.size = v;
      if (nextState) nextState.size = nv;
      saveCurrentEditorState();
      void saveLayout();
      splitterEl.removeEventListener('pointermove', onMove);
      splitterEl.removeEventListener('pointerup', onUp);
      splitterEl.removeEventListener('pointercancel', onUp);
    };
    splitterEl.addEventListener('pointermove', onMove);
    splitterEl.addEventListener('pointerup', onUp);
    splitterEl.addEventListener('pointercancel', onUp);
  });
}

function mergePaneInto(target, source) {
  if (!target || !source || target.id === source.id) return;
  target.tabIds.push(...source.tabIds.filter((id) => tabs.has(id) && !target.tabIds.includes(id)));
  if (target.activeTabId === null && source.activeTabId !== null && tabs.has(source.activeTabId)) {
    target.activeTabId = source.activeTabId;
  }
  if (!target.view && source.view) target.view = source.view;
  retirePaneMembership(source.id, target.id);
}

function reducePanesToCount(count) {
  if (panes.length <= count) return;
  const target = panes[count - 1];
  for (const source of panes.slice(count)) mergePaneInto(target, source);
  panes = panes.slice(0, count);
  if (!panes.some((pane) => pane.id === activePaneId)) activePaneId = panes[0].id;
}

function setPaneLayoutMode(mode) {
  const nextMode = normalizePaneLayoutMode(mode);
  if (panes.length === 0) panes.push(createEmptyPane(0));
  if (nextMode === 'grid' || nextMode === 't') {
    paneLayoutMode = nextMode;
    paneDirection = 'row';
    const targetCount = nextMode === 'grid' ? MAX_PANES : 3;
    normalizePaneSlots();
    while (panes.length < targetCount) panes.push(createEmptyPane(panes.length));
    normalizePaneSlots();
    panes.sort((a, b) => (a.slot ?? MAX_PANES) - (b.slot ?? MAX_PANES));
  } else {
    reducePanesToCount(nextMode === 'single' ? 1 : 2);
    paneLayoutMode = nextMode;
    paneDirection = nextMode === 'column' ? 'column' : 'row';
    if (nextMode !== 'single' && panes.length < 2) {
      panes.push(createEmptyPane());
      activePaneId = panes[panes.length - 1].id;
    }
  }
  updatePaneLayoutUi();
  renderPanes();
  saveCurrentEditorState();
  void saveLayout();
  requestAnimationFrame(handleResize);
  if (nextMode !== 'single' && panes.length === 2 && panes[1].tabIds.length === 0 && !panes[1].view) {
    const project = projects.get(activeProjectId);
    void dispatch('create_terminal', {
      command: defaultShell(),
      cwd: project?.path,
      projectId: activeProjectId,
    });
  }
}

function renderPanes() {
  ensureDefaultPane();
  updatePaneLayoutUi();
  normalizePaneMembership();
  // Rescue hosted surface nodes BEFORE clearing the container. Detach (not
  // home) so re-placement costs a single move — homing first would move
  // twice and reload the <webview> guest twice.
  [fileEditorPane, previewPane, searchPane, attentionPane].forEach((node) => {
    if (node.parentElement && terminalContainer.contains(node)) {
      node.remove();
    }
  });
  if (typeof pendingPreviewLoad !== 'undefined' && pendingPreviewLoad) {
    pendingPreviewLoad.cancel();
  }
  terminalContainer.innerHTML = '';
  paneEls.clear();
  terminalContainer.classList.toggle('grid-layout', paneLayoutMode === 'grid' || paneLayoutMode === 't');
  terminalContainer.classList.toggle('t-layout', paneLayoutMode === 't');
  if (paneLayoutMode !== 'grid' && paneLayoutMode !== 't') {
    terminalContainer.style.removeProperty('--grid-cols');
    terminalContainer.style.removeProperty('--grid-rows');
  } else {
    terminalContainer.style.setProperty('--grid-cols', `${gridTrackSizes.cols[0]}fr ${gridTrackSizes.cols[1]}fr`);
    terminalContainer.style.setProperty('--grid-rows', `${gridTrackSizes.rows[0]}fr ${gridTrackSizes.rows[1]}fr`);
  }
  terminalContainer.style.flexDirection = paneLayoutMode === 'grid' ? 'row' : paneDirection === 'column' ? 'column' : 'row';
  panes.forEach((pane, i) => {
    const root = document.createElement('div');
    root.className = 'terminal-pane-item';
    root.dataset.paneId = String(pane.id);
    if (paneLayoutMode === 'grid' || paneLayoutMode === 't') {
      const slot = Number.isInteger(pane.slot) ? pane.slot : i;
      if (paneLayoutMode === 't') {
        if (slot === 0) {
          root.style.gridColumn = '1 / span 2';
          root.style.gridRow = '1';
        } else if (slot === 1) {
          root.style.gridColumn = '1';
          root.style.gridRow = '2';
        } else {
          root.style.gridColumn = '2';
          root.style.gridRow = '2';
        }
      } else {
        root.style.gridColumn = String((slot % 2) + 1);
        root.style.gridRow = String(Math.floor(slot / 2) + 1);
      }
    }

    // B6: pane header with per-pane tab bar + new-tab + direction toggle + close.
    const header = document.createElement('div');
    header.className = 'pane-header';
    const paneTabBar = document.createElement('div');
    paneTabBar.className = 'pane-tab-bar';
    paneTabBar.dataset.paneId = String(pane.id);
    header.appendChild(paneTabBar);
    // New terminal button (opens the same dropdown menu as the old new-tab-btn).
    const addBtn = document.createElement('button');
    addBtn.className = 'pane-add-btn';
    addBtn.title = 'New terminal';
    addBtn.setAttribute('aria-label', 'New terminal in this pane');
    addBtn.innerHTML = '+';
    addBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setFocusedPane(pane.id);
      // Reuse the existing new-tab menu, positioned at this button.
      const rect = addBtn.getBoundingClientRect();
      const menuWidth = 140;
      let left = rect.left;
      if (left + menuWidth > window.innerWidth) left = window.innerWidth - menuWidth - 4;
      newTabMenu.style.left = left + 'px';
      newTabMenu.style.top = rect.bottom + 'px';
      newTabMenu.classList.remove('hidden');
    });
    header.appendChild(addBtn);
    // Close button (Step 2). Disabled when only one pane exists.
    const closeBtn = document.createElement('button');
    closeBtn.className = 'pane-close-btn';
    closeBtn.title = 'Close pane';
    closeBtn.setAttribute('aria-label', 'Close pane');
    closeBtn.innerHTML = '&times;';
    closeBtn.disabled = panes.length <= 1;
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      setFocusedPane(pane.id);
      dispatch('pane_close', {});
    });
    header.appendChild(closeBtn);
    root.appendChild(header);

    const body = document.createElement('div');
    body.className = 'terminal-pane-body';
    root.appendChild(body);
    // Per-tab quick-send footer: the composer of this pane's ACTIVE terminal.
    const quickSend = document.createElement('div');
    quickSend.className = 'quick-send';
    const quickSendInput = document.createElement('textarea');
    quickSendInput.rows = 1;
    quickSendInput.spellcheck = false;
    quickSendInput.setAttribute('aria-label', "Send to this pane's terminal");
    // Pane mousedown focuses the terminal — typing surface must keep focus.
    quickSendInput.addEventListener('mousedown', (e) => e.stopPropagation());
    quickSendInput.addEventListener('focusin', () => setFocusedPane(pane.id));
    quickSendInput.addEventListener('input', () => {
      if (pane.activeTabId === null) return;
      quickSendState(pane.activeTabId).draft = quickSendInput.value;
      autosizeQuickSend(quickSendInput);
    });
    quickSendInput.addEventListener('keydown', (e) => {
      if (pane.activeTabId === null) return;
      const s = quickSendState(pane.activeTabId);
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sendQuickSend(quickSendInput);
        return;
      }
      if (e.key === 'ArrowUp' && !e.shiftKey && s.history.length > 0) {
        const before = quickSendInput.value.slice(0, quickSendInput.selectionStart);
        const onFirstLine = before.indexOf('\n') === -1;
        if (onFirstLine && s.histIndex === -1) {
          e.preventDefault();
          s.histIndex = s.history.length - 1;
          quickSendInput.value = s.history[s.histIndex];
          s.draft = quickSendInput.value;
          autosizeQuickSend(quickSendInput);
          requestAnimationFrame(() => quickSendInput.setSelectionRange(0, 0));
        }
      } else if (e.key === 'ArrowDown' && !e.shiftKey && s.histIndex !== -1) {
        e.preventDefault();
        s.histIndex += 1;
        if (s.histIndex >= s.history.length) {
          s.histIndex = -1;
          quickSendInput.value = s.draft;
        } else {
          quickSendInput.value = s.history[s.histIndex];
        }
        s.draft = quickSendInput.value;
        autosizeQuickSend(quickSendInput);
        const end = quickSendInput.value.length;
        requestAnimationFrame(() => quickSendInput.setSelectionRange(end, end));
      }
    });
    quickSend.appendChild(quickSendInput);
    root.appendChild(quickSend);
    terminalContainer.appendChild(root);
    paneEls.set(pane.id, { root, header, tabBar: paneTabBar, body, quickSend });
    if (i > 0 && paneLayoutMode !== 'grid') addPaneSplitter(panes[i - 1], pane);
    // Move member terminals into this pane's body (xterm tolerates DOM
    // moves; fit() is re-run by handleResize afterwards).
    pane.tabIds.forEach((tabId) => {
      const t = tabs.get(tabId);
      if (!t) return;
      if (t.termEl.parentElement !== body) body.appendChild(t.termEl);
      // B6: move the tab element into this pane's tab bar.
      if (t.tabElement.parentElement !== paneTabBar) paneTabBar.appendChild(t.tabElement);
    });
    root.addEventListener('mousedown', () => {
      setFocusedPane(pane.id);
      const p = getPane(pane.id);
      if (p && !p.view && p.activeTabId !== null) {
        const term = tabs.get(p.activeTabId);
        if (term && term.termEl.style.display !== 'none') {
          switchTab(p.activeTabId, { focus: false });
          term.terminal?.focus();
        }
      }
    });
    // B6: pane tab bar as a drop target for tab drag & drop (spec §4.4 rev).
    setupPaneTabBarDnd(paneTabBar, pane);
  });
  applyPaneSizes();
  if (paneLayoutMode === 'grid' || paneLayoutMode === 't') {
    const vSplitter = document.createElement('div');
    vSplitter.className = 'grid-splitter vertical';
    vSplitter.addEventListener('pointerdown', (e) => startGridResize('col', e));
    terminalContainer.appendChild(vSplitter);
    const hSplitter = document.createElement('div');
    hSplitter.className = 'grid-splitter horizontal';
    hSplitter.addEventListener('pointerdown', (e) => startGridResize('row', e));
    terminalContainer.appendChild(hSplitter);
  }
  updatePaneFocusClasses();
  // Re-place hosted surface nodes (renderPanes wiped the pane bodies).
  // B6: always use placeSurfaces — even with a single pane. The old
  // single-pane branch cleared views and homed surfaces, which left the
  // pane tab bar stranded inside the hidden #terminal-pane on the next
  // non-terminal surface show.
  placeSurfaces();
  // B6: file/preview/browser/search tabs live in their member pane's tab bar.
  layoutNonTerminalTabs();
  updateSendTarget();
  syncQuickSendBars();
  // Footer bar changed the body height — re-fit visible terminals.
  requestAnimationFrame(() => {
    panes.forEach((p) => {
      const t = p.activeTabId !== null ? tabs.get(p.activeTabId) : null;
      if (t && isTerminalVisible(t)) resizeTerminalToContainer(t);
    });
  });
}

// B1: mark tabs that are actually rendered in a pane (.shown-in-pane).
// Distinct from .active (keyboard/attention focus): with multiple panes the
// focused tab and the displayed tabs can differ.
function markShownTabs() {
  document.querySelectorAll('.main-tab.shown-in-pane').forEach((el) => {
    el.classList.remove('shown-in-pane');
  });
  panes.forEach((p) => {
    const els = paneEls.get(p.id);
    if (!els) return;
    // Terminals: the pane's active tab, when visible.
    const t = tabs.get(p.activeTabId);
    if (t && t.termEl.style.display !== 'none' && t.tabElement) {
      t.tabElement.classList.add('shown-in-pane');
    }
    // Surfaces: the tab whose path matches the hosted view. Searched across
    // all bars — a tab may still live in the shared bar.
    if (p.view && p.view.path) {
      document.querySelectorAll('.main-tab').forEach((el) => {
        if (el.dataset.path === p.view.path) el.classList.add('shown-in-pane');
      });
    }
  });
}

// B1: lay out non-terminal tabs (file/preview/browser/search) into their
// member pane's tab bar. Tabs do NOT migrate on focus moves — paneId on the
// entry is real membership. Foreign projects' entries keep their paneId
// untouched: pane ids are per-project and remapping them here would destroy
// their assignment for when the user switches back.
function layoutNonTerminalTabs() {
  const fallback = focusedPane();
  const place = (tabEl, paneId) => {
    if (!tabEl) return null;
    const dest = paneEls.get(paneId)?.tabBar || paneEls.get(fallback?.id)?.tabBar;
    if (dest && tabEl.parentElement !== dest) dest.appendChild(tabEl);
    return dest;
  };
  openFiles.forEach((f) => {
    if (!f.tabEl || f.isScratch) return;
    if (f.projectId === activeEditorProjectId && !getPane(f.paneId)) {
      f.paneId = fallback?.id ?? null;
    }
    place(f.tabEl, f.paneId);
  });
  previewFiles.forEach((f) => {
    if (f.projectId === activeEditorProjectId && !getPane(f.paneId)) {
      f.paneId = fallback?.id ?? null;
    }
    place(f.tabEl, f.paneId);
  });
  if (typeof searchTabEl !== 'undefined' && searchTabEl) {
    if (!getPane(searchTabEl._paneId)) searchTabEl._paneId = fallback?.id ?? null;
    place(searchTabEl, searchTabEl._paneId);
  }
  // Same for the Inbox. Without this the tab survives a pane re-render as an
  // orphan: the pane shows the surface but no tab exists to switch away from it,
  // and closing the pane cannot reach it.
  if (typeof attentionTabEl !== 'undefined' && attentionTabEl) {
    if (!getPane(attentionTabEl._paneId)) attentionTabEl._paneId = fallback?.id ?? null;
    place(attentionTabEl, attentionTabEl._paneId);
  }
  if (typeof sessionsTabEl !== 'undefined' && sessionsTabEl) {
    if (!getPane(sessionsTabEl._paneId)) sessionsTabEl._paneId = fallback?.id ?? null;
    place(sessionsTabEl, sessionsTabEl._paneId);
  }
}

// B1: vertical wheel over a pane tab bar scrolls it horizontally.
// Delegated at document level so it survives pane re-renders.
document.addEventListener('wheel', (e) => {
  const bar = e.target?.closest?.('.pane-tab-bar');
  if (!bar) return;
  if (e.ctrlKey || e.metaKey) return; // zoom gestures pass through
  if (bar.scrollWidth <= bar.clientWidth + 1) return; // nothing to scroll
  e.preventDefault();
  const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
  bar.scrollLeft += delta;
}, { passive: false });

// B6: wire a pane tab bar as a drop target for tab drag & drop (spec §4.4 rev).
// Accepts terminal tabs, non-terminal tabs (file/preview/browser), file tree
// items dragged from the sidebar, and OS Explorer files.
function openDroppedPathInPane(destPane, filePath) {
  setFocusedPane(destPane.id);
  const name = filePath.split(/[/\\]/).pop();
  const ext = name.lastIndexOf('.') >= 0
    ? name.slice(name.lastIndexOf('.')).toLowerCase() : '';
  if (PREVIEW_EXTENSIONS.has(ext)) {
    dispatch('open_preview', { path: filePath, name });
  } else {
    dispatch('open_file', { path: filePath, name });
  }
}

function setupPaneTabBarDnd(barEl, pane) {
  // Drop-target highlight covers the bar AND marks the pane body, so the
  // user can see where the tab will land even while over the bar.
  const paneRoot = barEl.closest('.terminal-pane-item');
  const clearDropTarget = () => {
    barEl.classList.remove('pane-tab-bar-drag-over');
    paneRoot?.classList.remove('drop-target');
  };
  barEl.addEventListener('dragover', (e) => {
    const types = Array.from(e.dataTransfer.types || []);
    const isTabDrag = draggedTerminalTab || draggedNonTerminalTab;
    const isTreeFileDrag = types.includes(INTERNAL_FILE_MIME);
    const isOsFileDrag = types.includes('Files');
    if (!isTabDrag && !isTreeFileDrag && !isOsFileDrag) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = (isTreeFileDrag || isOsFileDrag) ? 'copy' : 'move';
    barEl.classList.add('pane-tab-bar-drag-over');
    paneRoot?.classList.add('drop-target');
  });
  barEl.addEventListener('dragleave', (e) => {
    // Only clear if the pointer left the bar itself (not a child element).
    if (e.relatedTarget && barEl.contains(e.relatedTarget)) return;
    clearDropTarget();
  });
  barEl.addEventListener('drop', (e) => {
    e.preventDefault();
    clearDropTarget();
    const destPane = pane;
    // File drops (sidebar tree or OS Explorer) — open in the destination pane.
    const droppedPaths = getDroppedFilePaths(e);
    if (droppedPaths.length > 0 && !draggedTerminalTab && !draggedNonTerminalTab) {
      e.stopPropagation();
      droppedPaths.forEach((filePath) => openDroppedPathInPane(destPane, filePath));
      return;
    }
    // Tab move between panes.
    // NOTE: paneOfTab() only knows terminal tab ids — non-terminal source
    // panes come from the tab entry's paneId instead.
    const nonTermPath = draggedNonTerminalTab?.dataset.path;
    const nonTermEntry = nonTermPath
      ? (openFiles.get(nonTermPath) || previewFiles.get(nonTermPath))
      : null;
    const srcPane = draggedTerminalTab
      ? paneOfTab(Number(draggedTerminalTab.dataset.id))
      : nonTermEntry
        ? getPane(nonTermEntry.paneId)
        : null;
    if (srcPane && srcPane.id === destPane.id) return; // same pane — no-op
    if (draggedTerminalTab) {
      const tabId = Number(draggedTerminalTab.dataset.id);
      if (tabs.has(tabId)) {
        const paneIndex = panes.findIndex((p) => p.id === destPane.id);
        if (paneIndex >= 0) dispatch('tab_move_to_pane', { tabId, paneIndex });
      }
    } else if (draggedNonTerminalTab) {
      const filePath = draggedNonTerminalTab.dataset.path;
      if (filePath) {
        const paneIndex = panes.findIndex((p) => p.id === destPane.id);
        if (paneIndex >= 0) dispatch('tab_move_to_pane', { filePath, paneIndex });
      }
    }
  });
}

// Show every pane's active terminal (used on project switch / restore).
function showPaneActiveTerminals() {
  tabs.forEach((td) => {
    const p = paneOfTab(td.id);
    td.termEl.style.display = p && !p.view && p.activeTabId === td.id ? 'block' : 'none';
  });
  markShownTabs();
  requestAnimationFrame(handleResize);
}

async function splitFocusedPane(direction) {
  ensureDefaultPane();
  if (panes.length >= MAX_PANES) {
    showToast({ key: 'pane-limit', type: 'warn', message: `The workspace supports up to ${MAX_PANES} panes` });
    return;
  }
  if (paneLayoutMode === 'grid') {
    const slot = panes.reduce((max, pane) => Math.max(max, Number.isInteger(pane.slot) ? pane.slot : -1), -1) + 1;
    const pane = createEmptyPane(slot);
    panes.push(pane);
    normalizePaneSlots();
    activePaneId = pane.id;
    renderPanes();
    saveCurrentEditorState();
    void saveLayout();
    return;
  }
  if (direction === 'row' || direction === 'column') {
    paneDirection = direction;
    paneLayoutMode = direction;
  } else {
    paneDirection = paneDirection === 'row' ? 'column' : 'row';
    paneLayoutMode = paneDirection;
  }
  const pane = createEmptyPane();
  panes.push(pane);
  activePaneId = pane.id;
  renderPanes();
  saveCurrentEditorState();
  void saveLayout();
  const p = projects.get(activeProjectId);
  await dispatch('create_terminal', { command: defaultShell(), cwd: p?.path, projectId: activeProjectId });
  requestAnimationFrame(handleResize);
}

function closeFocusedPane() {
  ensureDefaultPane();
  if (panes.length <= 1) return;
  const idx = panes.findIndex((p) => p.id === activePaneId);
  const [gone] = panes.splice(idx, 1);
  if (paneLayoutMode === 'grid' && panes.length < MAX_PANES) {
    paneLayoutMode = 'row';
    paneDirection = 'row';
  }
  const target = panes[Math.max(0, idx - 1)];
  // Tabs survive: they move to the remaining pane (spec §4.4).
  // Dedupe: a corrupted duplicate must not end up claimed twice.
  target.tabIds.push(...gone.tabIds.filter((id) => tabs.has(id) && !target.tabIds.includes(id)));
  if (gone.activeTabId !== null && tabs.has(gone.activeTabId)) {
    target.activeTabId = gone.activeTabId;
  } else if (target.activeTabId === null && target.tabIds.length > 0) {
    target.activeTabId = target.tabIds[target.tabIds.length - 1];
  }
  gone.tabIds.forEach((id) => {
    const t = tabs.get(id);
    if (t) t.termEl.style.display = 'none';
  });
  activePaneId = target.id;
  if (gone.view && !target.view) target.view = gone.view;
  // Non-terminal tabs follow the merged terminals explicitly — never via
  // the focus fallback.
  retirePaneMembership(gone.id, target.id);
  const survivingViewType = target.view ? target.view.type : null;
  renderPanes();
  if (survivingViewType && panes.length === 1) {
    // Down to one pane. renderPanes kept the surface hosted via placeSurfaces;
    // re-confirm the hosting so the pane header (tab bar) stays visible.
    showMainSurface(survivingViewType);
    updateSendTarget();
  } else if (target.view) {
    // The surviving pane hosts a surface — keep it on screen. switchTab
    // would clear view and drop the document the user is reading.
    updatePaneFocusClasses();
    updateSendTarget();
  } else if (target.activeTabId !== null && tabs.has(target.activeTabId)) {
    switchTab(target.activeTabId, { focus: false });
  } else {
    projectActiveTab.set(activeProjectId, null);
    commitAttention({ activeTerminalTabId: null });
    // The closed pane may have hosted a surface node — re-place everything.
    placeSurfaces();
    mainSurface.dataset.surface = 'terminal';
    updateSendTarget();
  }
  saveCurrentEditorState();
  void saveLayout();
}

function focusPaneByIndex(index) {
  ensureDefaultPane();
  const pane = panes[index];
  if (!pane) return;
  setFocusedPane(pane.id);
  if (pane.view) return;
  const tid = pane.activeTabId !== null && tabs.has(pane.activeTabId)
    ? pane.activeTabId
    : pane.tabIds[pane.tabIds.length - 1];
  if (tid !== undefined && tabs.has(tid)) switchTab(tid);
}

// B1: move keyboard focus to a pane. This changes ONLY where the keyboard
// is — surfaces hosted in other panes stay visible (D24: "keyboard on the
// terminal, eyes on the document" must survive focus moves).
function setFocusedPane(id) {
  if (activePaneId === id) return;
  activePaneId = id;
  updatePaneFocusClasses();
  saveCurrentEditorState();
  void saveLayout();
  const pane = getPane(id);
  mainSurface.dataset.surface = pane && pane.view ? pane.view.type : 'terminal';
  markShownTabs();
  updateSendTarget();
}

// B1: tab_move_to_pane (spec §4.4). Terminal tabs are physically moved into
// the destination pane; editor/preview tabs re-host their surface there
// (webview reloads on the move — accepted by spec §4.2).
async function moveTabToPane(target, paneIndex) {
  ensureDefaultPane();
  const dest = panes[paneIndex];
  if (!dest) return;

  if (target.tabId !== undefined && target.tabId !== null) {
    const t = tabs.get(target.tabId);
    if (!t || t.projectId !== activeProjectId) return;
    const from = paneOfTab(target.tabId);
    if (from === dest) return;
    if (from) {
      from.tabIds = from.tabIds.filter((id) => id !== target.tabId);
      if (from.activeTabId === target.tabId) {
        from.activeTabId = from.tabIds.length > 0 ? from.tabIds[from.tabIds.length - 1] : null;
      }
    }
    dest.tabIds.push(target.tabId);
    renderPanes();
    switchTab(target.tabId);
    saveCurrentEditorState();
    void saveLayout();
    return;
  }

  if (target.filePath) {
    // Project guard: only tabs of the active project move between panes.
    const entry0 = openFiles.get(target.filePath) || previewFiles.get(target.filePath);
    if (entry0 && entry0.projectId !== undefined && entry0.projectId !== activeEditorProjectId) return;
    const projectId = activeEditorProjectId;
    await dispatch('switch_tab', { filePath: target.filePath });
    // Panes/project may have changed while the switch was in flight.
    if (!panes.includes(dest)) return;
    if (activeEditorProjectId !== projectId) return;
    const kind = mainSurface.dataset.surface;
    if (kind === 'terminal') return;
    const entry = openFiles.get(target.filePath) || previewFiles.get(target.filePath);
    if (entry) entry.paneId = dest.id;
    if (typeof searchTabEl !== 'undefined' && searchTabEl?.dataset.path === target.filePath) {
      searchTabEl._paneId = dest.id;
    }
    // Clear only the pane that previously hosted the target surface, not
    // whatever happens to be focused after the await.
    const prevHost = panes.find((p) => p !== dest && p.view && p.view.type === kind);
    if (prevHost) prevHost.view = null;
    hostSurfaceInPane(dest, kind);
    activePaneId = dest.id;
    updatePaneFocusClasses();
    layoutNonTerminalTabs();
    saveCurrentEditorState();
    void saveLayout();
  }
}

// Detach a closed terminal from its pane. Returns true if the pane became
// empty and was removed.
function detachTabFromPanes(tabId) {
  const pane = paneOfTab(tabId);
  if (!pane) return false;
  pane.tabIds = pane.tabIds.filter((id) => id !== tabId);
  if (pane.activeTabId === tabId) {
    pane.activeTabId = pane.tabIds.length > 0 ? pane.tabIds[pane.tabIds.length - 1] : null;
  }
  if (pane.tabIds.length === 0 && panes.length > 1 && !pane.view) {
    const survivorId = panes.find((p) => p.id !== pane.id)?.id ?? null;
    if (survivorId !== null && pane.view && !getPane(survivorId)?.view) {
      getPane(survivorId).view = pane.view;
    }
    panes = panes.filter((p) => p.id !== pane.id);
    if (paneLayoutMode === 'grid') {
      paneLayoutMode = 'row';
      paneDirection = 'row';
    }
    if (activePaneId === pane.id) activePaneId = panes[0].id;
    if (survivorId !== null) retirePaneMembership(pane.id, survivorId);
    renderPanes();
    return true;
  }
  return false;
}

function switchTab(tabId, { focus = true } = {}) {
  const t = tabs.get(tabId);
  if (!t) return;
  // Project guard: a background project's terminal must never be adopted
  // into the active project's panes (e.g. send_to_terminal with an explicit
  // tabId while another project is shown).
  if (t.projectId !== activeProjectId) return;
  ensureDefaultPane();

  // B1: every pane keeps its active terminal visible simultaneously.
  // Write the new activeTabId BEFORE computing visibility, otherwise the
  // previously active tab stays display:block alongside the new one.
  const pane = paneOfTab(tabId) || focusedPane();
  pane.activeTabId = tabId;
  if (!pane.tabIds.includes(tabId)) pane.tabIds.push(tabId);
  activePaneId = pane.id;
  pane.view = null;

  tabs.forEach((td) => setTabSelected(td.tabElement, false));
  panes.forEach((p) => {
    p.tabIds.forEach((otherId) => {
      const td = tabs.get(otherId);
      if (td) td.termEl.style.display = p.activeTabId === otherId ? 'block' : 'none';
    });
  });
  // Tabs that belong to no pane (e.g. background projects) stay hidden.
  tabs.forEach((td) => {
    if (!paneOfTab(td.id)) td.termEl.style.display = 'none';
  });

  t.termEl.style.display = 'block';
  setTabSelected(t.tabElement, true);
  updatePaneFocusClasses();
  activateMainTab(t.tabElement);
  showMainSurface('terminal');
  activeMainView = 'terminal';
  activeSurface = 'editor';
  const composer = openFiles.get(activeComposerPath) || openFiles.get(SCRATCH_PATH);
  if (composer) {
    commitAttention({ activeFilePath: composer.path, isPreview: false, scratchContent: composer.content });
  }
  projectActiveTab.set(t.projectId, tabId);
  commitAttention({ activeTerminalTabId: tabId });
  // Completion notices become read when opened. Input-waiting notices are
  // intentionally not "seen" because they remain actionable until input.
  if (!getTabAttention(tabId)?.waiting) {
    dispatch('agent_notification_seen', { tabId });
  }
  updateSendTarget();
  syncQuickSendBars();
  saveCurrentEditorState();
  void saveLayout();

  // Wait until display/layout changes have settled before measuring.
  requestAnimationFrame(() => {
    if (activeTabId !== tabId || t.termEl.style.display === 'none') return;
    requestVisibleTerminalStarts();
    const shouldFollow = t.pinnedToBottom;
    if (!resizeTerminalToContainer(t)) return;
    t.pinnedToBottom = shouldFollow;
    if (focus) t.terminal.focus();
    if (shouldFollow) t.terminal.scrollToBottom();
  });
}

function resizeTerminalToContainer(t) {
  if (!t.terminal || !t.fitAddon || !Number.isInteger(t.ptyId)) return false;
  const rect = t.termEl.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return false;
  ensureWebglRenderer(t.terminal);

  const oldCols = t.terminal.cols;
  const oldRows = t.terminal.rows;
  // Preserve the user's scroll position when not following the bottom.
  // fit() reflows rows and can shift the viewport; restore the top line.
  const savedBaseY = t.pinnedToBottom ? null : t.terminal.buffer.active.baseY;
  t.fitAddon.fit();
  if (t.terminal.cols !== oldCols || t.terminal.rows !== oldRows) {
    window.api.ptyResize(t.ptyId, t.terminal.cols, t.terminal.rows);
  }
  if (savedBaseY !== null) {
    const delta = savedBaseY - t.terminal.buffer.active.baseY;
    if (delta !== 0) t.terminal.scrollLines(delta);
  }
  return true;
}

function closeTerminal(tabId) {
  const t = tabs.get(tabId);
  if (!t) return;

  const projectId = t.projectId;
  const closedPane = paneOfTab(tabId);
  const paneHadView = Boolean(closedPane?.view);
  const pendingOutput = ptyOutputBuffers.get(t.ptyId);
  if (pendingOutput?.timer) clearTimeout(pendingOutput.timer);
  ptyOutputBuffers.delete(t.ptyId);
  if (t.scrollRafId != null) cancelAnimationFrame(t.scrollRafId);
  void t.launch.close();
  t.termEl.remove();
  t.tabElement.remove();
dispatch('agent_session_unbound', { tabId });
     tabs.delete(tabId);
     forgetAgentState(tabId);
     dispatch('terminal_clear_attention', { tabId });
    detachTabFromPanes(tabId);
  quickSendStates.delete(tabId);

  if (activeTabId === tabId && paneHadView) {
    const viewPane = panes.find((pane) => pane.view);
    if (viewPane) {
      activePaneId = viewPane.id;
      activeMainView = viewPane.view.type === 'file' ? 'file' : viewPane.view.type;
      activeSurface = viewPane.view.type === 'preview' ? 'preview' : 'editor';
      commitAttention({
        activeTerminalTabId: null,
        activeFilePath: viewPane.view.path || null,
        isPreview: viewPane.view.type === 'preview',
      });
      mainSurface.dataset.surface = viewPane.view.type;
      updatePaneFocusClasses();
    } else {
      commitAttention({ activeTerminalTabId: null });
    }
    updateSendTarget();
    saveCurrentEditorState();
    saveLayout();
    return;
  }

  if (activeTabId === tabId) {
    // Prefer the next tab in the SAME pane so focus doesn't jump across
    // panes as a side effect of closing. Fall back to project-wide order.
    let nextId = null;
    if (closedPane) {
      for (const tid of closedPane.tabIds) {
        const td = tabs.get(tid);
        if (td && td.projectId === projectId && !paneOfTab(tid)?.view) { nextId = tid; break; }
      }
    }
    if (nextId === null) {
      for (const [tid, td] of tabs) {
        if (td.projectId === projectId && !paneOfTab(tid)?.view) { nextId = tid; break; }
      }
    }
    if (nextId !== null) {
      switchTab(nextId);
    } else {
      const viewPane = panes.find((pane) => pane.view);
      if (viewPane) {
        activePaneId = viewPane.id;
        activeMainView = viewPane.view.type === 'file' ? 'file' : viewPane.view.type;
        activeSurface = viewPane.view.type === 'preview' ? 'preview' : 'editor';
        commitAttention({
          activeTerminalTabId: null,
          activeFilePath: viewPane.view.path || null,
          isPreview: viewPane.view.type === 'preview',
        });
        mainSurface.dataset.surface = viewPane.view.type;
        updatePaneFocusClasses();
      } else {
        projectActiveTab.delete(projectId);
        commitAttention({ activeTerminalTabId: null });
        activateMainTab(null);
        showMainSurface('terminal');
      }
      updateSendTarget();
    }
  }
  saveCurrentEditorState();
  saveLayout();
}

function updateTabStatus(tabId) {
  const t = tabs.get(tabId);
  if (!t) return;
  const attention = getTabAttention(tabId);
  const statusEl = t.tabElement.querySelector('.tab-status');
  if (statusEl) {
    const status = attention?.kind === 'turn_failed'
      ? 'failed'
      : attention?.waiting
        ? 'waiting'
        : attention?.unread
          ? 'notified'
          : 'idle';
    statusEl.className = `tab-status ${status}`;
    statusEl.title = attention?.waiting
      ? attention.reason === 'approval' ? 'Agent is waiting for approval' : 'Agent is waiting for input'
      : attention?.kind === 'turn_failed'
        ? 'Agent failed'
      : attention?.unread
        ? 'Agent finished'
        : '';
  }
}

function updateProjectStatus(projectId) {
  if (!projectId) return;
  const summary = getTerminalAttentionSummary()[projectId] || { waiting: 0, unread: 0, failed: 0 };
  const items = projectList.querySelectorAll('.project-item');
  for (const item of items) {
    if (item.dataset.projectId === projectId) {
      const statusEl = item.querySelector('.project-status');
      if (statusEl) {
        statusEl.className = 'project-status ' + (summary.failed > 0 ? 'failed' : summary.waiting > 0 ? 'waiting' : summary.unread > 0 ? 'notified' : 'idle');
        statusEl.title = summary.failed > 0
          ? `${summary.failed} failed agent notification${summary.failed === 1 ? '' : 's'}`
          : summary.waiting > 0
          ? `${summary.waiting} agent${summary.waiting === 1 ? '' : 's'} waiting for input`
          : summary.unread > 0
            ? `${summary.unread} completed agent notification${summary.unread === 1 ? '' : 's'}`
            : '';
      }
      return;
    }
  }
}

// ============================================================
// New terminal button (dropdown to select terminal type)
// ============================================================

const newTabMenu = document.getElementById('new-tab-menu');
const PANE_LAYOUT_ITEMS = [
  { mode: 'single', label: 'Single' },
  { mode: 'row', label: 'Split right' },
  { mode: 'column', label: 'Split down' },
  { mode: 'grid', label: '2 × 2 grid' },
  { mode: 't', label: 'T-shape' },
];

function updatePaneLayoutUi() {
  if (paneLayoutLabel) paneLayoutLabel.textContent = PANE_LAYOUT_LABELS[paneLayoutMode] || 'Single';
  layoutMenu?.querySelectorAll('[data-layout-mode]').forEach((item) => {
    item.setAttribute('aria-current', item.dataset.layoutMode === paneLayoutMode ? 'true' : 'false');
  });
}

function buildPaneLayoutMenu() {
  layoutMenu.innerHTML = '';
  PANE_LAYOUT_ITEMS.forEach(({ mode, label }) => {
    const item = document.createElement('div');
    item.className = 'dropdown-item';
    item.dataset.layoutMode = mode;
    item.textContent = label;
    item.addEventListener('click', (event) => {
      event.stopPropagation();
      layoutMenu.classList.add('hidden');
      paneLayoutBtn.setAttribute('aria-expanded', 'false');
      setPaneLayoutMode(mode);
    });
    layoutMenu.appendChild(item);
  });
  updatePaneLayoutUi();
}

paneLayoutBtn.addEventListener('click', (event) => {
  event.stopPropagation();
  const opening = layoutMenu.classList.contains('hidden');
  if (opening) {
    const rect = paneLayoutBtn.getBoundingClientRect();
    layoutMenu.style.left = `${rect.left}px`;
    layoutMenu.style.top = `${rect.bottom}px`;
  }
  layoutMenu.classList.toggle('hidden', !opening);
  paneLayoutBtn.setAttribute('aria-expanded', opening ? 'true' : 'false');
});

buildPaneLayoutMenu();

document.getElementById('split-pane-btn').addEventListener('click', () => {
  dispatch('pane_split', {});
});
// Right-click the split button closes the focused pane (pane_close UI entry).
document.getElementById('split-pane-btn').addEventListener('contextmenu', (e) => {
  e.preventDefault();
  dispatch('pane_close', {});
});

newTabBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  if (newTabMenu.classList.contains('hidden')) {
    const rect = newTabBtn.getBoundingClientRect();
    const menuWidth = 140;
    let left = rect.left;
    if (left + menuWidth > window.innerWidth) {
      left = window.innerWidth - menuWidth - 4;
    }
    newTabMenu.style.left = left + 'px';
    newTabMenu.style.top = rect.bottom + 'px';
    newTabMenu.classList.remove('hidden');
  } else {
    newTabMenu.classList.add('hidden');
  }
});

// Populate menu items (only installed commands)
async function buildTerminalMenu() {
  const availability = await window.api.commandCheck(COMMANDS);
  newTabMenu.innerHTML = '';
  COMMANDS.forEach((cmd) => {
    if (availability[cmd] === false) return;
    const item = document.createElement('div');
    item.className = 'dropdown-item';
    item.textContent = TERMINAL_LABELS[cmd] || cmd;
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      newTabMenu.classList.add('hidden');
      const p = projects.get(activeProjectId);
      const cwd = p ? p.path : undefined;
      dispatch('create_terminal', { command: cmd, cwd, projectId: activeProjectId, resumePrompt: true });
    });
    newTabMenu.appendChild(item);
  });
  const browserItem = document.createElement('div');
  browserItem.className = 'dropdown-item dropdown-item-browser';
  browserItem.textContent = 'Open localhost…';
  browserItem.addEventListener('click', async (event) => {
    event.stopPropagation();
    newTabMenu.classList.add('hidden');
    const url = await showPrompt('Open Local URL', 'localhost URL:', 'http://localhost:3000');
    if (url) dispatch('open_browser', { url });
  });
  newTabMenu.appendChild(browserItem);
}
buildTerminalMenu();

// Close menu when clicking outside
document.addEventListener('click', () => {
  newTabMenu.classList.add('hidden');
  layoutMenu.classList.add('hidden');
  paneLayoutBtn.setAttribute('aria-expanded', 'false');
});

// ============================================================
// メニューのバックドロップ
// document の click だけでは <webview>（プレビュー）上のクリックを
// 拾えない。ゲスト側のイベントはホストに伝播しないため、開いている
// 間だけ全面を覆ってそこで受ける。
// <webview> は WebContentsView と違い z-index が効くので前面に出せる。
// ============================================================

const menuBackdrop = document.getElementById('menu-backdrop');
const overlayMenus = [contextMenu, tabContextMenu, newTabMenu, previewContextMenu, layoutMenu];

function closeOverlayMenus() {
  hideContextMenu();
  hideTabContextMenu();
  newTabMenu.classList.add('hidden');
  previewContextMenu.classList.add('hidden');
  layoutMenu.classList.add('hidden');
  paneLayoutBtn.setAttribute('aria-expanded', 'false');
}

function syncMenuBackdrop() {
  const anyOpen = overlayMenus.some((menu) => !menu.classList.contains('hidden'));
  menuBackdrop.classList.toggle('hidden', !anyOpen);
}

// 呼び出し側が classList を直接触っている箇所が多いので、表示状態を
// 監視して同期する（呼び忘れによる同期漏れが起きない）
const menuBackdropObserver = new MutationObserver(syncMenuBackdrop);
for (const menu of overlayMenus) {
  menuBackdropObserver.observe(menu, { attributes: true, attributeFilter: ['class'] });
}

menuBackdrop.addEventListener('mousedown', (e) => {
  e.preventDefault();
  closeOverlayMenus();
});
menuBackdrop.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  closeOverlayMenus();
});
// <webview> は別プロセスのため、backdrop の z-index が効かず、
// webview 上のクリックが renderer に届かない。webview がフォーカスを
// 取った瞬間にメニューを閉じる。
previewWebview.addEventListener('focus', closeOverlayMenus);
window.addEventListener('blur', closeOverlayMenus);

// ============================================================
// Phase 5 S0: Global keybinding handler
// ============================================================
//
// All keyboard shortcuts are centralized through the keybinding registry
// (src/keybindings/registry.js). The registry uses `when` clauses to
// determine which binding applies based on the current focus context.
// Individual addEventListener('keydown') handlers for shortcuts have been
// migrated here. Text input behavior (Tab indentation, Enter in modals)
// remains in their respective element listeners.

// Validate the binding table at startup. Throws if conflicts are found.
validateBindings(ACTIVE_BINDINGS);

function getFocusContext() {
  const ae = document.activeElement;
  let ctx;
  if (ae === findInput) {
    // The find bar belongs to whichever surface opened it.
    ctx = new Set([findMode === 'preview' ? 'previewFocus' : findMode === 'scratch' ? 'scratchFocus' : 'editorFocus']);
  } else if (scratchEditorMount.contains(ae)) {
    ctx = new Set(['scratchFocus']);
  } else if (ae && fileEditorMount.contains(ae)) {
    ctx = new Set(['editorFocus']);
  // treeFilterFocus: filter input is focused. Slash binding (treeFocus)
  // won't fire, so / can be typed. Escape binding (treeFocus || treeFilterFocus)
  // will fire, so Escape clears the filter.
  } else if (ae === treeFilterInput) {
    ctx = new Set(['treeFilterFocus']);
  } else if (ae?.closest('#file-tree')) {
    ctx = new Set(['treeFocus']);
  } else if (ae === searchInput || ae?.closest('#search-pane')) {
    ctx = new Set(['searchFocus']);
  } else if (ae?.closest('#attention-pane')) {
    // The Inbox has no input, so it gets no focus context of its own. Without
    // this it would fall through to the activeMainView branch and report a
    // terminal context while the human is looking at the list.
    ctx = new Set(['attentionFocus']);
  } else if (ae?.closest('#sessions-pane')) {
    ctx = new Set(['sessionsFocus']);
  // When a terminal tab is active, treat as terminalFocus even if focus
  // is on <body> (e.g. after closing a modal). This ensures Ctrl+B
  // (!terminalFocus) correctly defers to the shell's tmux prefix.
  } else if (activeMainView === 'terminal') {
    ctx = new Set(['terminalFocus']);
  } else if (activeMainView === 'preview') {
    ctx = new Set(['previewFocus']);
  } else if (activeMainView === 'file') {
    ctx = new Set(['editorFocus']);
  } else {
    ctx = new Set();
  }
  // S3: findOpen is a state context — it coexists with any focus context
  // so Escape reaches find_close regardless of what has focus while the
  // bar is open.
  if (findOpen) ctx.add('findOpen');
  return ctx;
}

function isPasteShortcut(e) {
  if (String(e.key).toLowerCase() !== 'v' || e.shiftKey || e.altKey) return false;
  return IS_MAC ? (e.metaKey && !e.ctrlKey) : (e.ctrlKey && !e.metaKey);
}

document.addEventListener('keydown', (e) => {
  // Ctrl+V (Cmd+V on macOS) is handled by a dedicated listener below
  // (clipboard image paste). It must NOT be preventDefault'd so native paste
  // still works in terminals and textareas. The keybinding registry
  // deliberately omits it.
  if (isPasteShortcut(e)) return;

  // Don't intercept when typing in input fields that aren't part of the
  // main editing surfaces (project name input, prompt modal, etc).
  // Those have their own keydown handlers.
  const ae = document.activeElement;
  if (ae && ae.tagName === 'INPUT' && ae !== treeFilterInput && ae !== searchInput && ae !== findInput) {
    // Allow global bindings (Ctrl+Shift+F) even in inputs.
    const key = keyToString(e);
    const isGlobal = ACTIVE_BINDINGS.some(b => b.key === key && (b.when === null || b.when === undefined || b.when === ''));
    if (!isGlobal) return;
  }

  const ctx = getFocusContext();
  const binding = matchBinding(e, ctx, ACTIVE_BINDINGS);
  if (binding) {
    e.preventDefault();
    e.stopPropagation();
    dispatch(binding.command, binding.args || {});
  }
});

// ============================================================
// Clipboard paste (Ctrl+V / Cmd+V) -> save screenshot -> append path to scratch
// ============================================================
// Not in the keybinding registry because it must NOT preventDefault —
// native paste must still work in terminals and textareas. This listener
// only acts when there's an image in the clipboard; text paste falls
// through to the browser's default behavior.
document.addEventListener('keydown', (e) => {
  if (isPasteShortcut(e)) {
    // Only handle image paste when a terminal or scratch editor is focused.
    // In modals, project name inputs, etc., native paste should work freely.
    const ctx = getFocusContext();
    if (ctx.has('terminalFocus') || ctx.has('scratchFocus') || ctx.has('editorFocus')) {
      dispatch('terminal_paste_image');
    }
  }
});

// ============================================================
// Resize handling
// ============================================================

let resizeTimeout;
function handleResize() {
  clearTimeout(resizeTimeout);
  resizeTimeout = setTimeout(() => {
    // Trim first: a pane can collapse to zero width during the drag, and
    // its terminal must give up its context before the fit loop runs.
    syncWebglRenderers();
    // B1: fit every visible terminal, not just the globally active one ?
    // each visible pane has its own live xterm instance.
    tabs.forEach((t) => {
      if (t.termEl.style.display === 'none') return;
      const shouldFollow = t.pinnedToBottom;
      resizeTerminalToContainer(t);
      t.pinnedToBottom = shouldFollow;
    });
  }, 50);
}
window.addEventListener('resize', handleResize);
const resizeObserver = new ResizeObserver(handleResize);
resizeObserver.observe(terminalContainer);

// ============================================================
// Memory display
// ============================================================

async function updateMemory() {
  const mem = await window.api.memGet();
  statusSystem.textContent = `${mem.workingSetMB} MB  |  ${mem.ptyCount} PTY`;
}
setInterval(updateMemory, 2000);
updateMemory();
setInterval(updateStatusBar, 500);

// ============================================================
// L4: Stacked Projects / File Tree collapse & restore
// ============================================================

const sidebar = document.getElementById('sidebar');
const fileTreePane = document.getElementById('file-tree-pane');

let sidebarCollapsed = false;
let fileTreeCollapsed = false;
let savedNavigationWidth = 280;
let savedSidebarHeight = 220;

function applyCollapseState() {
  const bothWereCollapsed = sidebar.classList.contains('collapsed') && fileTreePane.classList.contains('collapsed');
  savedNavigationWidth = captureExpandedPaneWidth({
    isCollapsed: bothWereCollapsed,
    measuredWidth: navigationPane.offsetWidth,
    savedWidth: savedNavigationWidth,
  });
  savedSidebarHeight = captureExpandedPaneWidth({
    isCollapsed: sidebar.classList.contains('collapsed') || fileTreePane.classList.contains('collapsed'),
    measuredWidth: sidebar.offsetHeight,
    savedWidth: savedSidebarHeight,
  });

  const bothCollapsed = sidebarCollapsed && fileTreeCollapsed;
  // 両方畳んだときは復元バーの中身に合わせる。固定幅を与えると
  // ラベル付きボタンが押し潰されて崩れる。
  navigationPane.classList.toggle('all-collapsed', bothCollapsed);
  navigationPane.style.width = bothCollapsed ? '' : savedNavigationWidth + 'px';
  vsplitter2.classList.toggle('hidden', bothCollapsed);

  if (sidebarCollapsed) {
    sidebar.classList.add('collapsed');
    sidebarRestoreBar.classList.remove('hidden');
  } else {
    sidebar.classList.remove('collapsed');
    sidebarRestoreBar.classList.add('hidden');
    if (fileTreeCollapsed) {
      sidebar.style.height = 'auto';
      sidebar.style.flexBasis = 'auto';
      sidebar.style.flexGrow = '1';
    } else {
      sidebar.style.height = savedSidebarHeight + 'px';
      sidebar.style.flexBasis = savedSidebarHeight + 'px';
      sidebar.style.flexGrow = '0';
    }
  }

  if (fileTreeCollapsed) {
    fileTreePane.classList.add('collapsed');
    fileTreeRestoreBar.classList.remove('hidden');
  } else {
    fileTreePane.classList.remove('collapsed');
    fileTreeRestoreBar.classList.add('hidden');
  }
  vsplitter1.classList.toggle('hidden', sidebarCollapsed || fileTreeCollapsed);
  handleResize();
  saveCollapseState();
}

function saveCollapseState() {
  try {
    localStorage.setItem('pm-collapse', JSON.stringify({
      sidebarCollapsed, fileTreeCollapsed,
      navigationWidth: savedNavigationWidth,
      sidebarHeight: savedSidebarHeight,
    }));
  } catch {}
}

function loadCollapseState() {
  try {
    const data = JSON.parse(localStorage.getItem('pm-collapse') || '{}');
    if (data.sidebarCollapsed !== undefined) sidebarCollapsed = data.sidebarCollapsed;
    if (data.fileTreeCollapsed !== undefined) fileTreeCollapsed = data.fileTreeCollapsed;
    savedNavigationWidth = data.navigationWidth || data.fileTreeWidth || savedNavigationWidth;
    savedSidebarHeight = data.sidebarHeight || data.sidebarWidth || savedSidebarHeight;
  } catch {}
  applyCollapseState();
}

sidebarCollapseBtn.addEventListener('click', () => {
  sidebarCollapsed = true;
  applyCollapseState();
});

treeCollapseBtn.addEventListener('click', () => {
  fileTreeCollapsed = true;
  applyCollapseState();
});

sidebarRestoreBtn.addEventListener('click', () => {
  sidebarCollapsed = false;
  applyCollapseState();
});

fileTreeRestoreBtn.addEventListener('click', () => {
  fileTreeCollapsed = false;
  applyCollapseState();
});

function toggleBothColumns() {
  const bothCollapsed = sidebarCollapsed && fileTreeCollapsed;
  if (bothCollapsed) {
    sidebarCollapsed = false;
    fileTreeCollapsed = false;
  } else {
    sidebarCollapsed = true;
    fileTreeCollapsed = true;
  }
  applyCollapseState();
}

loadCollapseState();

// ============================================================
// A3: Drag & Drop (from OS Explorer and app-internal)
// ============================================================

// Drop targets: preview pane, main pane (editor), scratch, terminal
// Rules:
//   preview / main-pane → open file read-only in preview
//   scratch (editor-textarea) → append absolute path
//   terminal → insert path (no Enter)
//   file-tree → nothing

function hasFileDrop(dataTransfer) {
  const types = Array.from(dataTransfer?.types || []);
  return types.includes('Files') || types.includes(INTERNAL_FILE_MIME);
}

function getDroppedFilePaths(e) {
  const paths = [];
  if (e.dataTransfer?.files) {
    for (const file of e.dataTransfer.files) {
      try {
        const filePath = window.api.getPathForFile(file);
        if (filePath) paths.push(filePath);
      } catch {}
    }
  }
  const internalPath = e.dataTransfer?.getData(INTERNAL_FILE_MIME);
  if (internalPath) paths.push(internalPath);
  return [...new Set(paths)];
}

// Preview pane: open file in preview
previewPane.addEventListener('dragover', (e) => {
  if (hasFileDrop(e.dataTransfer)) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }
});
previewPane.addEventListener('drop', (e) => {
  e.preventDefault();
  e.stopPropagation();
  const paths = getDroppedFilePaths(e);
  for (const p of paths) {
    const name = p.split(/[\\/]/).pop();
    dispatch('open_preview', { path: p, name });
  }
});

// Main pane: open file in preview (same as preview for now)
const mainPane = document.getElementById('main-pane');
mainPane.addEventListener('dragover', (e) => {
  if (hasFileDrop(e.dataTransfer)) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }
});
mainPane.addEventListener('drop', (e) => {
  // Don't intercept if dropping on the editor or terminal (they have their own handlers)
  if (scratchEditorMount.contains(e.target) || fileEditorMount.contains(e.target) || e.target.closest('#terminal-container')) return;
  e.preventDefault();
  const paths = getDroppedFilePaths(e);
  for (const p of paths) {
    const name = p.split(/[\\/]/).pop();
    dispatch('open_preview', { path: p, name });
  }
});

// Scratch (editor textarea): append path
scratchEditorMount.addEventListener('dragover', (e) => {
  if (hasFileDrop(e.dataTransfer)) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }
});
scratchEditorMount.addEventListener('drop', (e) => {
  e.preventDefault();
  const paths = getDroppedFilePaths(e);
  if (paths.length > 0) {
    dispatch('append_to_scratch', { text: paths.join('\n') });
    scratchView.focus();
  }
});

// Terminal container: insert path (no Enter)
terminalContainer.addEventListener('dragover', (e) => {
  if (hasFileDrop(e.dataTransfer) && e.target?.closest?.('.terminal-instance')) {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  }
});
terminalContainer.addEventListener('drop', (e) => {
  const target = resolveTerminalDropTarget(e.target, panes, tabs);
  if (!target) return;
  e.preventDefault();
  e.stopPropagation();
  const paths = getDroppedFilePaths(e);
  if (paths.length === 0) return;
  if (target.terminal.launchState !== 'running') {
    showToast({ key: 'terminal-drop-not-ready', message: 'Wait for the terminal to start before dropping files.' });
    return;
  }
  switchTab(target.tabId, { focus: false });
  const quotedPaths = paths.map((filePath) => quotePathForCommand(filePath, target.terminal.command));
  target.terminal.terminal?.paste(quotedPaths.join(' '));
  clearTerminalWaitingForUserInput(target.tabId);
  target.terminal.terminal?.focus();
});

// File tree is explicitly a no-op drop target. Prevent Chromium's default file
// navigation so dropping a file here cannot replace the application document.
fileTree.addEventListener('dragover', (e) => {
  if (hasFileDrop(e.dataTransfer)) {
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = 'none';
  }
});
fileTree.addEventListener('drop', (e) => {
  if (hasFileDrop(e.dataTransfer)) {
    e.preventDefault();
    e.stopPropagation();
  }
});

// Prevent an unhandled OS file drop from navigating the BrowserWindow away
// from index.html.
document.addEventListener('dragover', (e) => {
  if (hasFileDrop(e.dataTransfer)) e.preventDefault();
});
document.addEventListener('drop', (e) => {
  if (hasFileDrop(e.dataTransfer)) e.preventDefault();
});

// ============================================================
// Layout save/load
// ============================================================

async function saveLayout() {
  if (suppressLayoutSave) return;
  // B1: persist pane structure per project INCLUDING tab membership.
  // Members are stored as indices into the saved `tabs` array (stable
  // across restarts — tabIds are regenerated on startup).
const tabsOut = Array.from(tabs.values()).map(t => {
    return {
      command: t.command,
      label: t.label,
      cwd: t.cwd,
      projectId: t.projectId,
      // Per-tab agent session id. Preferred over the localStorage
      // project+command index at restore, because that index only ever held
      // ONE session per pair \u2014 two tabs of the same agent in one project
      // collided onto the same id. Devin's cloud id stays separate so
      // `devin -r` + silent re-bind keeps working.
      ...(t.resumeSessionId ? { resumeSessionId: t.resumeSessionId } : {}),
      // Keep the optional cloud-monitor binding even before the tab starts.
      ...(t.devinSessionId ? { devinSessionId: t.devinSessionId } : {}),
    };
  });
  const tabIndex = new Map();
  Array.from(tabs.values()).forEach((t, i) => tabIndex.set(t.id, i));

  const nonTerminalTabs = [];
  const serializePanes = (dir, arr, act, projectId, fileMap = new Map(), layoutMode = 'single', trackSizes = gridTrackSizes) => ({
    direction: dir === 'column' ? 'column' : 'row',
    layoutMode: normalizePaneLayoutMode(layoutMode, arr.length > 1 ? dir : 'single'),
    gridTrackSizes: trackSizes && Array.isArray(trackSizes.cols) && Array.isArray(trackSizes.rows)
      ? { cols: [...trackSizes.cols], rows: [...trackSizes.rows] }
      : { cols: [0.5, 0.5], rows: [0.5, 0.5] },
    activeIndex: Math.max(0, arr.findIndex((p) => p.id === act)),
    panes: arr.map((p, paneIndex) => {
      const nonTerminalMembers = [];
      fileMap.forEach((file) => {
        if (file.isScratch || file.paneId !== p.id) return;
        nonTerminalMembers.push(nonTerminalTabs.length);
        nonTerminalTabs.push({
          type: 'file',
          projectId,
          paneIndex,
          path: file.path,
          name: file.name,
        });
      });
      previewFiles.forEach((file) => {
        if (file.projectId !== projectId || file.paneId !== p.id) return;
        nonTerminalMembers.push(nonTerminalTabs.length);
        nonTerminalTabs.push({
          type: 'preview',
          projectId,
          paneIndex,
          path: file.path,
          previewPath: file.previewPath,
          name: file.name,
        });
      });
      if (searchTabEl && projectId === activeEditorProjectId && searchTabEl._paneId === p.id) {
        nonTerminalMembers.push(nonTerminalTabs.length);
        nonTerminalTabs.push({ type: 'search', projectId, paneIndex });
      }
      if (attentionTabEl && projectId === activeEditorProjectId && attentionTabEl._paneId === p.id) {
        nonTerminalMembers.push(nonTerminalTabs.length);
        nonTerminalTabs.push({ type: 'attention', projectId, paneIndex });
      }
      if (sessionsTabEl && projectId === activeEditorProjectId && sessionsTabEl._paneId === p.id) {
        nonTerminalMembers.push(nonTerminalTabs.length);
        nonTerminalTabs.push({ type: 'sessions', projectId, paneIndex });
      }
      return {
        size: p.size || 0,
        slot: p.slot ?? null,
        members: p.tabIds.map((id) => tabIndex.get(id)).filter((i) => i !== undefined),
        nonTerminalMembers,
        active: p.activeTabId !== null && tabIndex.has(p.activeTabId) ? tabIndex.get(p.activeTabId) : null,
        view: p.view && p.view.type !== 'terminal' ? { type: p.view.type, path: p.view.path || null, ...(p.view.type === 'preview' && p.view.path ? { sourcePath: previewFiles.get(p.view.path)?.path || p.view.sourcePath || null } : {}) } : null,
      };
    }),
  });

  const paneLayouts = {};
  if (activeEditorProjectId && panes.length > 0) {
    paneLayouts[activeEditorProjectId] = serializePanes(paneDirection, panes, activePaneId, activeEditorProjectId, openFiles, paneLayoutMode, gridTrackSizes);
  }
  projectEditorStates.forEach((st, pid) => {
    if (pid !== activeEditorProjectId && Array.isArray(st.panes) && st.panes.length > 0) {
      paneLayouts[pid] = serializePanes(st.paneDirection === 'column' ? 'column' : 'row', st.panes, st.activePaneId, pid, st.openFiles, st.paneLayoutMode, st.gridTrackSizes);
    }
  });
  projectPaneSkeletons.forEach((sk, pid) => {
    if (sk.panes.length > 0) {
      paneLayouts[pid] = serializePanes('row', sk.panes, sk.activePaneId, pid, new Map(), sk.layoutMode, sk.gridTrackSizes);
    }
  });

  const layout = {
    activeProjectId,
    tabs: tabsOut,
    terminalSendModes,
    pushFocusEnabled: pushFocusCheckbox.checked,
    paneLayouts,
    nonTerminalTabs,
  };
  try {
    await window.api.layoutSave(layout);
  } catch (error) {
    console.error('[layout] Failed to save layout:', error);
  }
}

async function loadLayout() {
  const layout = await window.api.layoutLoad();
  if (!layout) return;
  suppressLayoutSave = true;
  restoringTerminals = true;
  try {
    // ユーザー設定で既知のツールの送信方式を上書き（未指定はデフォルトを使う）
    if (layout.terminalSendModes && typeof layout.terminalSendModes === 'object') {
      terminalSendModes = { ...DEFAULT_TERMINAL_SEND_MODES, ...layout.terminalSendModes };
    }
    if (typeof layout.pushFocusEnabled === 'boolean') {
      pushFocusCheckbox.checked = layout.pushFocusEnabled;
    }
    // B1: pane skeletons from the previous session.
    savedPaneLayouts = (layout.paneLayouts && typeof layout.paneLayouts === 'object')
      ? layout.paneLayouts
      : {};
    savedNonTerminalTabs = Array.isArray(layout.nonTerminalTabs) ? layout.nonTerminalTabs : [];
    const layoutProjectId = projects.has(layout.activeProjectId)
      ? layout.activeProjectId
      : layout.tabs?.find((tab) => projects.has(tab.projectId))?.projectId
        || projects.keys().next().value
        || null;
    if (layoutProjectId) {
      await dispatch('select_project', { projectId: layoutProjectId });
    }
    const idMap = [];
    if (layout.tabs && layout.tabs.length > 0) {
      for (const tab of layout.tabs) {
        try {
          idMap.push(await createTerminal(tab.command, tab.cwd || projects.get(tab.projectId)?.path, tab.projectId,
            tab.label, tab.resumeSessionId, { deferStart: true, restored: true, devinSessionId: tab.devinSessionId }));
        } catch (error) {
          console.error('[layout] Failed to restore terminal tab:', error);
          idMap.push(null);
        }
      }
    }
    await applySavedPaneLayouts(layoutProjectId, idMap);
    if (activeProjectId) {
      showProjectTabs(activeProjectId);
    }
  } finally {
    suppressLayoutSave = false;
    restoringTerminals = false;
    requestVisibleTerminalStarts();
    await saveLayout();
  }
}

// B1: rebuild pane structures from the previous session using the saved
// membership (old tab indices mapped to the freshly created tabIds). Panes
// are rebuilt from scratch — never appended to startup defaults.
async function applySavedPaneLayouts(activePid, idMap) {
  for (const [pid, saved] of Object.entries(savedPaneLayouts)) {
    if (!saved || !Array.isArray(saved.panes) || saved.panes.length < 1) continue;
    const mapMember = (oldIdx) => {
      const id = idMap[oldIdx];
      return id !== undefined && tabs.has(id) ? id : null;
    };
    const build = () => saved.panes.map((sp) => {
      const members = (sp.members || []).map(mapMember).filter((id) => id !== null);
      let act = sp.active !== null && sp.active !== undefined ? mapMember(sp.active) : null;
      if (act === null) act = members.length > 0 ? members[members.length - 1] : null;
      const sv = sp.view && typeof sp.view === 'object' ? sp.view : null;
      return {
        id: nextPaneId++,
        tabIds: members,
        activeTabId: act,
        size: Number(sp.size) || 0,
        slot: Number.isInteger(sp.slot) ? sp.slot : null,
        view: sv && sv.type !== 'terminal'
          ? { type: sv.type, path: sv.path || null, ...(sv.sourcePath ? { sourcePath: sv.sourcePath } : {}) }
          : null,
      };
    });
    const savedLayoutMode = normalizePaneLayoutMode(
      saved.layoutMode,
      saved.panes.length > 1 ? saved.direction : 'single',
    );
    if (pid === activePid) {
     paneLayoutMode = savedLayoutMode;
     paneDirection = savedLayoutMode === 'grid' ? 'row' : saved.direction === 'column' ? 'column' : 'row';
     if (saved.gridTrackSizes && Array.isArray(saved.gridTrackSizes.cols) && Array.isArray(saved.gridTrackSizes.rows)) {
       gridTrackSizes = { cols: [...saved.gridTrackSizes.cols], rows: [...saved.gridTrackSizes.rows] };
     }
      panes = build();
    if (paneLayoutMode === 'grid' || paneLayoutMode === 't') {
      const targetCount = paneLayoutMode === 'grid' ? MAX_PANES : 3;
      while (panes.length < targetCount) panes.push(createEmptyPane(panes.length));
      normalizePaneSlots();
    }
    activePaneId = panes[Math.min(Number(saved.activeIndex) || 0, panes.length - 1)].id;
      renderPanes();
      for (const pane of panes) {
        const view = pane.view;
        if (!view) continue;
        if (view.type === 'file' && view.path) {
          await openFileInEditor(view.path, view.path.split(/[\\/]/).pop(), {
            activate: false,
            paneId: pane.id,
          });
          if (!openFiles.has(view.path)) pane.view = null;
        } else if (view.type === 'preview' && view.path) {
          const prefix = `preview:${pid}:`;
          let sourcePath = view.sourcePath || null;
          if (!sourcePath && view.path.startsWith(prefix)) {
            sourcePath = view.path.slice(prefix.length);
            const agentMarker = sourcePath.lastIndexOf(':agent:');
            if (agentMarker >= 0) sourcePath = sourcePath.slice(0, agentMarker);
          }
          if (sourcePath) {
            await openFileInPreview(sourcePath, sourcePath.split(/[\\/]/).pop(), {
              projectId: pid,
              previewPath: view.path,
              activate: false,
              allowOs: false,
              paneId: pane.id,
            });
          }
          if (!previewFiles.has(view.path)) pane.view = null;
        } else if (view.type === 'search') {
          if (searchRestored) {
            pane.view = null;
          } else {
            if (searchTabEl) {
              insertTabIntoPane(searchTabEl, pane.id);
              searchTabEl._paneId = pane.id;
            } else {
              createSearchTab(pane.id);
            }
            searchRestored = true;
          }
        } else {
          pane.view = null;
        }
      }
      await restoreNonTerminalTabs(pid, panes);
      validatePaneViews();
      renderPanes();
    } else {
      const built = build();
       projectPaneSkeletons.set(pid, {
         layoutMode: savedLayoutMode,
         direction: savedLayoutMode === 'grid' ? 'row' : saved.direction === 'column' ? 'column' : 'row',
         gridTrackSizes: saved.gridTrackSizes && Array.isArray(saved.gridTrackSizes.cols) && Array.isArray(saved.gridTrackSizes.rows)
           ? { cols: [...saved.gridTrackSizes.cols], rows: [...saved.gridTrackSizes.rows] }
           : { cols: [0.5, 0.5], rows: [0.5, 0.5] },
         panes: built,
        activePaneId: built[Math.min(Number(saved.activeIndex) || 0, built.length - 1)]?.id ?? built[0]?.id,
      });
    }
  }
}

// ============================================================
// Navigation splitters (Projects / Files | main-pane)
// ============================================================

function makeVSplitter(splitterEl, leftEl, rightEl, minLeft, minRight, onResizeEnd) {
  let dragging = false;
  let startX = 0;
  let startWidth = 0;

  splitterEl.addEventListener('mousedown', (e) => {
    dragging = true;
    startX = e.clientX;
    startWidth = leftEl.offsetWidth;
    document.body.style.cursor = 'ew-resize';
    splitterEl.classList.add('dragging');
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    // A mouseup outside the window never reaches us — stop driving on
    // buttonless moves instead of resizing on mere hover.
    if (e.buttons !== undefined && (e.buttons & 1) === 0) {
      dragging = false;
      document.body.style.cursor = '';
      return;
    }
    const delta = e.clientX - startX;
    const newWidth = Math.max(minLeft, Math.min(startWidth + delta, window.innerWidth - minRight));
    leftEl.style.width = newWidth + 'px';
    // Flex containers honor flex-basis over width (pane items use
    // flex: 1 1 0%, so width alone never moves them). Mirror makeHSplitter.
    leftEl.style.flexBasis = newWidth + 'px';
    handleResize();
  });

  document.addEventListener('mouseup', () => {
    if (dragging) {
      dragging = false;
      document.body.style.cursor = '';
      if (onResizeEnd) onResizeEnd(leftEl.offsetWidth);
    }
    document.querySelectorAll('.pane-splitter.dragging').forEach((el) => {
      el.classList.remove('dragging');
    });
  });
}

function makeHSplitter(splitterEl, topEl, containerEl, minTop, minBottom, onResizeEnd) {
  let dragging = false;
  let startY = 0;
  let startHeight = 0;

  splitterEl.addEventListener('mousedown', (e) => {
    dragging = true;
    startY = e.clientY;
    startHeight = topEl.offsetHeight;
    document.body.style.cursor = 'ns-resize';
    splitterEl.classList.add('dragging');
    e.preventDefault();
  });

  document.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    // Same missed-mouseup guard as makeVSplitter.
    if (e.buttons !== undefined && (e.buttons & 1) === 0) {
      dragging = false;
      document.body.style.cursor = '';
      return;
    }
    const maxHeight = containerEl.clientHeight - minBottom - splitterEl.offsetHeight;
    const newHeight = Math.max(minTop, Math.min(startHeight + e.clientY - startY, maxHeight));
    topEl.style.height = newHeight + 'px';
    topEl.style.flexBasis = newHeight + 'px';
    handleResize();
  });

  document.addEventListener('mouseup', () => {
    if (!dragging) return;
    dragging = false;
    document.body.style.cursor = '';
    if (onResizeEnd) onResizeEnd(topEl.offsetHeight);
  });
}

makeHSplitter(vsplitter1, sidebar, navigationPane, 100, 120, (height) => {
  savedSidebarHeight = height;
  saveCollapseState();
});
makeVSplitter(vsplitter2, navigationPane, document.getElementById('main-pane'), 180, 300, (width) => {
  savedNavigationWidth = width;
  saveCollapseState();
});

// ============================================================
// Status bar
// ============================================================

function updateStatusBar() {
  const p = projects.get(activeProjectId);
  statusLeft.textContent = p ? p.name : 'No project selected';

  const parts = [];
  if (activeMainView === 'terminal' && activeTabId !== null) {
    const t = tabs.get(activeTabId);
    if (t) parts.push(t.command.replace('.exe', ''));
  } else if (activeMainView === 'file' && activeMainFilePath) {
    const f = openFiles.get(activeMainFilePath);
    if (f) parts.push(f.name + (f.content !== f.originalContent ? ' *' : ''));
  } else if (activeMainView === 'preview' && activePreviewPath) {
    const preview = previewFiles.get(activePreviewPath);
    if (preview) parts.push(preview.name);
  }
  statusRight.textContent = parts.join('  |  ');
}

// ============================================================
// Command handlers (Phase 1)
// ============================================================

// State-affecting UI operations enter through these handlers. The handlers
// delegate to the existing domain functions, which keep the focus store in
// sync for get_focus.

// select_project: switch active project
register('select_project', ({ projectId }) => {
  return selectProject(projectId);
});

register('remove_project', ({ projectId }) => {
  return removeProject(projectId);
});

// open_file: open a file in the editor
register('open_file', ({ path, name }) => {
  return openFileInEditor(path, name);
});

// open_preview: open a file in preview mode
register('open_preview', ({ path, name }) => {
  return openFileInPreview(path, name);
});

register('open_browser', ({ url }) => {
  return openBrowserUrl(url);
});

// close_tab: close an editor tab
register('close_tab', ({ filePath }) => {
  closeEditorTab(filePath);
});

// switch_tab: switch to an editor tab
register('switch_tab', ({ filePath }) => {
  return switchEditorTab(filePath);
});

register('append_to_scratch', ({ text }) => {
  appendToScratch(text);
});

// A4: point at selected editor lines from the scratch composer.
register('insert_selection_to_scratch', () => {
  const f = openFiles.get(activeFilePath);
  if (!f || f.isScratch || f.isPreview) return;
  const selection = getSelectionLines(f.state);
  if (!selection) return;
  const project = projects.get(activeProjectId);
  let labelPath = f.path;
  if (project) {
    const normProject = project.path.replace(/\\/g, '/').replace(/\/$/, '');
    const normPath = f.path.replace(/\\/g, '/');
    if (normPath.startsWith(normProject + '/')) {
      labelPath = normPath.slice(normProject.length + 1);
    }
  }
  dispatch('append_to_scratch', { text: formatLineReference(labelPath, selection) });
  dispatch('focus_scratch');
});

register('update_editor_content', ({ filePath, content }) => {
  updateEditorContent(filePath || activeFilePath, content);
});

register('update_editor_selection', () => {
  updateEditorCursorState();
});

register('save_active_file', () => {
  return saveActiveFile();
});

register('undo_last_send', () => {
  undoLastSend();
});

// focus_terminal: switch to a terminal tab
register('focus_terminal', ({ tabId }) => {
  switchTab(tabId);
});

// Phase 8 B1: pane operations (not exposed to MCP — D11)
register('pane_split', ({ direction } = {}) => {
  return splitFocusedPane(direction);
});

register('pane_layout', ({ mode }) => {
  setPaneLayoutMode(mode);
});

register('pane_close', () => {
  closeFocusedPane();
});

register('focus_pane', ({ index }) => {
  focusPaneByIndex(index);
});

register('focus_pane_1', () => focusPaneByIndex(0));
register('focus_pane_2', () => focusPaneByIndex(1));
register('focus_pane_3', () => focusPaneByIndex(2));
register('focus_pane_4', () => focusPaneByIndex(3));

register('tab_move_to_pane', ({ tabId, filePath, paneIndex }) => {
  return moveTabToPane({ tabId, filePath }, paneIndex);
});

// ============================================================
// Phase 5 S0: Keybinding commands
// ============================================================

register('focus_scratch', () => {
  dispatch('switch_tab', { filePath: SCRATCH_PATH });
  scratchView.focus();
});

register('terminal_copy', () => {
  if (activeTabId === null) return;
  const t = tabs.get(activeTabId);
  if (!t) return;
  if (!t.terminal) return;
  const selection = t.terminal.getSelection();
  if (selection) {
    window.api.clipboardWriteText(selection);
    t.terminal.clearSelection();
  }
});

register('terminal_select_all', () => {
  if (activeTabId === null) return;
  const t = tabs.get(activeTabId);
  if (!t) return;
  t.terminal?.selectAll();
});

register('terminal_paste_image', async () => {
  if (activeTabId === null) return;
  const projectId = activeProjectId;
  const p = projects.get(projectId);
  if (!p) return;
  const filepath = await window.api.clipboardSaveImage(p.path);
  if (activeProjectId !== projectId) return;
  if (filepath) {
    dispatch('append_to_scratch', { text: filepath });
    showToast({ key: 'screenshot-saved', message: 'Screenshot saved', detail: filepath });
  }
});

register('close_overlay_menus', () => {
  closeOverlayMenus();
});

// Phase 5 S1/S2 stubs — implemented in S1/S2 sections.
register('tree_filter_focus', () => {
  if (treeFilterBar.classList.contains('hidden')) {
    treeFilterBar.classList.remove('hidden');
  }
  treeFilterInput.focus();
  treeFilterInput.select();
});

register('tree_filter_clear', () => {
  closeTreeFilter();
  // Reload the tree to show the full (unfiltered) view.
  const project = projects.get(activeProjectId);
  if (project) loadFileTree(project.path);
  fileTree.focus();
});

register('search_text_open', () => {
  openSearchTab();
});

register('attention_inbox_open', () => {
  openAttentionTab();
});

register('attention_open', ({ attentionId }) => {
  void openAttention(attentionId);
});

register('search_close', () => {
  invalidateSearch();
  searchInput.value = '';
  searchResults.innerHTML = '';
  searchStatus.textContent = '';
  closeSearchTab();
});

// ============================================================
// Session resume (previous-session restore on tab open)
// ============================================================
//
// Two independent records, because they answer different questions:
//
// 1. Per tab (tabs[].resumeSessionId, persisted into layout.json).
//    "Which session was THIS PTY running?" Restoring the layout replays
//    each tab onto its own session. This is the only path that survives a
//    restart even when no hook ever fired.
//
// 2. Per project+command (localStorage below).
//    "Which session did this project last run with this agent?" Used only
//    to offer a resume when the human opens a NEW terminal from the menu.
//    Two tabs of the same agent in one project share this key by design \u2014
//    the prompt is asking about a *new* tab, so last-writer-wins is correct
//    there. It was never a valid source for restoring existing tabs.
//
// Resume flags per agent live in src/main/resume-args.cjs (devin resumes
// its cloud session via `devin -r <id>`).

const LAST_SESSION_KEY = 'pm-last-agent-sessions';
// Devin cloud sessions resume via `devin -r <id>` like the local CLIs.
const RESUME_SUPPORTED = new Set(['claude', 'codex', 'opencode', 'devin']);

function loadLastSessions() {
  try {
    return JSON.parse(localStorage.getItem(LAST_SESSION_KEY)) || {};
  } catch {
    return {};
  }
}

function rememberAgentSession(projectId, command, sessionId) {
  if (!projectId || !command || !sessionId) return;
  try {
    const all = loadLastSessions();
    all[`${projectId}:${normalizeRendererCommand(command)}`] = { sessionId, endedAt: Date.now() };
    localStorage.setItem(LAST_SESSION_KEY, JSON.stringify(all));
  } catch {
    // Storage full / unavailable: resume tracking is best-effort.
  }
}

register('create_terminal', async ({ command, cwd, projectId, label, resumeSessionId, resumeSkip, resumePrompt } = {}) => {
  // A8: メニューからの呼び出し用デフォルト。
  // 新規タブのドロップダウンはインストール済みのツールだけを出すため、
  // ここで特定の AI CLI を決め打ちすると未インストール環境で必ず失敗する。
  const cmd = command || defaultShell();
  const commandKey = normalizeRendererCommand(cmd);
  const cwd_ = cwd || (projects.get(activeProjectId)?.path);
  const pid = projectId || activeProjectId;
  let effectiveResumeId = resumeSessionId || null;
  // Tracked session (hook/plugin reported it) wins over a CLI lookup.
  const trackedForRestore = loadLastSessions()[`${pid}:${commandKey}`]?.sessionId || null;
  if (!effectiveResumeId && trackedForRestore) {
    effectiveResumeId = trackedForRestore;
  }
  // Devin has no hook to report its session id later. For non-interactive
  // restores and unbound terminals, query the CLI index and reuse the newest
  // session deterministically instead of leaving the tab unresumable — but
  // only when the directory holds a single unambiguous session, so we never
  // silently attach to the wrong one.
  if (!effectiveResumeId && commandKey === 'devin' && cwd_) {
    try {
      const found = await window.api.devinLatestSession(cwd_);
      if (found?.ok && Array.isArray(found.all) && found.all.length === 1 && !found.ambiguous) {
        effectiveResumeId = found.all[0].id;
      }
    } catch {
      // CLI missing / timeout / IPC failure: fall through to fresh.
    }
  }
  // The prompt fires only for explicit menu-created terminals — layout
  // restore must reopen tabs silently. The File menu checkbox
  // (Auto-Resume Previous Sessions) switches between ask and auto modes.
  if (resumePrompt && !effectiveResumeId && !resumeSkip && RESUME_SUPPORTED.has(commandKey)) {
    let mode = 'ask';
    try {
      mode = (await window.api.getSettings()).resumeMode || 'ask';
    } catch {
      // Fall back to asking when settings are unavailable.
    }
    // Tracked session (hook/plugin reported it) wins over a CLI lookup.
    const tracked = loadLastSessions()[`${pid}:${commandKey}`]?.sessionId || null;
    // Devin has no hook, so its id is only discoverable via
    // `devin list --format json`. Ask the main process rather than
    // trusting the localStorage index, which stays empty for devin
    // because binding is manual.
    let looked_up = null;
    let looked_up_count = 0;
    let looked_up_ambiguous = false;
    let looked_up_chosen = false;
    if (!tracked && commandKey === 'devin' && cwd_) {
      try {
        const found = await window.api.devinLatestSession(cwd_);
        if (found?.ok && Array.isArray(found.all) && found.all.length > 0) {
          // More than one session: ask which, rather than silently picking
          // the newest, because the index cannot say which one this tab was.
          if (found.all.length > 1) {
            looked_up = await promptDevinSessionChoice(found.all);
            looked_up_count = found.count;
            looked_up_ambiguous = true;
            looked_up_chosen = Boolean(looked_up);
          } else {
            looked_up = found.all[0];
            looked_up_count = found.count;
            looked_up_ambiguous = Boolean(found.ambiguous);
          }
        }
      } catch {
        // CLI missing / timeout / IPC failure: fall through to fresh.
      }
    }
    const candidate = tracked
      ? { sessionId: tracked, source: 'tracked' }
      : looked_up
        ? {
          sessionId: looked_up.id,
          source: 'devin-cli',
          title: looked_up.title,
          ambiguous: looked_up_ambiguous,
          count: looked_up_count,
          // The human already picked from the list, so do not ask again.
          chosen: looked_up_chosen,
        }
        : null;
    if (candidate) {
      if (mode === 'auto') {
        effectiveResumeId = candidate.sessionId;
      } else {
        // With several devin sessions in this directory the index cannot
        // say which one this tab was, so name the ambiguity instead of
        // silently attaching to the newest.
        const detail = candidate.source === 'devin-cli' && candidate.ambiguous
          ? (candidate.chosen
            ? `Resume "${candidate.title || candidate.sessionId}"?`
            : `Resume "${candidate.title || candidate.sessionId}"? ${candidate.count} sessions exist in this directory and Devin reports no per-tab mapping, so this is the most recent one.`)
          : 'A previous session was found for this project. Resume it instead of starting fresh?';
        const ok = await showConfirm(
          `Resume ${TERMINAL_LABELS[commandKey] || commandKey}?`,
          detail,
        );
        if (ok) effectiveResumeId = candidate.sessionId;
      }
    }
  }
  const newTabId = await createTerminal(cmd, cwd_, pid, label, effectiveResumeId);
  if (newTabId !== null && commandKey === 'devin' && effectiveResumeId) {
    dispatch('agent_session_bound', { tabId: newTabId, provider: 'devin', sessionId: effectiveResumeId });
  }
  return newTabId;
});

register('session_history', async ({ cwd } = {}) => {
  // The tab always lists the active project's sessions; when a cwd is given,
  // switch to the project it belongs to first.
  let pid = activeProjectId;
  if (cwd) {
    for (const [id, p] of projects) {
      if (p?.path && p.path.toLowerCase() === String(cwd).toLowerCase()) { pid = id; break; }
    }
  }
  if (pid !== activeProjectId) await dispatch('select_project', { projectId: pid });
  openSessionHistoryTab();
});

register('resume_mode_changed', ({ mode }) => {
  showToast({
    key: 'resume-mode',
    message: mode === 'auto' ? 'Session resume: automatic' : 'Session resume: ask every time',
  });
});

// A8: commands for application menu access
register('add_project', () => {
  showAddProjectModal();
});

register('new_file', () => {
  treeNewFileBtn.click();
});

register('new_folder', () => {
  treeNewFolderBtn.click();
});

// A8: メニューからのサイドバー開閉。合成キーイベントを送らず、
// renderer 側の実処理を直接呼ぶ（L4 の toggleBothColumns と同じ経路）。
register('toggle_sidebar', () => {
  toggleBothColumns();
});

// ============================================================
// 3.4 show_file: external UI control commands
// ============================================================

// project_set_badge: show a notification dot on a project in the sidebar.
// R2: badge state is authoritative in the store; the DOM is derived from it.
// This survives project list re-renders that previously dropped badges.
register('project_set_badge', ({ projectId, kind }) => {
  const badges = { ...getState().projectBadges };
  if (kind === 'clear' || !kind) {
    delete badges[projectId];
  } else {
    badges[projectId] = kind;
  }
  setState({ projectBadges: badges });
  renderProjectBadge(projectId);
});

// ============================================================
// OS notification (Windows toast / macOS Notification Center)
// ============================================================
//
// Shown for needs_attention (input-waiting) and turn_failed events.
// turn_completed is excluded to avoid noise. Clicking the notification
// focuses the PM window and switches to the relevant terminal tab.

const visibleOsNotifications = new Map();

function closeOsNotification(tabId) {
  const notification = visibleOsNotifications.get(tabId);
  if (!notification) return;
  visibleOsNotifications.delete(tabId);
  notification.close();
}

function showOsNotification({ tabId, projectId, kind, source, reason, title: detailTitle, message, eventType }) {
  if (typeof Notification !== 'function') return;

  const project = projects.get(projectId);
  const projectName = project?.name || 'Unknown project';
  const agentLabel = source ? source.charAt(0).toUpperCase() + source.slice(1) : 'Agent';
  let title, fallbackBody;
  if (kind === 'needs_attention') {
    title = `${agentLabel} needs input`;
    fallbackBody = reason === 'approval' ? 'Approval required' : 'Waiting for input';
  } else {
    title = `${agentLabel} failed`;
    fallbackBody = eventType || 'An error occurred';
  }
  title += ` — ${projectName}`;
  const bodyParts = [detailTitle, message]
    .filter((part, index, parts) => part && parts.indexOf(part) === index);
  const body = bodyParts.join(' — ') || fallbackBody;

  closeOsNotification(tabId);
  let notification;
  try {
    notification = new Notification(title, {
      body,
      silent: false,
      requireInteraction: kind === 'needs_attention',
      tag: `agent-attention-${tabId}`,
    });
  } catch (error) {
    console.warn('[notifications] Failed to show OS notification:', error);
    return;
  }
  visibleOsNotifications.set(tabId, notification);
  notification.onclose = () => {
    if (visibleOsNotifications.get(tabId) === notification) {
      visibleOsNotifications.delete(tabId);
    }
  };
  notification.onerror = (error) => {
    if (visibleOsNotifications.get(tabId) === notification) {
      visibleOsNotifications.delete(tabId);
    }
    console.warn('[notifications] OS notification error:', error);
  };
  notification.onclick = () => {
    window.api.focusWindow();
    if (projectId !== activeProjectId) {
      dispatch('select_project', { projectId });
    }
    // Wait for project switch to settle before switching tab.
    requestAnimationFrame(() => {
      const tab = tabs.get(tabId);
      if (tab && tab.projectId === projectId) {
        switchTab(tabId);
      }
    });
  };
}

window.api.onDevinMonitorError(({ ptyId, sessionId, message }) => {
  if (!Number.isInteger(ptyId)) return;
  const tab = Array.from(tabs.values()).find((candidate) => candidate.ptyId === ptyId);
  if (!tab) return;
  showToast({
    key: `devin-monitor-${sessionId}`,
    message: 'Devin session monitoring paused',
    detail: message,
    type: 'warn',
    persistent: true,
  });
});

register('agent_notification_received', ({ tabId, projectId, kind, eventType, source, reason, title, message, sessionId }) => {
  if (!tabs.has(tabId)) return;
  const unread = activeMainView !== 'terminal' || activeTabId !== tabId || activeProjectId !== projectId;
  const wasWaiting = Boolean(getTabAttention(tabId)?.waiting);
  // The reducer folds lifecycle events too, so it stays the only place that
  // decides what a signal means. `needs_attention` is explicit by construction:
  // only hooks, plugins and MCP reach this handler, never the PTY scraper.
  reduceForTab(tabId, {
    type: 'lifecycle',
    kind,
    certainty: classifyCertainty(source, null),
  });
  const terminalAttention = receiveAgentNotification(getState().terminalAttention, {
    tabId,
    projectId,
    kind,
    eventType,
    source,
    reason,
    title,
    message,
    sessionId,
    unread,
  });
  commitTerminalAttention(terminalAttention);
  if (wasWaiting && !terminalAttention[tabId]?.waiting) closeOsNotification(tabId);
  updateTabStatus(tabId);
  updateProjectStatus(projectId);
  // Resume tracking: hook/plugin payloads carry the session id. Writing it
  // onto the tab record is what makes saveLayout able to persist it, which
  // is the only resume path that survives a restart without a hook firing.
  const notifiedTab = tabs.get(tabId);
  if (notifiedTab) {
    notifiedTab.resumeSessionId = sessionId || notifiedTab.resumeSessionId || null;
    rememberAgentSession(notifiedTab.projectId, notifiedTab.command, sessionId);
  }
  if (source === 'devin' && sessionId) {
    const current = getTerminalAgentBinding(tabId);
    if (current?.sessionId === sessionId) {
      dispatch('agent_session_bound', { tabId, ...current, status: eventType });
    }
  }
  if (kind === 'turn_failed') {
    showToast({
      key: `agent-failed-${source}-${sessionId || tabId}`,
      message: `${source} agent failed`,
      detail: eventType,
      type: 'error',
      persistent: true,
    });
  }
  // OS notification for input-waiting and failure events.
  // Completion (turn_completed) is intentionally excluded to avoid noise.
  if (kind === 'needs_attention' || kind === 'turn_failed') {
    showOsNotification({ tabId, projectId, kind, source, reason, title, message, eventType });
  }
});

// AL-5: MCP request_attention arrives here. The ptyId -> tabId resolution lives
// in the renderer because the renderer owns the tab map; main only knows PTYs.
// A ptyId with no live tab means the terminal was closed between the agent's
// call and this handler, which is reported as data rather than thrown.
register('agent_request_attention', ({
  ptyId, projectId, kind, requestedPriority, title, summary, sessionId, agentDeclaredBlocking,
}) => {
  if (!Number.isInteger(ptyId)) return { ok: false, error: 'That terminal is not running.' };
  let tabId = null;
  for (const [candidate, terminal] of tabs) {
    if (terminal.ptyId === ptyId) { tabId = candidate; break; }
  }
  if (tabId === null) {
    return { ok: false, error: 'That terminal is no longer open.' };
  }
  const result = requestAgentAttention({
    projectId,
    tabId,
    kind,
    requestedPriority,
    title,
    summary,
    sessionId,
    agentDeclaredBlocking,
    blocking: false,
  });
  if (!result.ok) return result;

  // The store is the source of truth, but the pane may not be rendered yet,
  // and the Inbox is only redrawn when it is open.
  refreshAttentionSurface();
  updateTabStatus(tabId);
  updateProjectStatus(projectId);

  // Tell the agent what actually happened, including a dedup hit, so a retry
  // loop can tell "already listed" from "listed just now".
  return {
    ok: true,
    deduped: Boolean(result.deduped),
    id: result.attention.id,
    state: result.attention.state,
    blocking: false,
  };
});

register('agent_notification_seen', ({ tabId }) => {
  const tab = tabs.get(tabId);
  const terminalAttention = markAgentNotificationSeen(getState().terminalAttention, tabId);
  if (terminalAttention !== getState().terminalAttention) commitTerminalAttention(terminalAttention);
  updateTabStatus(tabId);
  if (tab) updateProjectStatus(tab.projectId);
});

register('terminal_set_waiting', ({ tabId, projectId, waiting, cause }) => {
  const previous = getTabAttention(tabId);
  const wasWaiting = Boolean(previous?.waiting);
  const terminalAttention = setTerminalWaiting(getState().terminalAttention, { tabId, projectId, waiting, cause });
  const isWaiting = Boolean(terminalAttention[tabId]?.waiting);
  // Only a human keystroke resolves an input prompt. Waiting also clears on PTY
  // exit and on losing the waiting state to a resize-triggered redraw, and
  // neither means the human answered.
  commitTerminalAttention(terminalAttention, wasWaiting && !isWaiting && cause === 'input'
    ? { answeredTabId: tabId, answeredProjectId: previous?.projectId || projectId }
    : undefined);
  if (wasWaiting && !isWaiting) closeOsNotification(tabId);
  if (!wasWaiting && isWaiting) {
    const tab = tabs.get(tabId);
    showOsNotification({
      tabId,
      projectId,
      kind: 'needs_attention',
      source: tab?.command || 'terminal',
      reason: 'input',
      eventType: 'terminal_waiting',
    });
  }
  updateTabStatus(tabId);
  updateProjectStatus(projectId);
});

register('terminal_clear_attention', ({ tabId }) => {
  const tab = tabs.get(tabId);
  const previous = getTabAttention(tabId);
  const projectId = tab?.projectId || previous?.projectId;
  const terminalAttention = clearTerminalAttention(getState().terminalAttention, tabId);
  // The reducer drops the entry, so reconcile() would keep a blocking attention
  // alive on the grounds that it still needs an answer. A cleared terminal has
  // nothing to answer from, so drop it explicitly.
  if (terminalAttention !== getState().terminalAttention) {
    commitTerminalAttention(terminalAttention, { forgetTabId: tabId, forgetProjectId: projectId });
  }
  closeOsNotification(tabId);
  if (projectId) updateProjectStatus(projectId);
});

register('agent_session_bound', ({ tabId, provider, sessionId, status }) => {
  if (!tabs.has(tabId)) return;
  const terminalAgentBindings = {
    ...getState().terminalAgentBindings,
    [tabId]: { provider, sessionId, status: status || null },
  };
  setState({ terminalAgentBindings });
  tabs.get(tabId).tabElement.title = `${provider}: ${sessionId}${status ? ` (${status})` : ''}`;
  // Resume tracking: remember this as the tab's last session.
  const t = tabs.get(tabId);
  t.resumeSessionId = sessionId || t.resumeSessionId || null;
  rememberAgentSession(t.projectId, t.command, sessionId);
});

register('agent_session_unbound', ({ tabId }) => {
  const terminalAgentBindings = { ...getState().terminalAgentBindings };
  delete terminalAgentBindings[tabId];
  setState({ terminalAgentBindings });
  const terminal = tabs.get(tabId);
  if (terminal) terminal.tabElement.removeAttribute('title');
});

function renderProjectBadge(projectId) {
  const item = projectList.querySelector(`.project-item[data-project-id="${projectId}"]`);
  if (!item) return;
  const badge = item.querySelector('.project-badge');
  if (!badge) return;
  const kind = getProjectBadge(projectId);
  if (kind) {
    badge.classList.add('active');
  } else {
    badge.classList.remove('active');
  }
}

// tab_activate: switch to an existing tab by filePath
register('tab_activate', ({ filePath }) => {
  if (!filePath) return;
  if (previewFiles.has(filePath)) {
    switchPreviewTab(filePath);
  } else if (openFiles.has(filePath)) {
    switchEditorTab(filePath);
  }
});

// preview_open: open a file in the preview area (show_file core)
// Returns { shown: boolean, reason: string }
register('preview_open', async ({ path: filePath, reason, newTab, $session: session = null }) => {
  if (!filePath) return { shown: false, reason: 'no path' };

  // Compare complete path segments and prefer the deepest nested project.
  // A raw startsWith() would incorrectly assign app-extra to app on Windows.
  const owner = findOwningProject(projects, filePath);
  if (!owner) {
    return { shown: false, reason: 'file not in any open project' };
  }
  const { id: targetProjectId, project: targetProject } = owner;

  const name = filePath.split(/[/\\]/).pop();
  const previewPath = makePreviewPath(
    targetProjectId,
    filePath,
    newTab ? ++agentPreviewCounter : null,
  );
  const sameProject = targetProjectId === activeProjectId && targetProjectId === activeEditorProjectId;
  const activation = decidePreviewActivation({
    sameProject,
    activeSurface,
    activePreviewPath,
    requestedPreviewPath: previewPath,
    newTab,
  });
  const { activate, preserveAttention } = activation;

  function markNotified(result) {
    if (result.previewPath && reason) {
      const preview = previewFiles.get(result.previewPath);
      if (preview) {
        preview.tabEl.classList.add('notified');
        preview.tabEl.title = `${filePath} — ${reason}`;
      }
    }
    return result;
  }

  // The requested preview is already the visible one: do not re-render it.
  // Re-running the load pipeline re-reads the file and replays the guest
  // round-trips (seconds when the guest is busy), visibly churns the page,
  // and buys nothing — the human is already looking at this exact document.
  // preview_reveal still re-renders on purpose when it needs to point at a
  // line. The notified marker below is kept so agent activity stays visible.
  if (activation.reason === 'already-visible') {
    return markNotified({ shown: true, previewPath, reason: 'already-visible' });
  }

  const result = await openFileInPreview(filePath, name, {
    projectId: targetProjectId,
    previewPath,
    activate,
    preserveAttention,
    // Agent-originated show_file must never launch an external application.
    allowOs: false,
  });

  markNotified(result);

  // When an MCP session (an agent) takes over the visible preview, say so.
  // Without this the human returns to a replaced document with no hint about
  // what switched it — the "I opened X but Y is on screen" confusion.
  if (session && activate && result.shown) {
    const agentTab = Number.isInteger(session.ptyId)
      ? Array.from(tabs.values()).find((tab) => tab.ptyId === session.ptyId)
      : null;
    const agentName = agentTab ? normalizeRendererCommand(agentTab.command) : 'agent';
    showToast({
      key: 'agent-preview',
      message: `${agentName} opened ${name} in preview`,
      detail: reason || '',
      duration: 4000,
    });
  }

  if (!sameProject) {
    dispatch('project_set_badge', { projectId: targetProjectId, kind: 'show_file' });
    return {
      ...result,
      shown: false,
      reason: result.previewPath
        ? `preview tab created in project "${targetProject.name}"; project was not switched`
        : result.reason,
    };
  }

  if (activation.reason === 'human-on-other-preview') {
    return {
      ...result,
      shown: false,
      reason: 'preview tab created without activation because the human is viewing another preview tab',
    };
  }

  return result;
});

// preview_reveal: scroll to a line in the active preview
register('preview_reveal', async ({ previewPath, line, endLine }) => {
  if (!line) return { revealed: false, reason: 'no line' };
  const targetPath = previewPath || activePreviewPath;
  const preview = previewFiles.get(targetPath);
  if (!preview) return { revealed: false, reason: 'preview is not visible' };

  // A3: text/code files are revealed in the editor surface, not the preview.
  if (!preview.isBrowser && !isImage(preview.name) && !isHtml(preview.name) && !isMarkdown(preview.name)) {
    const result = await revealInEditor(preview.path, line, endLine || line);
    if (result.revealed && previewFiles.has(targetPath)) {
      closePreviewTab(targetPath);
    }
    return result;
  }

  if (targetPath !== activePreviewPath || !isActivePreview(preview)) {
    return { revealed: false, reason: 'preview is not visible' };
  }
  if (isImage(preview.name)) {
    return { revealed: false, reason: 'line reveal is not supported for images' };
  }
  if (preview.isBrowser) {
    return { revealed: false, reason: 'line reveal is not supported for browser tabs' };
  }
  const revealed = await loadPreviewContent(preview, { line, endLine: endLine || line }, false);
  if (!revealed) return { revealed: false, reason: 'file could not be rendered' };
  return { revealed: true, previewPath: targetPath };
});

register('close_terminal', ({ tabId }) => {
  closeTerminal(tabId);
});

// send_to_terminal: send text to terminal (raw=true skips context attach)
register('send_to_terminal', ({ text, tabId, raw }) => {
  sendToTerminal(text, tabId, raw === true);
});

// get_focus: build the human's attention state from the store + live data
register('get_focus', ({ $session: session = null } = {}) => {
  const focus = buildFocusState((id) => projects.get(id) || null);
  const scopedProjectId = session?.projectId || focus.project?.id || null;

  // A PTY may remain alive while the human looks at another project. In that
  // case do not leak the other project's editor/scratch state into this MCP
  // session; report the owning project and that it is currently in background.
  if (session?.projectId && session.projectId !== focus.project?.id) {
    const project = projects.get(session.projectId) || null;
    const editorState = projectEditorStates.get(session.projectId);
    focus.project = project ? { id: project.id, name: project.name, path: project.path } : {
      id: session.projectId,
      name: null,
      path: session.cwd || null,
    };
    focus.editor = null;
    focus.scratch = {
      content: editorState
        ? getProjectScratchContent(editorState.openFiles, editorState.activeFilePath, SCRATCH_PATH)
        : '',
      length: 0,
    };
    focus.scratch.length = focus.scratch.content.length;
  }

  // Enrich terminal info from live tabs Map (store only has tabId)
  let sessionTerminal = null;
  if (session?.ptyId) {
    for (const [tabId, tab] of tabs) {
      if (tab.ptyId === session.ptyId) {
        sessionTerminal = {
          activeTabId: tabId === activeTabId ? tabId : null,
          ownTabId: tabId,
          active: tabId === activeTabId,
          command: tab.command,
          cwd: session.cwd || null,
        };
        break;
      }
    }
  }
  if (sessionTerminal) {
    focus.terminal = sessionTerminal;
  } else if (focus.terminal) {
    const t = tabs.get(focus.terminal.activeTabId);
    if (t) {
      focus.terminal.command = t.command;
    }
  }
  // For preview tabs, resolve the actual file path
  if (focus.editor && focus.editor.isPreview && focus.editor.filePath && focus.editor.filePath.startsWith('preview:')) {
    const pf = previewFiles.get(focus.editor.filePath);
    if (pf) {
      focus.editor.filePath = pf.path;
      focus.editor.activeTab = pf.name;
    }
  }
  focus.session = session ? {
    projectId: scopedProjectId,
    ptyId: session.ptyId || null,
    cwd: session.cwd || null,
    activeProject: scopedProjectId === activeProjectId,
  } : null;
  return focus;
});

// ============================================================
// Phase 5 S2: Project text search (git grep / rg)
// ============================================================
// AL-3: Attention Inbox
//
// Grouping is spatial, not ranked: items whose tab is visible (or holds the
// keyboard) come first, everything else after. IMPLEMENTATION_PLAN 6.3 — a
// global priority sort would collapse the human's attention to one value, which
// D24 forbids.

let attentionTabEl = null;
let attentionGroupSignature = '';

function relativeTime(timestamp) {
  if (!timestamp) return '';
  const seconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

// The tabs a human can currently see. Panes decide what is in view (8), so the
// Inbox asks them rather than recomputing visibility.
function attentionInViewTabIds() {
  const ids = [];
  for (const pane of panes) {
    if (pane.view) continue; // a surface pane shows no terminal
    if (pane.activeTabId !== null && pane.activeTabId !== undefined) ids.push(pane.activeTabId);
  }
  return ids;
}

function attentionProjectName(projectId) {
  return projects.get(projectId)?.name || projectId || 'unknown';
}

function attentionTabLabel(item) {
  const tab = tabs.get(item.tabId);
  if (!tab) return attentionProjectName(item.projectId);
  const command = String(tab.command || '').split(/[\\/]/).pop().replace(/\.(exe|cmd|bat)$/, '');
  return `${attentionProjectName(item.projectId)} / ${command || 'agent'}`;
}

function renderAttentionList() {
  if (!attentionList) return;
  const store = getAttentionStore();
  const inViewTabIds = attentionInViewTabIds();
  const inView = store.getAttentionInView(inViewTabIds, activeTabId);
  const outOfView = store.getAttentionOutOfView(inViewTabIds, activeTabId);
  const open = inView.length + outOfView.length;

  attentionCount.textContent = open === 0
    ? ''
    : `${open} item${open === 1 ? '' : 's'} need${open === 1 ? 's' : ''} you`;

  attentionList.innerHTML = '';
  if (open === 0) {
    const empty = document.createElement('div');
    empty.className = 'attention-empty';
    empty.textContent = 'Nothing is waiting. Agents running normally are hidden.';
    attentionList.appendChild(empty);
    attentionGroupSignature = '';
    return;
  }

  // Group signature lets callers skip a rebuild when nothing relevant moved.
  const signature = JSON.stringify([
    inView.map((item) => [item.id, item.state, item.blocking, item.title]),
    outOfView.map((item) => [item.id, item.state, item.blocking, item.title]),
  ]);
  if (signature === attentionGroupSignature) return;
  attentionGroupSignature = signature;

  const appendGroup = (label, items) => {
    if (items.length === 0) return;
    const header = document.createElement('div');
    header.className = 'attention-group';
    header.textContent = label;
    attentionList.appendChild(header);
    for (const item of items) attentionList.appendChild(createAttentionItem(item));
  };

  appendGroup('IN VIEW', inView);
  appendGroup('OUT OF VIEW', outOfView);
}

function createAttentionItem(item) {
  const el = document.createElement('div');
  el.className = 'attention-item';
  if (item.blocking) el.classList.add('attention-blocking');
  if (item.state === 'ACKNOWLEDGED') el.classList.add('attention-acknowledged');
  el.dataset.attentionId = item.id;
  el.title = item.blocking
    ? 'Waiting for the human — click to go there'
    : 'Click to go there';

  const main = document.createElement('div');
  main.className = 'attention-item-main';

  const title = document.createElement('div');
  title.className = 'attention-item-title';
  title.textContent = item.title;
  main.appendChild(title);

  if (item.summary) {
    const summary = document.createElement('div');
    summary.className = 'attention-item-summary';
    summary.textContent = item.summary;
    main.appendChild(summary);
  }
  el.appendChild(main);

  const meta = document.createElement('div');
  meta.className = 'attention-item-meta';
  const source = document.createElement('span');
  source.textContent = attentionTabLabel(item);
  meta.appendChild(source);
  const age = document.createElement('span');
  age.textContent = relativeTime(item.createdAt);
  meta.appendChild(age);
  el.appendChild(meta);

  el.addEventListener('click', () => { void openAttention(item.id); });
  return el;
}

// AL-4: go where the attention is. A file target reuses preview_open /
// preview_reveal rather than adding a second navigation path.
async function openAttention(id) {
  const item = getAttentionStore().get(id);
  if (!item) return;
  if (!acknowledgeAttention(item.id)) return;

  if (item.projectId && item.projectId !== activeProjectId) {
    const project = projects.get(item.projectId);
    if (project) await selectProject(project.id);
  }

  if (item.filePath) {
    const revealed = await dispatch('preview_open', {
      path: item.filePath,
      reason: item.title,
      newTab: true,
    });
    if (revealed?.shown && item.line) {
      await dispatch('preview_reveal', {
        previewPath: revealed.previewPath,
        line: item.line,
        endLine: item.endLine,
      });
    }
  } else if (item.tabId !== undefined && tabs.has(item.tabId)) {
    switchTab(item.tabId);
  }

  renderAttentionList();
  updateProjectStatus(item.projectId);
}

function openAttentionTab() {
  if (!attentionTabEl) createAttentionTab();
  activateAttentionTab();
}

function createAttentionTab(paneId = null) {
  attentionTabEl = createMainTab({
    kind: 'attention',
    ident: { key: 'attentionTab', value: 'attention' },
    label: 'Needs You',
    closeSelector: 'editor-tab-close',
    actions: {
      onSwitch: () => activateAttentionTab(),
      onClose: () => closeAttentionTab(),
      onContext: (_v, x, y) => showTabContextMenu(x, y, { kind: 'attention' }),
    },
  });
  insertTabIntoPane(attentionTabEl, paneId);
  attentionTabEl._paneId = paneId ?? focusedPane()?.id ?? null;
}

function activateAttentionTab() {
  document.querySelectorAll('.main-tab').forEach((el) => setTabSelected(el, el === attentionTabEl));
  if (attentionTabEl) attentionTabEl._paneId = focusedPane()?.id ?? null;
  showMainSurface('attention');
  activeMainView = 'attention';
  activeSurface = 'attention';
  // The human is looking at the Inbox, not at any agent, so nothing is in view.
  attentionGroupSignature = '';
  renderAttentionList();
  saveCurrentEditorState();
  void saveLayout();
}

function closeAttentionTab({ restoreSurface = true, persist = true } = {}) {
  if (!attentionTabEl) return;
  const wasActive = activeMainView === 'attention';
  attentionTabEl.remove();
  attentionTabEl = null;
  panes.forEach((pane) => {
    if (pane.view?.type === 'attention') pane.view = null;
  });
  if (restoreSurface && wasActive) {
    showMainSurface('terminal');
    activeMainView = 'terminal';
    activeSurface = 'editor';
  } else if (!restoreSurface && wasActive) {
    activeMainView = 'terminal';
    activeSurface = 'editor';
  }
  if (persist) {
    saveCurrentEditorState();
    void saveLayout();
  }
}

// ============================================================

let searchTabEl = null;
let currentSearchId = null;
let searchGeneration = 0;
let searchDebounceTimer = null;
const cancelledSearchIds = new Set();
let searchResultCount = 0;
let searchTruncated = false;
let searchFocusedResult = null; // { file, line } for keyboard navigation
let searchLastFile = null; // path of the last file header rendered

function invalidateSearch() {
  searchGeneration++;
  clearTimeout(searchDebounceTimer);
  searchDebounceTimer = null;
  if (currentSearchId !== null) {
    cancelledSearchIds.add(currentSearchId);
    window.api.cancelSearch(currentSearchId);
  }
  currentSearchId = null;
  if (searchFocusedResult) searchFocusedResult = null;
}

function openSearchTab() {
  if (!searchTabEl) createSearchTab();
  activateSearchTab();
  searchInput.focus();
  searchInput.select();
}

function createSearchTab(paneId = null) {
  searchTabEl = createMainTab({
    kind: 'search',
    ident: { key: 'searchTab', value: 'search' },
    label: 'Search',
    closeSelector: 'editor-tab-close',
    actions: {
      onSwitch: () => activateSearchTab(),
      onClose: () => closeSearchTab(),
      onContext: (_v, x, y) => showTabContextMenu(x, y, { kind: 'search' }),
    },
  });
  insertTabIntoPane(searchTabEl, paneId);
  searchTabEl._paneId = paneId ?? focusedPane()?.id ?? null;
}

function activateSearchTab() {
  document.querySelectorAll('.main-tab').forEach((el) => setTabSelected(el, el === searchTabEl));
  if (searchTabEl) searchTabEl._paneId = focusedPane()?.id ?? null;
  showMainSurface('search');
  activeMainView = 'search';
  activeSurface = 'search';
  saveCurrentEditorState();
  void saveLayout();
}

function closeSearchTab({ restoreSurface = true, persist = true } = {}) {
  if (!searchTabEl) return;
  invalidateSearch();
  const wasActive = activeMainView === 'search';
  searchTabEl.remove();
  searchTabEl = null;
  panes.forEach((pane) => {
    if (pane.view?.type === 'search') pane.view = null;
  });
  // Restore visibility of editor/preview tabs for the active project only.
  // previewFiles is cross-project; other projects' tabs must stay hidden.
  openFiles.forEach((f) => { if (f.tabEl) f.tabEl.style.display = ''; });
  previewFiles.forEach((f) => {
    if (f.tabEl && f.projectId === activeEditorProjectId) {
      f.tabEl.style.display = '';
    }
  });
  // Switch back to terminal or editor.
  if (restoreSurface && wasActive && activeTabId !== null) {
    const t = tabs.get(activeTabId);
    if (t) {
      switchTab(activeTabId);
      return;
    }
  }
  // Fallback: show terminal surface.
  if (restoreSurface && wasActive) {
    showMainSurface('terminal');
    activeMainView = 'terminal';
    activeSurface = 'editor';
  } else if (!restoreSurface && wasActive) {
    activeMainView = 'terminal';
    activeSurface = 'editor';
  }
  if (persist) {
    saveCurrentEditorState();
    void saveLayout();
  }
}

// ============================================================
// Session history tab (SESSION_HISTORY_PLAN H1)
// ============================================================
//
// Lists past sessions (claude / codex / opencode / devin) for the active
// project and resumes one via `create_terminal` + resumeSessionId. The list
// is loaded on demand (open / refresh button) — no polling. Devin rows are
// org-wide because the cloud API exposes no cwd (scanner documents this).
// Titles/session ids come from agent-owned storage, so they render via
// textContent only — never HTML.

let sessionsTabEl = null;
const SESSION_PROVIDER_LABELS = {
  claude: 'Claude Code',
  codex: 'Codex',
  opencode: 'OpenCode',
  devin: 'Devin',
};
const SESSION_PROVIDER_ORDER = ['claude', 'codex', 'opencode', 'devin'];

function openSessionHistoryTab() {
  if (!sessionsTabEl) createSessionHistoryTab();
  activateSessionHistoryTab();
  void refreshSessionHistory();
}

function createSessionHistoryTab(paneId = null) {
  sessionsTabEl = createMainTab({
    kind: 'sessions',
    ident: { key: 'sessionsTab', value: 'sessions' },
    label: 'Sessions',
    closeSelector: 'editor-tab-close',
    actions: {
      onSwitch: () => activateSessionHistoryTab(),
      onClose: () => closeSessionHistoryTab(),
      onContext: (_v, x, y) => showTabContextMenu(x, y, { kind: 'sessions' }),
    },
  });
  insertTabIntoPane(sessionsTabEl, paneId);
  sessionsTabEl._paneId = paneId ?? focusedPane()?.id ?? null;
}

function activateSessionHistoryTab() {
  document.querySelectorAll('.main-tab').forEach((el) => setTabSelected(el, el === sessionsTabEl));
  if (sessionsTabEl) sessionsTabEl._paneId = focusedPane()?.id ?? null;
  showMainSurface('sessions');
  activeMainView = 'sessions';
  activeSurface = 'sessions';
  saveCurrentEditorState();
  void saveLayout();
}

function closeSessionHistoryTab({ restoreSurface = true, persist = true } = {}) {
  if (!sessionsTabEl) return;
  const wasActive = activeMainView === 'sessions';
  sessionsTabEl.remove();
  sessionsTabEl = null;
  panes.forEach((pane) => {
    if (pane.view?.type === 'sessions') pane.view = null;
  });
  openFiles.forEach((f) => { if (f.tabEl) f.tabEl.style.display = ''; });
  previewFiles.forEach((f) => {
    if (f.tabEl && f.projectId === activeEditorProjectId) f.tabEl.style.display = '';
  });
  if (restoreSurface && wasActive && activeTabId !== null) {
    const t = tabs.get(activeTabId);
    if (t) {
      switchTab(activeTabId);
      return;
    }
  }
  if (restoreSurface && wasActive) {
    showMainSurface('terminal');
    activeMainView = 'terminal';
    activeSurface = 'editor';
  } else if (!restoreSurface && wasActive) {
    activeMainView = 'terminal';
    activeSurface = 'editor';
  }
  if (persist) {
    saveCurrentEditorState();
    void saveLayout();
  }
}

async function refreshSessionHistory() {
  if (!sessionsPane) return;
  const projectId = activeProjectId;
  const projectPath = projects.get(projectId)?.path;
  if (!projectPath) {
    if (sessionsList) sessionsList.innerHTML = '';
    if (sessionsStatus) sessionsStatus.textContent = 'No project selected';
    return;
  }
  if (sessionsStatus) sessionsStatus.textContent = 'Loading...';
  let sessions = [];
  let failed = false;
  try {
    const res = await window.api.sessionsList(projectPath);
    if (res?.ok) sessions = res.sessions || [];
    else failed = true;
  } catch {
    failed = true;
  }
  // Project switched while loading: the tab was closed; drop the response.
  if (!sessionsTabEl || projectId !== activeProjectId) return;
  renderSessionHistory(failed ? [] : sessions, projectPath, projectId, failed);
}

function renderSessionHistory(sessions, projectPath, projectId, failed = false) {
  if (!sessionsList) return;
  closeSessionTranscript({ keepHidden: true });
  sessionsList.innerHTML = '';
  if (sessionsStatus) {
    sessionsStatus.textContent = failed
      ? 'Could not read session history'
      : `${sessions.length} session${sessions.length === 1 ? '' : 's'}`;
  }
  if (!sessions.length) {
    const empty = document.createElement('div');
    empty.className = 'sessions-empty';
    empty.textContent = failed
      ? 'Could not read session history for this project.'
      : 'No sessions found for this project.';
    sessionsList.appendChild(empty);
    return;
  }
  for (const provider of SESSION_PROVIDER_ORDER) {
    const group = sessions.filter((s) => s.provider === provider);
    if (!group.length) continue;
    const header = document.createElement('div');
    header.className = 'sessions-group';
    header.textContent = `${SESSION_PROVIDER_LABELS[provider] || provider} (${group.length})`;
    sessionsList.appendChild(header);
    for (const s of group) {
      const row = document.createElement('div');
      row.className = 'sessions-item';
      const title = document.createElement('span');
      title.className = 'sessions-item-title';
      title.textContent = s.title || s.sessionId;
      const time = document.createElement('span');
      time.className = 'sessions-item-time';
      time.textContent = s.updatedAt ? new Date(s.updatedAt).toLocaleString() : '';
      const resume = document.createElement('button');
      resume.className = 'sessions-item-resume';
      resume.textContent = 'Resume';
      resume.title = 'Resume this session in a new terminal';
      resume.addEventListener('click', (e) => {
        e.stopPropagation();
        void dispatch('create_terminal', {
          command: s.provider,
          cwd: projectPath,
          projectId,
          resumeSessionId: s.sessionId,
        });
      });
      row.append(title, time, resume);
      row.title = 'View transcript';
      row.addEventListener('click', () => {
        openSessionTranscript(s.provider, s.sessionId, s.title || s.sessionId);
      });
      sessionsList.appendChild(row);
    }
  }
}

sessionsRefreshBtn?.addEventListener('click', () => {
  void refreshSessionHistory();
});

// --- H2: transcript detail view (row click) -------------------------------

function openSessionTranscript(provider, sessionId, title) {
  if (!sessionsDetailEl || !sessionsList) return;
  sessionsList.classList.add('hidden');
  sessionsDetailEl.classList.remove('hidden');
  void renderSessionTranscript(provider, sessionId, title);
}

function closeSessionTranscript({ keepHidden = false } = {}) {
  if (!sessionsDetailEl) return;
  sessionsDetailEl.classList.add('hidden');
  sessionsDetailEl.innerHTML = '';
  if (!keepHidden) sessionsList?.classList.remove('hidden');
}

// Agent/model output is untrusted input: markdown goes through
// marked.parse + DOMPurify.sanitize, tool payloads render as text only.
async function renderSessionTranscript(provider, sessionId, title) {
  if (!sessionsDetailEl) return;
  sessionsDetailEl.innerHTML = '';
  const header = document.createElement('div');
  header.className = 'sessions-detail-header';
  const back = document.createElement('button');
  back.className = 'sessions-back';
  back.textContent = '\u2190 Sessions';
  back.addEventListener('click', () => closeSessionTranscript());
  const titleEl = document.createElement('span');
  titleEl.className = 'sessions-detail-title';
  titleEl.textContent = title || sessionId;
  header.append(back, titleEl);
  sessionsDetailEl.appendChild(header);

  const body = document.createElement('div');
  body.className = 'sessions-detail-body';
  const loading = document.createElement('div');
  loading.className = 'sessions-empty';
  loading.textContent = 'Loading transcript\u2026';
  body.appendChild(loading);
  sessionsDetailEl.appendChild(body);

  const projectPath = projects.get(activeProjectId)?.path || '';
  let messages = [];
  let failed = false;
  let truncated = false;
  try {
    const res = await window.api.sessionsTranscript(provider, sessionId, projectPath);
    if (res?.ok) {
      messages = res.messages || [];
      truncated = !!res.truncated;
    } else {
      failed = true;
    }
  } catch {
    failed = true;
  }

  body.innerHTML = '';
  if (failed) {
    const error = document.createElement('div');
    error.className = 'sessions-empty';
    error.textContent = 'Could not read the transcript.';
    body.appendChild(error);
    return;
  }
  if (!messages.length) {
    const empty = document.createElement('div');
    empty.className = 'sessions-empty';
    empty.textContent = 'No readable messages in this session.';
    body.appendChild(empty);
    return;
  }
  if (truncated) {
    const note = document.createElement('div');
    note.className = 'sessions-truncated';
    note.textContent = `Showing the first ${messages.length} messages.`;
    body.appendChild(note);
  }
  for (const m of messages) {
    const row = document.createElement('div');
    row.className = `sessions-msg sessions-msg-${m.kind}`;
    const meta = document.createElement('div');
    meta.className = 'sessions-msg-meta';
    const roleLabel = m.kind === 'tool' ? 'Tool'
      : m.kind === 'reasoning' ? 'Thinking'
        : m.role === 'user' ? 'You' : 'Agent';
    meta.textContent = roleLabel + (m.timestamp ? ` \u00b7 ${new Date(m.timestamp).toLocaleString()}` : '');
    row.appendChild(meta);
    const content = document.createElement('div');
    if (m.kind === 'tool' || m.kind === 'reasoning') {
      content.className = 'sessions-msg-collapsed';
      const details = document.createElement('details');
      const summary = document.createElement('summary');
      summary.textContent = m.text.split('\n')[0].slice(0, 140) || (m.kind === 'tool' ? 'tool call' : 'thinking');
      const pre = document.createElement('pre');
      pre.textContent = m.text;
      details.append(summary, pre);
      content.appendChild(details);
    } else {
      content.className = 'sessions-msg-text';
      content.innerHTML = DOMPurify.sanitize(marked.parse(m.text));
    }
    row.appendChild(content);
    body.appendChild(row);
  }
}

// Register the search_text command.
register('search_text', async ({ query, cwd, caseSensitive }) => {
  const projectId = activeProjectId;
  const project = projects.get(projectId);
  const searchCwd = cwd || project?.path;
  if (!searchCwd || !query) return { searchId: null, error: 'missing query or cwd' };

  // Cancel any in-flight search before starting a new one.
  invalidateSearch();

  // Increment generation so stale results from previous searches are rejected.
  const gen = searchGeneration;

  // Reset results.
  searchResults.innerHTML = '';
  searchResultCount = 0;
  searchTruncated = false;
  searchLastFile = null;
  searchStatus.textContent = 'Searching...';

  const result = await window.api.searchText(searchCwd, query, { caseSensitive: !!caseSensitive });
  // Check if a newer search was started or the query was cleared while awaiting.
  if (gen !== searchGeneration || activeProjectId !== projectId) {
    // Stale: cancel the search we just started and discard its result.
    if (result.searchId) {
      cancelledSearchIds.add(result.searchId);
      window.api.cancelSearch(result.searchId);
    }
    return result;
  }
  if (result.error) {
    searchStatus.textContent = result.error;
    return result;
  }
  currentSearchId = result.searchId;
  return result;
});

// Receive search results from main process.
window.api.onSearchResult(({ searchId, result }) => {
  if (cancelledSearchIds.has(searchId)) {
    cancelledSearchIds.delete(searchId);
    return;
  }
  if (searchId !== currentSearchId) return; // stale result
  appendSearchResult(result);
});

window.api.onSearchDone(({ searchId, truncated, totalCount, error, cancelled }) => {
  if (cancelledSearchIds.has(searchId)) {
    cancelledSearchIds.delete(searchId);
    return;
  }
  if (searchId !== currentSearchId) return;
  if (cancelled) {
    currentSearchId = null;
    return;
  }
  currentSearchId = null;
  if (error) {
    searchResults.innerHTML = '';
    searchStatus.textContent = `Search error: ${error}`;
    return;
  }
  searchTruncated = truncated;
  if (searchResultCount === 0) {
    searchResults.innerHTML = '';
    const empty = document.createElement('div');
    empty.className = 'search-result-empty';
    empty.textContent = 'No results found';
    searchResults.appendChild(empty);
  }
  searchStatus.textContent = truncated
    ? `${totalCount}+ results (truncated)`
    : `${totalCount} result${totalCount === 1 ? '' : 's'}`;
});

function appendSearchResult(result) {
  searchResultCount++;

  // Group by file: only insert a header when the file changes.
  const relativePath = getRelativePath(result.file);

  if (searchLastFile !== result.file) {
    const fileHeader = document.createElement('div');
    fileHeader.className = 'search-result-file';
    fileHeader.dataset.path = result.file;
    fileHeader.textContent = relativePath;
    searchResults.appendChild(fileHeader);
    searchLastFile = result.file;
  }

  const item = document.createElement('div');
  item.className = 'search-result-item';
  item.innerHTML =
    `<span class="search-result-line">${result.line}</span>` +
    `<span class="search-result-text">${escapeHtml(result.text)}</span>`;
  item.addEventListener('click', () => {
    openSearchResult(result);
  });
  searchResults.appendChild(item);
}

function getRelativePath(filePath) {
  const project = projects.get(activeProjectId);
  if (!project) return filePath;
  const prefix = project.path;
  if (filePath.startsWith(prefix)) {
    const rel = filePath.slice(prefix.length).replace(/^[\\/]+/, '');
    return rel || filePath;
  }
  return filePath;
}

async function openSearchResult(result) {
  // Open the file in the preview/editor, then reveal the line.
  const shown = await dispatch('preview_open', { path: result.file, reason: 'search' });
  if (shown?.shown && result.line > 0) {
    await dispatch('preview_reveal', { previewPath: shown.previewPath, line: result.line });
  }
}

// Search input handler.
if (searchInput) {
  searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounceTimer);
    searchDebounceTimer = null;
    const projectId = activeProjectId;
    const query = searchInput.value.trim();
    if (!query) {
      invalidateSearch();
      searchResults.innerHTML = '';
      searchStatus.textContent = '';
      return;
    }
    searchDebounceTimer = setTimeout(() => {
      searchDebounceTimer = null;
      if (activeProjectId !== projectId || searchInput.value.trim() !== query) return;
      dispatch('search_text', {
        query,
        caseSensitive: searchCaseCheckbox?.checked || false,
      });
    }, 200);
  });
  searchInput.addEventListener('keydown', (e) => {
    // Escape is handled by the keybinding registry (search_close, when: searchFocus).
    if (e.key === 'Enter') {
      e.preventDefault();
      clearTimeout(searchDebounceTimer);
      searchDebounceTimer = null;
      const query = searchInput.value.trim();
      if (query) {
        dispatch('search_text', {
          query,
          caseSensitive: searchCaseCheckbox?.checked || false,
        });
      }
    }
  });
}

// ============================================================
// Phase 5 S3: Shared find bar (editor / preview delegation)
// ============================================================
//
// One bar, delegated by the kind of the active main surface:
//   editor  -> @codemirror/search commands (standard panel NOT used)
//   preview -> webview.findInPage()
//   terminal -> nothing (terminal keeps Ctrl+F; D21 discipline)
// The bar sits between the tab bar and #main-surface — it pushes content
// down, it does not overlay it.

let findPreviewQuery = '';

function findView() {
  if (findMode === 'scratch') return scratchView;
  return fileEditorView;
}

function updateEditorFindCount() {
  const query = findInput.value;
  if (!query) {
    findCountEl.textContent = '';
    return;
  }
  const { total, index } = countEditorMatches(findView().state, query);
  findCountEl.textContent = total ? `${index} / ${total}` : 'No matches';
}

function canFindInPreview() {
  return activeMainView === 'preview' && !!previewWebview.src && previewWebview.src !== 'about:blank';
}

function findInPreview({ forward, findNext }) {
  if (!canFindInPreview()) return;
  const text = findInput.value;
  if (!text) return;
  try {
    previewWebview.findInPage(text, { forward, findNext });
  } catch {
    // webview not attached yet; ignore.
  }
}

function stopPreviewFind() {
  try {
    previewWebview.stopFindInPage('clearSelection');
  } catch {
    // webview not attached yet; ignore.
  }
  findPreviewQuery = '';
}

function openFindBar() {
  if (scratchEditorMount.contains(document.activeElement)) {
    findMode = 'scratch';
  } else if (activeMainView === 'file' || activeMainView === 'preview') {
    findMode = activeMainView === 'preview' ? 'preview' : 'editor';
  } else {
    return;
  }
  findOpen = true;
  findBar.classList.remove('hidden');
  // The bar pushes the surface down; terminals must re-fit.
  requestAnimationFrame(handleResize);
  findInput.focus();
  findInput.select();
}

function closeFindBar({ restoreFocus = true } = {}) {
  if (!findOpen) return;
  findOpen = false;
  findBar.classList.add('hidden');
  if (findMode === 'preview') stopPreviewFind();
  const wasMode = findMode;
  findMode = null;
  findCountEl.textContent = '';
  requestAnimationFrame(handleResize);
  if (restoreFocus) {
    if (wasMode === 'scratch') scratchView.focus();
    else if (activeMainView === 'file' && currentlyMountedPath) fileEditorView.focus();
    else if (activeMainView === 'preview') previewWebview.focus();
  }
}

register('find_open', () => {
  openFindBar();
});

register('find_next', () => {
  if (!findOpen || !findInput.value) return;
  if (findMode === 'preview') {
    findInPreview({ forward: true, findNext: true });
  } else {
    editorFindNext(findView());
    updateEditorFindCount();
  }
});

register('find_prev', () => {
  if (!findOpen || !findInput.value) return;
  if (findMode === 'preview') {
    findInPreview({ forward: false, findNext: true });
  } else {
    editorFindPrevious(findView());
    updateEditorFindCount();
  }
});

register('find_close', () => {
  closeFindBar();
});

// Editor: VSCode-style Ctrl+D (add next occurrence to selection).
// Editor: VSCode-style Ctrl+D (add next occurrence to selection).
// Applies to whichever CM6 view has focus (main editor or scratch).
register('editor_select_next_occurrence', () => {
  if (scratchEditorMount.contains(document.activeElement)) {
    editorSelectNextOccurrence(scratchView);
    return;
  }
  if (activeMainView !== 'file') return;
  editorSelectNextOccurrence(fileEditorView);
});

findInput.addEventListener('input', () => {
  const query = findInput.value.trim();
  if (findMode === 'preview') {
    // findInPage restarts on each new (non-findNext) call.
    findPreviewQuery = query;
    if (query) findInPreview({ forward: true, findNext: false });
    else stopPreviewFind();
  } else if (findMode) {
    // editor / scratch: same CM6 delegation.
    setEditorSearchQuery(findView(), query);
    updateEditorFindCount();
  }
});

findInput.addEventListener('keydown', (e) => {
  // Escape goes through the keybinding registry (find_close, when: findOpen).
  // Enter/Shift+Enter are input behavior for next/previous match.
  if (e.key === 'Enter') {
    e.preventDefault();
    dispatch(e.shiftKey ? 'find_prev' : 'find_next');
  }
});

findNextBtn.addEventListener('click', () => dispatch('find_next'));
findPrevBtn.addEventListener('click', () => dispatch('find_prev'));
findCloseBtn.addEventListener('click', () => dispatch('find_close'));

// Preview delegation feedback: hit count comes from the webview event.
previewWebview.addEventListener('found-in-page', (e) => {
  if (!findOpen || findMode !== 'preview') return;
  const result = e.result;
  if (result && result.matches > 0) {
    findCountEl.textContent = `${result.activeMatchOrdinal} / ${result.matches}`;
  } else {
    findCountEl.textContent = 'No matches';
  }
});


// Expose dispatch to main process via executeJavaScript (for MCP get_focus)
// Returns a JSON-serializable focus state
window.__pmDispatch = (name, args = {}) => {
  return dispatch(name, args);
};

// AL: expose the Attention Store for dev-time inspection (ui:smoke checks).
window.__pmAttentionDebug = () => {
  const store = getAttentionStore();
  return {
    open: store.getOpenAttention().map((i) => ({
      id: i.id, tabId: i.tabId, kind: i.kind, blocking: i.blocking, state: i.state, title: i.title,
    })),
    inViewTabIds: attentionInViewTabIds(),
    activeTabId,
    terminalAttention: Object.keys(getState().terminalAttention).map((k) => ({
      tabId: Number(k), waiting: getState().terminalAttention[k].waiting, kind: getState().terminalAttention[k].kind,
    })),
  };
};

// ============================================================
// Layout rectangles (Phase 2.4 — for Phase 3 WebContentsView overlay)
// Returns the screen-space bounding rect of a named pane.
// main process uses this to position absolute-coordinate overlays.
// ============================================================

window.__pmGetPaneRect = (paneName) => {
  const map = {
    terminal: 'terminal-container',
    editor: 'editor-content',
    preview: 'preview-content',
    fileTree: 'file-tree',
    sidebar: 'sidebar',
    search: 'search-content',
  };
  const id = map[paneName];
  if (!id) return null;
  const el = document.getElementById(id);
  if (!el) return null;
  const r = el.getBoundingClientRect();
  if (r.width === 0 || r.height === 0) return null;
  return { x: r.x, y: r.y, width: r.width, height: r.height };
};

window.__pmGetAllPaneRects = () => {
  const panes = ['sidebar', 'fileTree', 'terminal', 'editor', 'preview'];
  const result = {};
  for (const p of panes) {
    const r = window.__pmGetPaneRect(p);
    if (r) result[p] = r;
  }
  return result;
};

// ============================================================
// Init
// ============================================================

function escapeHtml(text) {
  const div = document.createElement('div');
  div.textContent = text;
  return div.innerHTML;
}

(async () => {
  try {
    const savedHeight = Number(localStorage.getItem('pm-scratch-expanded-height'));
    if (Number.isFinite(savedHeight) && savedHeight >= SCRATCH_COMPACT_HEIGHT) {
      savedScratchEditorHeight = clampScratchExpandedHeight(savedHeight);
    }
    setScratchCollapsed(localStorage.getItem('pm-scratch-collapsed') === 'true');
  } catch {
    setScratchCollapsed(false);
  }
  await loadProjects();
  ensureDefaultPane();
  renderPanes();
  await loadLayout();
  if (tabs.size === 0 && projects.size > 0) {
    const p = projects.values().next().value;
    await dispatch('select_project', { projectId: p.id });
    await dispatch('create_terminal', { command: defaultShell(), cwd: p.path, projectId: p.id });
  }
  if (!editorStateInitialized) await switchProjectEditor(activeProjectId);
})();

