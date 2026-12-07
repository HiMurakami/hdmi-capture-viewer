const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  screen,
  session,
  systemPreferences,
} = require('electron');
const { spawn, execFile } = require('child_process');
const fs = require('fs');
const path = require('path');

const APP_ID = 'com.himurakami.hdmi-capture-viewer';
const SNAP_TOP_THRESHOLD_PX = 10;
const NEW_WINDOW_CASCADE_PX = 36;

const RESOLUTIONS = {
  '4k': { width: 3840, height: 2160, label: '4K (3840×2160)' },
  '1200p': { width: 1920, height: 1200, label: 'WUXGA (1920×1200)' },
  '1600x1200': { width: 1600, height: 1200, label: 'UXGA (1600×1200)' },
  '1080p': { width: 1920, height: 1080, label: '1080p (1920×1080)' },
  '1280x800': { width: 1280, height: 800, label: 'WXGA (1280×800)' },
  '1200x800': { width: 1200, height: 800, label: '1200×800' },
  '720p': { width: 1280, height: 720, label: '720p (1280×720)' },
};

if (process.platform === 'win32') {
  app.setAppUserModelId(APP_ID);
}

// ウィンドウごとの独立コンテキスト管理 (win.id -> WindowContext)
const windowContexts = new Map();
let dragState = null;
let win32ZOrderHelper = null;
let saveSettingsTimer = null;

const DEFAULT_SLOT_SETTINGS = {
  resolution: '1080p',
  objectFit: 'contain',
  selectedDeviceId: '',
  noSignalCoverEnabled: true,
  zOrderMode: 'normal',
  isWindowLocked: false,
  isFullScreen: false,
  windowBounds: null,
};

// settingsStore.windows[slotIndex] に各ウィンドウ枠（1枚目、2枚目…）の設定を保持
let settingsStore = {
  windows: [{ ...DEFAULT_SLOT_SETTINGS }],
};
let settingsLoaded = false;

function getCtx(win) {
  if (!win || win.isDestroyed()) return null;
  return windowContexts.get(win.id) || null;
}

function getAllOpenWindows() {
  const list = [];
  for (const ctx of windowContexts.values()) {
    if (ctx.win && !ctx.win.isDestroyed()) {
      list.push(ctx);
    }
  }
  return list.sort((a, b) => a.slotIndex - b.slotIndex);
}

function allocateNextSlotIndex() {
  const usedSlots = new Set(getAllOpenWindows().map((c) => c.slotIndex));
  let idx = 0;
  while (usedSlots.has(idx)) {
    idx++;
  }
  return idx;
}

function sanitizeSlotSettings(raw) {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_SLOT_SETTINGS };
  }
  return {
    resolution: RESOLUTIONS[raw.resolution] ? raw.resolution : DEFAULT_SLOT_SETTINGS.resolution,
    objectFit: raw.objectFit === 'fill' ? 'fill' : 'contain',
    selectedDeviceId: typeof raw.selectedDeviceId === 'string' ? raw.selectedDeviceId : '',
    noSignalCoverEnabled: raw.noSignalCoverEnabled !== false,
    zOrderMode: ['normal', 'top', 'bottom'].includes(raw.zOrderMode) ? raw.zOrderMode : 'normal',
    isWindowLocked: Boolean(raw.isWindowLocked),
    isFullScreen: Boolean(raw.isFullScreen),
    windowBounds:
      raw.windowBounds &&
      typeof raw.windowBounds.width === 'number' &&
      typeof raw.windowBounds.height === 'number'
        ? {
            x: typeof raw.windowBounds.x === 'number' ? Math.round(raw.windowBounds.x) : undefined,
            y: typeof raw.windowBounds.y === 'number' ? Math.round(raw.windowBounds.y) : undefined,
            width: Math.max(320, Math.round(raw.windowBounds.width)),
            height: Math.max(180, Math.round(raw.windowBounds.height)),
          }
        : null,
  };
}

function getSettingsFilePath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function ensureSettingsLoaded() {
  if (settingsLoaded) return settingsStore;
  settingsLoaded = true;
  try {
    const filePath = getSettingsFilePath();
    if (!fs.existsSync(filePath)) {
      settingsStore = { windows: [{ ...DEFAULT_SLOT_SETTINGS }] };
      return settingsStore;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object') {
      if (Array.isArray(parsed.windows) && parsed.windows.length > 0) {
        settingsStore = {
          windows: parsed.windows.map((item) => sanitizeSlotSettings(item)),
        };
      } else {
        // v1.5.0 単一ウィンドウ形式からの互換マイグレーション
        settingsStore = {
          windows: [sanitizeSlotSettings(parsed)],
        };
      }
    }
  } catch (err) {
    console.error('Failed to load settings.json:', err);
    settingsStore = { windows: [{ ...DEFAULT_SLOT_SETTINGS }] };
  }
  return settingsStore;
}

function getSlotSettings(slotIndex, baseSlotForDefaults = 0) {
  ensureSettingsLoaded();
  if (settingsStore.windows[slotIndex]) {
    return { ...settingsStore.windows[slotIndex] };
  }
  // 新しい2枚目以降のウィンドウ初回生成時は、1枚目の表示方法・解像度設定を引き継ぎつつデバイスと座標は空にする
  const base = settingsStore.windows[baseSlotForDefaults] || DEFAULT_SLOT_SETTINGS;
  const created = {
    ...DEFAULT_SLOT_SETTINGS,
    resolution: base.resolution || DEFAULT_SLOT_SETTINGS.resolution,
    objectFit: base.objectFit || DEFAULT_SLOT_SETTINGS.objectFit,
    noSignalCoverEnabled: base.noSignalCoverEnabled !== false,
    selectedDeviceId: '',
    isFullScreen: false,
    windowBounds: null,
  };
  settingsStore.windows[slotIndex] = created;
  return { ...created };
}

function flushSaveSettingsSync() {
  if (saveSettingsTimer) {
    clearTimeout(saveSettingsTimer);
    saveSettingsTimer = null;
  }
  try {
    const filePath = getSettingsFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    // 先頭スロットの主要項目はトップレベルにも併記し後方互換性を保つ
    const primary = settingsStore.windows[0] || DEFAULT_SLOT_SETTINGS;
    const payload = {
      ...primary,
      windows: settingsStore.windows.map((s) => sanitizeSlotSettings(s)),
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to write settings.json:', err);
  }
}

function updateSlotSettings(slotIndex, patch, { immediate = false } = {}) {
  ensureSettingsLoaded();
  const prev = settingsStore.windows[slotIndex] || getSlotSettings(slotIndex);
  settingsStore.windows[slotIndex] = sanitizeSlotSettings({ ...prev, ...patch });

  if (immediate) {
    flushSaveSettingsSync();
    return;
  }
  if (saveSettingsTimer) {
    clearTimeout(saveSettingsTimer);
  }
  saveSettingsTimer = setTimeout(() => {
    saveSettingsTimer = null;
    flushSaveSettingsSync();
  }, 200);
}

function resolveRestoredWindowBounds(savedBounds, cascadeOffset = 0, referenceWindow = null) {
  if (!savedBounds || !savedBounds.width || !savedBounds.height) {
    if (referenceWindow && !referenceWindow.isDestroyed()) {
      const refBounds = referenceWindow.getBounds();
      const display = screen.getDisplayMatching(refBounds);
      const wa = display.workArea;
      const w = Math.min(Math.max(320, refBounds.width), Math.round(wa.width * 0.9));
      const h = Math.min(Math.max(180, refBounds.height), Math.round(wa.height * 0.9));
      const x = Math.min(refBounds.x + NEW_WINDOW_CASCADE_PX, wa.x + wa.width - w);
      const y = Math.min(refBounds.y + NEW_WINDOW_CASCADE_PX, wa.y + wa.height - h);
      return { x: Math.max(wa.x, x), y: Math.max(wa.y, y), width: w, height: h };
    }
    if (cascadeOffset > 0) {
      const wa = screen.getPrimaryDisplay().workArea;
      const w = Math.min(1280, Math.round(wa.width * 0.9));
      const h = Math.min(720, Math.round(wa.height * 0.9));
      const baseX = Math.round(wa.x + (wa.width - w) / 2);
      const baseY = Math.round(wa.y + (wa.height - h) / 2);
      return {
        x: Math.min(baseX + cascadeOffset, wa.x + wa.width - w),
        y: Math.min(baseY + cascadeOffset, wa.y + wa.height - h),
        width: w,
        height: h,
      };
    }
    return { width: 1280, height: 720 };
  }

  const width = Math.max(320, savedBounds.width);
  const height = Math.max(180, savedBounds.height);

  if (typeof savedBounds.x !== 'number' || typeof savedBounds.y !== 'number') {
    return { width, height };
  }

  // 外部モニター取り外し時に画面外へ消えないよう、いずれかのディスプレイ作業領域と重なるか検証
  const displays = screen.getAllDisplays();
  const visibleOnAnyDisplay = displays.some((d) => {
    const wa = d.workArea;
    const overlapX =
      Math.min(savedBounds.x + width, wa.x + wa.width) - Math.max(savedBounds.x, wa.x);
    const overlapY =
      Math.min(savedBounds.y + height, wa.y + wa.height) - Math.max(savedBounds.y, wa.y);
    return overlapX >= 100 && overlapY >= 60;
  });

  if (!visibleOnAnyDisplay) {
    return { width, height };
  }

  return { x: savedBounds.x, y: savedBounds.y, width, height };
}

function getWindowIconPath() {
  return path.join(
    __dirname,
    'build',
    process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  );
}

// Windows向け: ネイティブアドオン不要で user32.dll SetWindowPos (HWND_BOTTOM / HWND_NOTOPMOST) を高速実行する常駐ヘルパー
function ensureWin32ZOrderHelper() {
  if (process.platform !== 'win32') return null;
  if (win32ZOrderHelper && !win32ZOrderHelper.killed) {
    return win32ZOrderHelper;
  }

  const psScript = [
    'Add-Type -Namespace Win32 -Name ZOrder -MemberDefinition \'[DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);\'',
    'while (($line = [Console]::In.ReadLine()) -ne $null) {',
    '  $p = $line.Split(" ")',
    '  if ($p.Length -ge 2) {',
    '    [Win32.ZOrder]::SetWindowPos([IntPtr]::new([long]$p[0]), [IntPtr]::new([long]$p[1]), 0, 0, 0, 0, 0x0013) | Out-Null',
    '  }',
    '}',
  ].join('\n');

  try {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', psScript],
      {
        windowsHide: true,
        stdio: ['pipe', 'ignore', 'ignore'],
      }
    );
    child.on('error', () => {
      win32ZOrderHelper = null;
    });
    child.on('exit', () => {
      if (win32ZOrderHelper === child) {
        win32ZOrderHelper = null;
      }
    });
    win32ZOrderHelper = child;
    return child;
  } catch (err) {
    console.error('Failed to start Win32 Z-order helper:', err);
    return null;
  }
}

function getWin32HwndString(win) {
  const buf = win.getNativeWindowHandle();
  if (buf.length >= 8) {
    return buf.readBigInt64LE(0).toString();
  }
  return buf.readInt32LE(0).toString();
}

function setPlatformBottomMode(win, enableBottom) {
  if (!win || win.isDestroyed()) return;

  if (process.platform === 'win32') {
    const helper = ensureWin32ZOrderHelper();
    if (helper && helper.stdin && !helper.stdin.destroyed) {
      const hwnd = getWin32HwndString(win);
      helper.stdin.write(`${hwnd} ${enableBottom ? '1' : '0'}\n`);
    }
  } else if (process.platform === 'darwin') {
    if (enableBottom) {
      win.setAlwaysOnTop(true, 'normal', -1);
    } else {
      win.setAlwaysOnTop(false);
    }
  } else if (process.platform === 'linux') {
    try {
      const xid = win.getNativeWindowHandle().readUInt32LE(0).toString();
      execFile('wmctrl', ['-i', '-r', xid, '-b', `${enableBottom ? 'add' : 'remove'},below`], () => {});
    } catch (_) {}
  }
}

function syncWindowZOrder(win) {
  const ctx = getCtx(win);
  if (!ctx) return;

  if (ctx.zOrderMode === 'top') {
    if (process.platform === 'darwin') {
      win.setAlwaysOnTop(true, 'floating');
    } else if (process.platform === 'win32') {
      win.setAlwaysOnTop(true, 'screen-saver');
    } else {
      win.setAlwaysOnTop(true);
    }
    return;
  }

  if (ctx.zOrderMode === 'bottom') {
    if (process.platform !== 'darwin') {
      win.setAlwaysOnTop(false);
    }
    setPlatformBottomMode(win, true);
    return;
  }

  // zOrderMode === 'normal'
  if (process.platform === 'win32' && ctx.isCustomFullScreen) {
    win.setAlwaysOnTop(true, 'screen-saver');
  } else {
    win.setAlwaysOnTop(false);
    if (process.platform === 'linux') {
      setPlatformBottomMode(win, false);
    }
  }
}

function applySizeLockIfNeeded(win) {
  const ctx = getCtx(win);
  if (!ctx) return;

  if (ctx.isWindowLocked) {
    const bounds = win.getBounds();
    win.setMinimumSize(bounds.width, bounds.height);
    win.setMaximumSize(bounds.width, bounds.height);
    if (process.platform === 'darwin') {
      win.setMovable(false);
    }
  } else {
    win.setMinimumSize(320, 180);
    win.setMaximumSize(0, 0);
    if (process.platform === 'darwin') {
      win.setMovable(true);
    }
  }
}

function withUnlockedSize(win, fn) {
  const ctx = getCtx(win);
  if (!ctx) return;
  if (ctx.isWindowLocked) {
    win.setMinimumSize(320, 180);
    win.setMaximumSize(0, 0);
  }
  try {
    fn();
  } finally {
    if (ctx.isWindowLocked) {
      applySizeLockIfNeeded(win);
    }
  }
}

async function setupMediaPermissions() {
  if (process.platform === 'darwin') {
    const status = systemPreferences.getMediaAccessStatus('camera');
    if (status === 'not-determined') {
      try {
        await systemPreferences.askForMediaAccess('camera');
      } catch (err) {
        console.error('Failed to request camera access:', err);
      }
    }
  }

  session.defaultSession.setPermissionCheckHandler((_webContents, permission) => {
    return permission === 'media';
  });

  session.defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(permission === 'media');
  });
}

function fitSizeToWorkArea(targetWidth, targetHeight, workArea) {
  const maxW = Math.floor(workArea.width * 0.92);
  const maxH = Math.floor(workArea.height * 0.92);
  const scale = Math.min(1, maxW / targetWidth, maxH / targetHeight);
  return {
    width: Math.max(320, Math.round(targetWidth * scale)),
    height: Math.max(180, Math.round(targetHeight * scale)),
  };
}

function isWindowExpanded(win) {
  const ctx = getCtx(win);
  if (!ctx) return false;
  return (
    ctx.isCustomFullScreen ||
    win.isMaximized() ||
    win.isFullScreen() ||
    (process.platform === 'darwin' && win.isSimpleFullScreen())
  );
}

function captureCurrentNormalBounds(win) {
  const ctx = getCtx(win);
  if (!ctx || isWindowExpanded(win) || win.isMinimized()) return;
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  if (
    bounds.width < display.workArea.width * 0.96 ||
    bounds.height < display.workArea.height * 0.96
  ) {
    ctx.normalSize = { width: bounds.width, height: bounds.height };
    ctx.normalPosition = { x: bounds.x, y: bounds.y };
    updateSlotSettings(ctx.slotIndex, {
      windowBounds: {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      },
    });
  }
}

function sendWindowState(win) {
  const ctx = getCtx(win);
  if (!ctx) return;
  win.webContents.send('window-state-changed', {
    isExpanded: isWindowExpanded(win),
    isLocked: ctx.isWindowLocked,
  });
}

function sendSnapPreview(win, active) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('snap-preview-changed', Boolean(active));
}

function enterCustomFullScreen(win, targetDisplay) {
  const ctx = getCtx(win);
  if (!ctx || ctx.isApplyingWindowBounds) return;
  ctx.isApplyingWindowBounds = true;
  const savedNormal = { ...ctx.normalSize };

  try {
    const display = targetDisplay || screen.getDisplayMatching(win.getBounds());

    withUnlockedSize(win, () => {
      if (process.platform === 'darwin') {
        if (win.isFullScreen()) win.setFullScreen(false);
        if (win.isMaximized()) win.unmaximize();
        win.setBounds({
          x: display.workArea.x + 20,
          y: display.workArea.y + 20,
          width: Math.min(savedNormal.width || 1280, display.workArea.width - 40),
          height: Math.min(savedNormal.height || 720, display.workArea.height - 40),
        });
        ctx.isCustomFullScreen = true;
        win.setSimpleFullScreen(true);
        syncWindowZOrder(win);
      } else if (process.platform === 'linux') {
        if (win.isMaximized()) win.unmaximize();
        ctx.isCustomFullScreen = true;
        win.setFullScreen(true);
        syncWindowZOrder(win);
      } else {
        if (win.isFullScreen()) win.setFullScreen(false);
        if (win.isMaximized()) win.unmaximize();
        ctx.isCustomFullScreen = true;
        syncWindowZOrder(win);
        win.setBounds({
          x: display.bounds.x,
          y: display.bounds.y,
          width: display.bounds.width,
          height: display.bounds.height,
        });
      }
    });
  } finally {
    ctx.normalSize = savedNormal;
    ctx.isApplyingWindowBounds = false;
    updateSlotSettings(ctx.slotIndex, { isFullScreen: true });
    sendSnapPreview(win, false);
    sendWindowState(win);
  }
}

function exitCustomFullScreen(win) {
  const ctx = getCtx(win);
  if (!ctx || ctx.isApplyingWindowBounds) return;
  ctx.isApplyingWindowBounds = true;
  const savedNormal = { ...ctx.normalSize };

  try {
    const display = screen.getDisplayMatching(win.getBounds());
    const workArea = display.workArea;

    withUnlockedSize(win, () => {
      if (process.platform === 'darwin' && win.isSimpleFullScreen()) {
        win.setSimpleFullScreen(false);
      }
      if (win.isFullScreen()) {
        win.setFullScreen(false);
      }
      if (win.isMaximized()) {
        win.unmaximize();
      }

      ctx.isCustomFullScreen = false;
      syncWindowZOrder(win);

      const restoreWidth = Math.max(
        320,
        Math.min(savedNormal.width || 1280, Math.round(workArea.width * 0.9))
      );
      const restoreHeight = Math.max(
        180,
        Math.min(savedNormal.height || 720, Math.round(workArea.height * 0.9))
      );
      const x = Math.round(workArea.x + (workArea.width - restoreWidth) / 2);
      const y = Math.round(workArea.y + (workArea.height - restoreHeight) / 2);

      win.setBounds({ x, y, width: restoreWidth, height: restoreHeight });
    });
  } finally {
    ctx.normalSize = savedNormal;
    ctx.isApplyingWindowBounds = false;
    updateSlotSettings(ctx.slotIndex, { isFullScreen: false });
    captureCurrentNormalBounds(win);
    sendSnapPreview(win, false);
    sendWindowState(win);
  }
}

function toggleFullScreenWindow(win) {
  if (!win || win.isDestroyed()) return;
  if (isWindowExpanded(win)) {
    exitCustomFullScreen(win);
  } else {
    enterCustomFullScreen(win);
  }
}

function applyResolutionWindowSize(win, resolutionKey) {
  const ctx = getCtx(win);
  if (!ctx) return;
  const target = RESOLUTIONS[resolutionKey] || RESOLUTIONS['1080p'];
  const currentBounds = win.getBounds();
  const display = screen.getDisplayMatching(currentBounds);
  const fitted = fitSizeToWorkArea(target.width, target.height, display.workArea);

  ctx.normalSize = { width: fitted.width, height: fitted.height };

  if (!isWindowExpanded(win)) {
    ctx.isApplyingWindowBounds = true;
    try {
      const centerX = currentBounds.x + Math.round(currentBounds.width / 2);
      const centerY = currentBounds.y + Math.round(currentBounds.height / 2);
      const x = Math.max(
        display.workArea.x,
        Math.min(
          centerX - Math.round(fitted.width / 2),
          display.workArea.x + display.workArea.width - fitted.width
        )
      );
      const y = Math.max(
        display.workArea.y,
        Math.min(
          centerY - Math.round(fitted.height / 2),
          display.workArea.y + display.workArea.height - fitted.height
        )
      );

      withUnlockedSize(win, () => {
        win.setBounds({
          x,
          y,
          width: fitted.width,
          height: fitted.height,
        });
      });
    } finally {
      ctx.isApplyingWindowBounds = false;
    }
  }
}

function getDevicesUsedByOtherWindows(excludeWinId) {
  const used = [];
  for (const [id, ctx] of windowContexts.entries()) {
    if (id !== excludeWinId && ctx.win && !ctx.win.isDestroyed() && ctx.activeDeviceId) {
      used.push({
        deviceId: ctx.activeDeviceId,
        slotIndex: ctx.slotIndex,
      });
    }
  }
  return used;
}

function createWindow(options = {}) {
  const { referenceWindow = null, preferredDeviceId = '' } = options;
  const slotIndex = allocateNextSlotIndex();
  const refCtx = referenceWindow ? getCtx(referenceWindow) : null;
  const restored = getSlotSettings(slotIndex, refCtx ? refCtx.slotIndex : 0);

  if (preferredDeviceId) {
    restored.selectedDeviceId = preferredDeviceId;
  }

  // 新しく追加で開いた2枚目以降のウィンドウで未保存または親ウィンドウが全画面中の場合は通常ウィンドウでカスケード表示
  const cascadeOffset = slotIndex * NEW_WINDOW_CASCADE_PX;
  const refForCascade =
    referenceWindow && !referenceWindow.isDestroyed() && !isWindowExpanded(referenceWindow)
      ? referenceWindow
      : null;
  const initialBounds = resolveRestoredWindowBounds(
    restored.windowBounds,
    cascadeOffset,
    refForCascade
  );

  const windowTitle =
    slotIndex === 0 ? 'HDMI Capture Viewer' : `HDMI Capture Viewer (${slotIndex + 1})`;

  const windowOptions = {
    title: windowTitle,
    width: initialBounds.width,
    height: initialBounds.height,
    minWidth: 320,
    minHeight: 180,
    frame: false,
    roundedCorners: false,
    resizable: true,
    maximizable: true,
    minimizable: true,
    fullscreenable: true,
    thickFrame: true,
    hasShadow: true,
    skipTaskbar: false,
    backgroundColor: '#000000',
    icon: getWindowIconPath(),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  };

  if (typeof initialBounds.x === 'number' && typeof initialBounds.y === 'number') {
    windowOptions.x = initialBounds.x;
    windowOptions.y = initialBounds.y;
  }

  const win = new BrowserWindow(windowOptions);

  const ctx = {
    slotIndex,
    win,
    normalSize: { width: initialBounds.width, height: initialBounds.height },
    normalPosition:
      typeof initialBounds.x === 'number' && typeof initialBounds.y === 'number'
        ? { x: initialBounds.x, y: initialBounds.y }
        : null,
    isCustomFullScreen: false,
    zOrderMode: restored.zOrderMode,
    isWindowLocked: restored.isWindowLocked,
    isContextMenuOpen: false,
    isApplyingWindowBounds: false,
    activeDeviceId: restored.selectedDeviceId || '',
    preferredDeviceOverride: preferredDeviceId || '',
  };

  windowContexts.set(win.id, ctx);
  win.setMenuBarVisibility(false);

  // 初回スロットのみ前回全画面状態を自動復元（2枚目以降の追加窓は操作しやすい通常窓で開く）
  if (restored.isFullScreen && slotIndex === 0 && !referenceWindow) {
    enterCustomFullScreen(win);
  } else {
    syncWindowZOrder(win);
  }
  if (ctx.isWindowLocked) {
    applySizeLockIfNeeded(win);
  }

  const scheduleBoundsCapture = () => {
    const currentCtx = getCtx(win);
    if (
      !currentCtx ||
      currentCtx.isApplyingWindowBounds ||
      currentCtx.isWindowLocked ||
      (dragState && dragState.win === win)
    ) {
      return;
    }
    setTimeout(() => {
      const latestCtx = getCtx(win);
      if (
        !latestCtx ||
        latestCtx.isApplyingWindowBounds ||
        latestCtx.isWindowLocked ||
        (dragState && dragState.win === win)
      ) {
        return;
      }
      captureCurrentNormalBounds(win);
    }, 80);
  };

  win.on('resize', scheduleBoundsCapture);
  win.on('move', scheduleBoundsCapture);

  win.on('maximize', () => {
    const currentCtx = getCtx(win);
    if (!currentCtx || currentCtx.isApplyingWindowBounds) return;
    if (currentCtx.isWindowLocked) {
      win.unmaximize();
      return;
    }
    const display = screen.getDisplayMatching(win.getBounds());
    setImmediate(() => {
      if (!win.isDestroyed() && win.isMaximized()) {
        enterCustomFullScreen(win, display);
      }
    });
  });

  win.on('enter-full-screen', () => {
    const currentCtx = getCtx(win);
    if (!currentCtx) return;
    if (process.platform === 'win32' && !currentCtx.isApplyingWindowBounds) {
      const display = screen.getDisplayMatching(win.getBounds());
      setImmediate(() => {
        if (!win.isDestroyed() && win.isFullScreen()) {
          enterCustomFullScreen(win, display);
        }
      });
    } else {
      sendWindowState(win);
    }
  });

  win.on('leave-full-screen', () => {
    const currentCtx = getCtx(win);
    if (!currentCtx) return;
    if (!currentCtx.isApplyingWindowBounds) {
      currentCtx.isCustomFullScreen = false;
      updateSlotSettings(currentCtx.slotIndex, { isFullScreen: false });
    }
    sendWindowState(win);
  });

  win.on('focus', () => {
    const currentCtx = getCtx(win);
    if (!currentCtx) return;
    if (currentCtx.zOrderMode === 'bottom') {
      if (!currentCtx.isContextMenuOpen && process.platform === 'win32') {
        setTimeout(() => {
          const latestCtx = getCtx(win);
          if (latestCtx && latestCtx.zOrderMode === 'bottom' && !latestCtx.isContextMenuOpen) {
            setPlatformBottomMode(win, true);
          }
        }, 30);
      }
      return;
    }
    if (
      process.platform === 'win32' &&
      currentCtx.isCustomFullScreen &&
      currentCtx.zOrderMode === 'normal'
    ) {
      syncWindowZOrder(win);
    }
  });

  win.on('blur', () => {
    const currentCtx = getCtx(win);
    if (!currentCtx) return;
    if (currentCtx.zOrderMode === 'bottom' && process.platform === 'win32') {
      setPlatformBottomMode(win, true);
      return;
    }
    if (
      process.platform === 'win32' &&
      currentCtx.isCustomFullScreen &&
      currentCtx.zOrderMode === 'normal'
    ) {
      const cursor = screen.getCursorScreenPoint();
      const cursorDisplay = screen.getDisplayNearestPoint(cursor);
      const windowDisplay = screen.getDisplayMatching(win.getBounds());
      if (cursorDisplay.id === windowDisplay.id) {
        win.setAlwaysOnTop(false);
      }
    }
  });

  win.webContents.on('did-finish-load', () => sendWindowState(win));

  win.loadFile(path.join(__dirname, 'index.html'));

  win.on('close', () => {
    const currentCtx = getCtx(win);
    if (!currentCtx || win.isDestroyed()) return;
    const expanded = isWindowExpanded(win);
    let boundsToSave = null;
    if (!expanded && !win.isMinimized()) {
      const b = win.getBounds();
      boundsToSave = { x: b.x, y: b.y, width: b.width, height: b.height };
    } else if (currentCtx.normalPosition && currentCtx.normalSize) {
      boundsToSave = {
        x: currentCtx.normalPosition.x,
        y: currentCtx.normalPosition.y,
        width: currentCtx.normalSize.width,
        height: currentCtx.normalSize.height,
      };
    }

    const patch = {
      isFullScreen: expanded,
      zOrderMode: currentCtx.zOrderMode,
      isWindowLocked: currentCtx.isWindowLocked,
    };
    if (boundsToSave) {
      patch.windowBounds = boundsToSave;
    }
    updateSlotSettings(currentCtx.slotIndex, patch, { immediate: true });
  });

  win.on('closed', () => {
    if (dragState && dragState.win === win) {
      dragState = null;
    }
    windowContexts.delete(win.id);
  });

  return win;
}

ipcMain.handle('get-settings', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const ctx = getCtx(win);
  const slotIndex = ctx ? ctx.slotIndex : 0;
  const slotSettings = getSlotSettings(slotIndex);

  if (ctx && ctx.preferredDeviceOverride) {
    slotSettings.selectedDeviceId = ctx.preferredDeviceOverride;
    ctx.preferredDeviceOverride = '';
  }

  const usedByOthers = getDevicesUsedByOtherWindows(win ? win.id : -1).map((u) => u.deviceId);
  return {
    ...slotSettings,
    slotIndex,
    excludeDeviceIds: usedByOthers,
  };
});

ipcMain.on('save-settings', (event, partial = {}) => {
  if (!partial || typeof partial !== 'object') return;
  const win = BrowserWindow.fromWebContents(event.sender);
  const ctx = getCtx(win);
  if (!ctx) return;

  const patch = {};
  if (typeof partial.resolution === 'string' && RESOLUTIONS[partial.resolution]) {
    patch.resolution = partial.resolution;
  }
  if (partial.objectFit === 'contain' || partial.objectFit === 'fill') {
    patch.objectFit = partial.objectFit;
  }
  if (typeof partial.selectedDeviceId === 'string') {
    patch.selectedDeviceId = partial.selectedDeviceId;
    ctx.activeDeviceId = partial.selectedDeviceId;
  }
  if (typeof partial.noSignalCoverEnabled === 'boolean') {
    patch.noSignalCoverEnabled = partial.noSignalCoverEnabled;
  }
  if (Object.keys(patch).length > 0) {
    updateSlotSettings(ctx.slotIndex, patch);
  }
});

ipcMain.on('open-new-window', (event, payload = {}) => {
  const senderWin = BrowserWindow.fromWebContents(event.sender);
  createWindow({
    referenceWindow: senderWin,
    preferredDeviceId:
      payload && typeof payload.deviceId === 'string' ? payload.deviceId : '',
  });
});

// 通常ウィンドウのドラッグ開始
ipcMain.on('window-drag-start', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const ctx = getCtx(win);
  if (!ctx || ctx.isWindowLocked || isWindowExpanded(win)) {
    dragState = null;
    return;
  }

  dragState = {
    win,
    startCursor: screen.getCursorScreenPoint(),
    startBounds: win.getBounds(),
    snapCandidate: false,
  };
});

// 全画面状態からドラッグで掴んだ際、即座に小さいウィンドウに戻してカーソル下に配置し移動を開始する
ipcMain.on('restore-and-drag-start', (event, payload = {}) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const ctx = getCtx(win);
  if (!ctx || ctx.isWindowLocked) return;

  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const workArea = display.workArea;

  const maxRestoreW = Math.round(workArea.width * 0.85);
  const maxRestoreH = Math.round(workArea.height * 0.85);
  const restoreWidth = Math.max(320, Math.min(ctx.normalSize.width || 1280, maxRestoreW));
  const restoreHeight = Math.max(180, Math.min(ctx.normalSize.height || 720, maxRestoreH));

  const ratioX =
    typeof payload.ratioX === 'number' ? Math.max(0.1, Math.min(0.9, payload.ratioX)) : 0.5;
  const ratioY =
    typeof payload.ratioY === 'number' ? Math.max(0.05, Math.min(0.85, payload.ratioY)) : 0.15;

  const newBounds = {
    x: Math.round(cursor.x - restoreWidth * ratioX),
    y: Math.round(cursor.y - restoreHeight * ratioY),
    width: restoreWidth,
    height: restoreHeight,
  };

  ctx.isApplyingWindowBounds = true;
  try {
    if (process.platform === 'darwin' && win.isSimpleFullScreen()) {
      win.setSimpleFullScreen(false);
    }
    if (win.isFullScreen()) {
      win.setFullScreen(false);
    }
    if (win.isMaximized()) {
      win.unmaximize();
    }

    ctx.isCustomFullScreen = false;
    syncWindowZOrder(win);
    win.setBounds(newBounds);

    dragState = {
      win,
      startCursor: cursor,
      startBounds: newBounds,
      snapCandidate: false,
    };
  } finally {
    ctx.isApplyingWindowBounds = false;
    updateSlotSettings(ctx.slotIndex, { isFullScreen: false });
    sendSnapPreview(win, false);
    sendWindowState(win);
  }
});

ipcMain.on('window-drag-move', () => {
  if (!dragState || !dragState.win || dragState.win.isDestroyed()) {
    dragState = null;
    return;
  }
  const ctx = getCtx(dragState.win);
  if (!ctx || ctx.isWindowLocked) {
    dragState = null;
    return;
  }

  const cursor = screen.getCursorScreenPoint();
  const dx = cursor.x - dragState.startCursor.x;
  const dy = cursor.y - dragState.startCursor.y;

  dragState.win.setBounds({
    x: dragState.startBounds.x + dx,
    y: dragState.startBounds.y + dy,
    width: dragState.startBounds.width,
    height: dragState.startBounds.height,
  });

  if (ctx.zOrderMode === 'bottom' && process.platform === 'win32') {
    setPlatformBottomMode(dragState.win, true);
  }

  const display = screen.getDisplayNearestPoint(cursor);
  const willSnap = cursor.y <= display.bounds.y + SNAP_TOP_THRESHOLD_PX;
  if (willSnap !== dragState.snapCandidate) {
    dragState.snapCandidate = willSnap;
    sendSnapPreview(dragState.win, willSnap);
  }
});

ipcMain.on('window-drag-end', () => {
  if (!dragState || !dragState.win || dragState.win.isDestroyed()) {
    dragState = null;
    return;
  }

  const win = dragState.win;
  const ctx = getCtx(win);
  const shouldSnap = dragState.snapCandidate;
  dragState = null;

  sendSnapPreview(win, false);
  if (!ctx) return;

  if (!ctx.isWindowLocked) {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    if (shouldSnap || cursor.y <= display.bounds.y + SNAP_TOP_THRESHOLD_PX) {
      enterCustomFullScreen(win, display);
      return;
    }
  }

  captureCurrentNormalBounds(win);

  if (ctx.zOrderMode === 'bottom') {
    syncWindowZOrder(win);
  }
});

ipcMain.on('toggle-maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const ctx = getCtx(win);
  if (!ctx || ctx.isWindowLocked) return;
  toggleFullScreenWindow(win);
});

ipcMain.on('show-context-menu', (event, state = {}) => {
  if (dragState && dragState.win && !dragState.win.isDestroyed()) {
    sendSnapPreview(dragState.win, false);
  }
  dragState = null;

  const win = BrowserWindow.fromWebContents(event.sender);
  const ctx = getCtx(win);
  if (!ctx) return;

  const devices = Array.isArray(state.devices) ? state.devices : [];
  const resolution = RESOLUTIONS[state.resolution] ? state.resolution : '1080p';
  const objectFit = state.objectFit === 'fill' ? 'fill' : 'contain';
  const selectedDeviceId = state.selectedDeviceId || '';
  const noSignalCoverEnabled = state.noSignalCoverEnabled !== false;
  const hasCustomNoSignal = Boolean(state.hasCustomNoSignal);
  const isExpanded = isWindowExpanded(win);

  const usedByOthersMap = new Map(
    getDevicesUsedByOtherWindows(win.id).map((u) => [u.deviceId, u.slotIndex])
  );
  const openWindowCount = getAllOpenWindows().length;

  const deviceMenuItems =
    devices.length > 0
      ? [
          ...devices.map((device, index) => {
            const baseLabel = device.label || `ビデオデバイス ${index + 1}`;
            const otherSlot = usedByOthersMap.get(device.deviceId);
            const suffix =
              typeof otherSlot === 'number' ? ` （ウィンドウ ${otherSlot + 1} で使用中）` : '';
            return {
              label: `${baseLabel}${suffix}`,
              type: 'radio',
              checked: device.deviceId === selectedDeviceId,
              click: () => {
                ctx.activeDeviceId = device.deviceId;
                updateSlotSettings(ctx.slotIndex, { selectedDeviceId: device.deviceId });
                win.webContents.send('set-device', device.deviceId);
              },
            };
          }),
          ...(devices.length > 1
            ? [
                { type: 'separator' },
                {
                  label: '別のデバイスを新しいウィンドウで開く',
                  submenu: devices.map((device, index) => {
                    const baseLabel = device.label || `ビデオデバイス ${index + 1}`;
                    const inUseHere = device.deviceId === selectedDeviceId;
                    const otherSlot = usedByOthersMap.get(device.deviceId);
                    const tag = inUseHere
                      ? ' （現在のウィンドウ）'
                      : typeof otherSlot === 'number'
                      ? ` （ウィンドウ ${otherSlot + 1} で使用中）`
                      : '';
                    return {
                      label: `${baseLabel}${tag}`,
                      click: () => {
                        createWindow({
                          referenceWindow: win,
                          preferredDeviceId: device.deviceId,
                        });
                      },
                    };
                  }),
                },
              ]
            : []),
          { type: 'separator' },
          {
            label: 'デバイス一覧を再読み込み',
            click: () => {
              win.webContents.send('refresh-devices');
            },
          },
        ]
      : [
          {
            label: 'ビデオキャプチャデバイスが見つかりません',
            enabled: false,
          },
          { type: 'separator' },
          {
            label: 'デバイス一覧を再読み込み',
            click: () => {
              win.webContents.send('refresh-devices');
            },
          },
        ];

  const resolutionMenuItems = Object.entries(RESOLUTIONS).map(([key, info]) => ({
    label: info.label,
    type: 'radio',
    checked: resolution === key,
    click: () => {
      applyResolutionWindowSize(win, key);
      captureCurrentNormalBounds(win);
      updateSlotSettings(ctx.slotIndex, { resolution: key });
      win.webContents.send('set-resolution', key);
    },
  }));

  const closeMenuItems =
    openWindowCount > 1
      ? [
          {
            label: 'このウィンドウを閉じる',
            accelerator: 'CmdOrCtrl+W',
            click: () => {
              win.close();
            },
          },
          {
            label: 'すべてのウィンドウを終了',
            click: () => {
              app.quit();
            },
          },
        ]
      : [
          {
            label: 'アプリ終了',
            click: () => {
              app.quit();
            },
          },
        ];

  const menu = Menu.buildFromTemplate([
    {
      label: '新しいウィンドウを開く',
      accelerator: 'CmdOrCtrl+N',
      click: () => {
        createWindow({ referenceWindow: win });
      },
    },
    { type: 'separator' },
    {
      label: '解像度',
      submenu: resolutionMenuItems,
    },
    {
      label: '入力デバイス',
      submenu: deviceMenuItems,
    },
    {
      label: '映像の表示方法',
      submenu: [
        {
          label: 'アスペクト比維持 (contain)',
          type: 'radio',
          checked: objectFit === 'contain',
          click: () => {
            updateSlotSettings(ctx.slotIndex, { objectFit: 'contain' });
            win.webContents.send('set-object-fit', 'contain');
          },
        },
        {
          label: '引き伸ばし (fill)',
          type: 'radio',
          checked: objectFit === 'fill',
          click: () => {
            updateSlotSettings(ctx.slotIndex, { objectFit: 'fill' });
            win.webContents.send('set-object-fit', 'fill');
          },
        },
      ],
    },
    {
      label: '無信号画面の差し替え',
      submenu: [
        {
          label: '無信号時に専用画面を表示',
          type: 'checkbox',
          checked: noSignalCoverEnabled,
          click: () => {
            win.webContents.send('toggle-no-signal-cover');
          },
        },
        { type: 'separator' },
        {
          label: '現在の映像を無信号パターンとして記憶',
          click: () => {
            win.webContents.send('capture-no-signal-reference');
          },
        },
        {
          label: '記憶したパターンをリセット',
          enabled: hasCustomNoSignal,
          click: () => {
            win.webContents.send('reset-no-signal-reference');
          },
        },
      ],
    },
    { type: 'separator' },
    {
      label: '常に最前面に表示',
      type: 'checkbox',
      checked: ctx.zOrderMode === 'top',
      click: () => {
        const wasBottom = ctx.zOrderMode === 'bottom';
        ctx.zOrderMode = ctx.zOrderMode === 'top' ? 'normal' : 'top';
        if (wasBottom) {
          setPlatformBottomMode(win, false);
        }
        syncWindowZOrder(win);
        updateSlotSettings(ctx.slotIndex, { zOrderMode: ctx.zOrderMode });
        win.webContents.send('z-order-changed', ctx.zOrderMode);
      },
    },
    {
      label: '最背面に配置',
      type: 'checkbox',
      checked: ctx.zOrderMode === 'bottom',
      click: () => {
        if (ctx.zOrderMode === 'bottom') {
          ctx.zOrderMode = 'normal';
          setPlatformBottomMode(win, false);
        } else {
          ctx.zOrderMode = 'bottom';
        }
        syncWindowZOrder(win);
        updateSlotSettings(ctx.slotIndex, { zOrderMode: ctx.zOrderMode });
        win.webContents.send('z-order-changed', ctx.zOrderMode);
      },
    },
    {
      label: '画面を固定（左クリック・ドラッグ無効）',
      type: 'checkbox',
      checked: ctx.isWindowLocked,
      click: () => {
        ctx.isWindowLocked = !ctx.isWindowLocked;
        applySizeLockIfNeeded(win);
        updateSlotSettings(ctx.slotIndex, { isWindowLocked: ctx.isWindowLocked });
        sendWindowState(win);
        win.webContents.send('lock-changed', ctx.isWindowLocked);
      },
    },
    { type: 'separator' },
    {
      label: isExpanded ? '元のサイズに戻す' : '全画面表示',
      click: () => {
        toggleFullScreenWindow(win);
      },
    },
    {
      label: '最小化',
      click: () => {
        if (isWindowExpanded(win)) {
          exitCustomFullScreen(win);
        }
        win.minimize();
      },
    },
    { type: 'separator' },
    ...closeMenuItems,
  ]);

  ctx.isContextMenuOpen = true;
  menu.popup({
    window: win,
    callback: () => {
      ctx.isContextMenuOpen = false;
      if (ctx.zOrderMode === 'bottom' && !win.isDestroyed()) {
        setTimeout(() => {
          if (ctx.zOrderMode === 'bottom' && !win.isDestroyed()) {
            setPlatformBottomMode(win, true);
          }
        }, 30);
      }
    },
  });
});

app.on('will-quit', () => {
  flushSaveSettingsSync();
  if (win32ZOrderHelper && !win32ZOrderHelper.killed) {
    try {
      win32ZOrderHelper.kill();
    } catch (_) {}
    win32ZOrderHelper = null;
  }
});

const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  // アプリのアイコンやexeをもう一度起動した時は、新しいウィンドウを追加で開く
  app.on('second-instance', () => {
    const existing = getAllOpenWindows();
    const refWin = existing.length > 0 ? existing[existing.length - 1].win : null;
    const newWin = createWindow({ referenceWindow: refWin });
    newWin.focus();
  });

  app.whenReady().then(async () => {
    await setupMediaPermissions();

    if (process.platform === 'darwin' && app.dock) {
      app.dock.setMenu(
        Menu.buildFromTemplate([
          {
            label: '新しいウィンドウを開く',
            click: () => {
              const existing = getAllOpenWindows();
              const refWin = existing.length > 0 ? existing[existing.length - 1].win : null;
              createWindow({ referenceWindow: refWin });
            },
          },
        ])
      );
    }

    createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        createWindow();
      }
    });
  });
}

app.on('window-all-closed', () => {
  app.quit();
});
