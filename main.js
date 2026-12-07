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

let mainWindow = null;
let dragState = null;
let normalSize = { width: 1280, height: 720 };
let normalPosition = null; // { x, y } | null
let isCustomFullScreen = false;
let zOrderMode = 'normal'; // 'normal' | 'top' | 'bottom'
let isWindowLocked = false;
let isContextMenuOpen = false;
let isApplyingWindowBounds = false;
let win32ZOrderHelper = null;
let saveSettingsTimer = null;

const DEFAULT_SETTINGS = {
  resolution: '1080p',
  objectFit: 'contain',
  selectedDeviceId: '',
  noSignalCoverEnabled: true,
  zOrderMode: 'normal',
  isWindowLocked: false,
  isFullScreen: false,
  windowBounds: null,
};

let persistedSettings = { ...DEFAULT_SETTINGS };

function getSettingsFilePath() {
  return path.join(app.getPath('userData'), 'settings.json');
}

function loadPersistedSettings() {
  try {
    const filePath = getSettingsFilePath();
    if (!fs.existsSync(filePath)) {
      persistedSettings = { ...DEFAULT_SETTINGS };
      return persistedSettings;
    }
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      persistedSettings = { ...DEFAULT_SETTINGS };
      return persistedSettings;
    }

    persistedSettings = {
      resolution: RESOLUTIONS[parsed.resolution] ? parsed.resolution : DEFAULT_SETTINGS.resolution,
      objectFit: parsed.objectFit === 'fill' ? 'fill' : 'contain',
      selectedDeviceId:
        typeof parsed.selectedDeviceId === 'string' ? parsed.selectedDeviceId : '',
      noSignalCoverEnabled: parsed.noSignalCoverEnabled !== false,
      zOrderMode: ['normal', 'top', 'bottom'].includes(parsed.zOrderMode)
        ? parsed.zOrderMode
        : 'normal',
      isWindowLocked: Boolean(parsed.isWindowLocked),
      isFullScreen: Boolean(parsed.isFullScreen),
      windowBounds:
        parsed.windowBounds &&
        typeof parsed.windowBounds.width === 'number' &&
        typeof parsed.windowBounds.height === 'number'
          ? {
              x: typeof parsed.windowBounds.x === 'number' ? Math.round(parsed.windowBounds.x) : undefined,
              y: typeof parsed.windowBounds.y === 'number' ? Math.round(parsed.windowBounds.y) : undefined,
              width: Math.max(320, Math.round(parsed.windowBounds.width)),
              height: Math.max(180, Math.round(parsed.windowBounds.height)),
            }
          : null,
    };
  } catch (err) {
    console.error('Failed to load settings.json:', err);
    persistedSettings = { ...DEFAULT_SETTINGS };
  }
  return persistedSettings;
}

function flushSaveSettingsSync() {
  if (saveSettingsTimer) {
    clearTimeout(saveSettingsTimer);
    saveSettingsTimer = null;
  }
  try {
    const filePath = getSettingsFilePath();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, JSON.stringify(persistedSettings, null, 2), 'utf8');
  } catch (err) {
    console.error('Failed to write settings.json:', err);
  }
}

function updatePersistedSettings(patch, { immediate = false } = {}) {
  persistedSettings = { ...persistedSettings, ...patch };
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

function resolveRestoredWindowBounds(savedBounds) {
  if (!savedBounds || !savedBounds.width || !savedBounds.height) {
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

function captureCurrentNormalBounds(win) {
  if (!win || win.isDestroyed() || isWindowExpanded(win) || win.isMinimized()) return;
  const bounds = win.getBounds();
  const display = screen.getDisplayMatching(bounds);
  if (
    bounds.width < display.workArea.width * 0.96 ||
    bounds.height < display.workArea.height * 0.96
  ) {
    normalSize = { width: bounds.width, height: bounds.height };
    normalPosition = { x: bounds.x, y: bounds.y };
    updatePersistedSettings({
      windowBounds: {
        x: bounds.x,
        y: bounds.y,
        width: bounds.width,
        height: bounds.height,
      },
    });
  }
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
      // 1 = HWND_BOTTOM, 0 = HWND_TOP
      helper.stdin.write(`${hwnd} ${enableBottom ? '1' : '0'}\n`);
    }
  } else if (process.platform === 'darwin') {
    if (enableBottom) {
      // kCGNormalWindowLevel (0) - 1 で通常ウィンドウ群より背面・デスクトップより前面に維持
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
  if (!win || win.isDestroyed()) return;

  if (zOrderMode === 'top') {
    if (process.platform === 'darwin') {
      win.setAlwaysOnTop(true, 'floating');
    } else if (process.platform === 'win32') {
      win.setAlwaysOnTop(true, 'screen-saver');
    } else {
      win.setAlwaysOnTop(true);
    }
    return;
  }

  if (zOrderMode === 'bottom') {
    if (process.platform !== 'darwin') {
      win.setAlwaysOnTop(false);
    }
    setPlatformBottomMode(win, true);
    return;
  }

  // zOrderMode === 'normal'
  if (process.platform === 'win32' && isCustomFullScreen) {
    win.setAlwaysOnTop(true, 'screen-saver');
  } else {
    win.setAlwaysOnTop(false);
    if (process.platform === 'linux') {
      setPlatformBottomMode(win, false);
    }
  }
}

function applySizeLockIfNeeded(win) {
  if (!win || win.isDestroyed()) return;

  if (isWindowLocked) {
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
  if (!win || win.isDestroyed()) return;
  if (isWindowLocked) {
    win.setMinimumSize(320, 180);
    win.setMaximumSize(0, 0);
  }
  try {
    fn();
  } finally {
    if (isWindowLocked) {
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
  if (!win || win.isDestroyed()) return false;
  return (
    isCustomFullScreen ||
    win.isMaximized() ||
    win.isFullScreen() ||
    (process.platform === 'darwin' && win.isSimpleFullScreen())
  );
}

function sendWindowState(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('window-state-changed', {
    isExpanded: isWindowExpanded(win),
    isLocked: isWindowLocked,
  });
}

function sendSnapPreview(win, active) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('snap-preview-changed', Boolean(active));
}

// 各OSのタスクバー / メニューバー / パネルの上まで覆う全画面表示へ移行する
function enterCustomFullScreen(win, targetDisplay) {
  if (!win || win.isDestroyed() || isApplyingWindowBounds) return;
  isApplyingWindowBounds = true;
  const savedNormal = { ...normalSize };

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
        isCustomFullScreen = true;
        win.setSimpleFullScreen(true);
        syncWindowZOrder(win);
      } else if (process.platform === 'linux') {
        if (win.isMaximized()) win.unmaximize();
        isCustomFullScreen = true;
        win.setFullScreen(true);
        syncWindowZOrder(win);
      } else {
        if (win.isFullScreen()) win.setFullScreen(false);
        if (win.isMaximized()) win.unmaximize();
        isCustomFullScreen = true;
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
    normalSize = savedNormal;
    isApplyingWindowBounds = false;
    updatePersistedSettings({ isFullScreen: true });
    sendSnapPreview(win, false);
    sendWindowState(win);
  }
}

// 全画面から通常ウィンドウサイズへ戻す（メニュー・ダブルクリック用）
function exitCustomFullScreen(win) {
  if (!win || win.isDestroyed() || isApplyingWindowBounds) return;
  isApplyingWindowBounds = true;
  const savedNormal = { ...normalSize };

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

      isCustomFullScreen = false;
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
    normalSize = savedNormal;
    isApplyingWindowBounds = false;
    updatePersistedSettings({ isFullScreen: false });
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
  if (!win || win.isDestroyed()) return;
  const target = RESOLUTIONS[resolutionKey] || RESOLUTIONS['1080p'];
  const currentBounds = win.getBounds();
  const display = screen.getDisplayMatching(currentBounds);
  const fitted = fitSizeToWorkArea(target.width, target.height, display.workArea);

  normalSize = { width: fitted.width, height: fitted.height };

  if (!isWindowExpanded(win)) {
    isApplyingWindowBounds = true;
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
      isApplyingWindowBounds = false;
    }
  }
}

function createWindow() {
  const restored = loadPersistedSettings();
  zOrderMode = restored.zOrderMode;
  isWindowLocked = restored.isWindowLocked;

  const initialBounds = resolveRestoredWindowBounds(restored.windowBounds);
  normalSize = { width: initialBounds.width, height: initialBounds.height };
  if (typeof initialBounds.x === 'number' && typeof initialBounds.y === 'number') {
    normalPosition = { x: initialBounds.x, y: initialBounds.y };
  }

  const windowOptions = {
    title: 'HDMI Capture Viewer',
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

  mainWindow = new BrowserWindow(windowOptions);

  mainWindow.setMenuBarVisibility(false);

  // 保存されていた重なり順・全画面・固定状態を復元
  if (restored.isFullScreen) {
    enterCustomFullScreen(mainWindow);
  } else {
    syncWindowZOrder(mainWindow);
  }
  if (isWindowLocked) {
    applySizeLockIfNeeded(mainWindow);
  }

  // 通常ウィンドウ時の手動リサイズ・移動位置を記憶
  const scheduleBoundsCapture = () => {
    if (
      !mainWindow ||
      mainWindow.isDestroyed() ||
      isApplyingWindowBounds ||
      isWindowLocked ||
      dragState
    ) {
      return;
    }
    setTimeout(() => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        isApplyingWindowBounds ||
        isWindowLocked ||
        dragState
      ) {
        return;
      }
      captureCurrentNormalBounds(mainWindow);
    }, 80);
  };

  mainWindow.on('resize', scheduleBoundsCapture);
  mainWindow.on('move', scheduleBoundsCapture);

  // Win+↑ 等でOS側から最大化された場合もタスクバー前面全画面に統一する
  mainWindow.on('maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed() || isApplyingWindowBounds) return;
    if (isWindowLocked) {
      mainWindow.unmaximize();
      return;
    }
    const display = screen.getDisplayMatching(mainWindow.getBounds());
    setImmediate(() => {
      if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isMaximized()) {
        enterCustomFullScreen(mainWindow, display);
      }
    });
  });

  mainWindow.on('enter-full-screen', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (process.platform === 'win32' && !isApplyingWindowBounds) {
      const display = screen.getDisplayMatching(mainWindow.getBounds());
      setImmediate(() => {
        if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isFullScreen()) {
          enterCustomFullScreen(mainWindow, display);
        }
      });
    } else {
      sendWindowState(mainWindow);
    }
  });

  mainWindow.on('leave-full-screen', () => {
    if (!isApplyingWindowBounds) {
      isCustomFullScreen = false;
      updatePersistedSettings({ isFullScreen: false });
    }
    sendWindowState(mainWindow);
  });

  // フォーカス変更時のZオーダー維持:
  // - 最背面モード時 (Windows): クリックで前面に上がっても即座に最背面へ戻す（右クリックメニュー表示中は除く）
  // - 通常モードの全画面中 (Windows): 同一モニター上で Alt+Tab 等を使った場合は他ウィンドウを前に出せるようにする
  mainWindow.on('focus', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (zOrderMode === 'bottom') {
      if (!isContextMenuOpen && process.platform === 'win32') {
        setTimeout(() => {
          if (mainWindow && !mainWindow.isDestroyed() && zOrderMode === 'bottom' && !isContextMenuOpen) {
            setPlatformBottomMode(mainWindow, true);
          }
        }, 30);
      }
      return;
    }
    if (process.platform === 'win32' && isCustomFullScreen && zOrderMode === 'normal') {
      syncWindowZOrder(mainWindow);
    }
  });

  mainWindow.on('blur', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (zOrderMode === 'bottom' && process.platform === 'win32') {
      setPlatformBottomMode(mainWindow, true);
      return;
    }
    if (process.platform === 'win32' && isCustomFullScreen && zOrderMode === 'normal') {
      const cursor = screen.getCursorScreenPoint();
      const cursorDisplay = screen.getDisplayNearestPoint(cursor);
      const windowDisplay = screen.getDisplayMatching(mainWindow.getBounds());
      if (cursorDisplay.id === windowDisplay.id) {
        mainWindow.setAlwaysOnTop(false);
      }
    }
  });

  mainWindow.webContents.on('did-finish-load', () => sendWindowState(mainWindow));

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('close', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const expanded = isWindowExpanded(mainWindow);
      if (!expanded && !mainWindow.isMinimized()) {
        const b = mainWindow.getBounds();
        persistedSettings.windowBounds = {
          x: b.x,
          y: b.y,
          width: b.width,
          height: b.height,
        };
      } else if (normalPosition && normalSize) {
        persistedSettings.windowBounds = {
          x: normalPosition.x,
          y: normalPosition.y,
          width: normalSize.width,
          height: normalSize.height,
        };
      }
      persistedSettings.isFullScreen = expanded;
      persistedSettings.zOrderMode = zOrderMode;
      persistedSettings.isWindowLocked = isWindowLocked;
      flushSaveSettingsSync();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
    dragState = null;
  });
}

ipcMain.handle('get-settings', () => {
  return { ...persistedSettings };
});

ipcMain.on('save-settings', (_event, partial = {}) => {
  if (!partial || typeof partial !== 'object') return;
  const patch = {};
  if (typeof partial.resolution === 'string' && RESOLUTIONS[partial.resolution]) {
    patch.resolution = partial.resolution;
  }
  if (partial.objectFit === 'contain' || partial.objectFit === 'fill') {
    patch.objectFit = partial.objectFit;
  }
  if (typeof partial.selectedDeviceId === 'string') {
    patch.selectedDeviceId = partial.selectedDeviceId;
  }
  if (typeof partial.noSignalCoverEnabled === 'boolean') {
    patch.noSignalCoverEnabled = partial.noSignalCoverEnabled;
  }
  if (Object.keys(patch).length > 0) {
    updatePersistedSettings(patch);
  }
});

// 通常ウィンドウのドラッグ開始
ipcMain.on('window-drag-start', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || isWindowLocked || isWindowExpanded(win)) {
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
  if (!win || win.isDestroyed() || isWindowLocked) return;

  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  const workArea = display.workArea;

  const maxRestoreW = Math.round(workArea.width * 0.85);
  const maxRestoreH = Math.round(workArea.height * 0.85);
  const restoreWidth = Math.max(320, Math.min(normalSize.width || 1280, maxRestoreW));
  const restoreHeight = Math.max(180, Math.min(normalSize.height || 720, maxRestoreH));

  const ratioX = typeof payload.ratioX === 'number' ? Math.max(0.1, Math.min(0.9, payload.ratioX)) : 0.5;
  const ratioY = typeof payload.ratioY === 'number' ? Math.max(0.05, Math.min(0.85, payload.ratioY)) : 0.15;

  const newBounds = {
    x: Math.round(cursor.x - restoreWidth * ratioX),
    y: Math.round(cursor.y - restoreHeight * ratioY),
    width: restoreWidth,
    height: restoreHeight,
  };

  isApplyingWindowBounds = true;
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

    isCustomFullScreen = false;
    syncWindowZOrder(win);
    win.setBounds(newBounds);

    dragState = {
      win,
      startCursor: cursor,
      startBounds: newBounds,
      snapCandidate: false,
    };
  } finally {
    isApplyingWindowBounds = false;
    updatePersistedSettings({ isFullScreen: false });
    sendSnapPreview(win, false);
    sendWindowState(win);
  }
});

ipcMain.on('window-drag-move', () => {
  if (!dragState || !dragState.win || dragState.win.isDestroyed() || isWindowLocked) {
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

  if (zOrderMode === 'bottom' && process.platform === 'win32') {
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
  const shouldSnap = dragState.snapCandidate;
  dragState = null;

  sendSnapPreview(win, false);

  if (!isWindowLocked) {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    if (shouldSnap || cursor.y <= display.bounds.y + SNAP_TOP_THRESHOLD_PX) {
      enterCustomFullScreen(win, display);
      return;
    }
  }

  captureCurrentNormalBounds(win);

  if (zOrderMode === 'bottom') {
    syncWindowZOrder(win);
  }
});

ipcMain.on('toggle-maximize', (event) => {
  if (isWindowLocked) return;
  const win = BrowserWindow.fromWebContents(event.sender);
  toggleFullScreenWindow(win);
});

ipcMain.on('show-context-menu', (event, state = {}) => {
  if (dragState && dragState.win && !dragState.win.isDestroyed()) {
    sendSnapPreview(dragState.win, false);
  }
  dragState = null;

  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;

  const devices = Array.isArray(state.devices) ? state.devices : [];
  const resolution = RESOLUTIONS[state.resolution] ? state.resolution : '1080p';
  const objectFit = state.objectFit === 'fill' ? 'fill' : 'contain';
  const selectedDeviceId = state.selectedDeviceId || '';
  const noSignalCoverEnabled = state.noSignalCoverEnabled !== false;
  const hasCustomNoSignal = Boolean(state.hasCustomNoSignal);
  const isExpanded = isWindowExpanded(win);

  const deviceMenuItems =
    devices.length > 0
      ? [
          ...devices.map((device, index) => ({
            label: device.label || `ビデオデバイス ${index + 1}`,
            type: 'radio',
            checked: device.deviceId === selectedDeviceId,
            click: () => {
              win.webContents.send('set-device', device.deviceId);
            },
          })),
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
      updatePersistedSettings({ resolution: key });
      win.webContents.send('set-resolution', key);
    },
  }));

  const menu = Menu.buildFromTemplate([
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
            updatePersistedSettings({ objectFit: 'contain' });
            win.webContents.send('set-object-fit', 'contain');
          },
        },
        {
          label: '引き伸ばし (fill)',
          type: 'radio',
          checked: objectFit === 'fill',
          click: () => {
            updatePersistedSettings({ objectFit: 'fill' });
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
      checked: zOrderMode === 'top',
      click: () => {
        const wasBottom = zOrderMode === 'bottom';
        zOrderMode = zOrderMode === 'top' ? 'normal' : 'top';
        if (wasBottom) {
          setPlatformBottomMode(win, false);
        }
        syncWindowZOrder(win);
        updatePersistedSettings({ zOrderMode });
        win.webContents.send('z-order-changed', zOrderMode);
      },
    },
    {
      label: '最背面に配置',
      type: 'checkbox',
      checked: zOrderMode === 'bottom',
      click: () => {
        if (zOrderMode === 'bottom') {
          zOrderMode = 'normal';
          setPlatformBottomMode(win, false);
        } else {
          zOrderMode = 'bottom';
        }
        syncWindowZOrder(win);
        updatePersistedSettings({ zOrderMode });
        win.webContents.send('z-order-changed', zOrderMode);
      },
    },
    {
      label: '画面を固定（左クリック・ドラッグ無効）',
      type: 'checkbox',
      checked: isWindowLocked,
      click: () => {
        isWindowLocked = !isWindowLocked;
        applySizeLockIfNeeded(win);
        updatePersistedSettings({ isWindowLocked });
        sendWindowState(win);
        win.webContents.send('lock-changed', isWindowLocked);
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
    {
      label: 'アプリ終了',
      click: () => {
        app.quit();
      },
    },
  ]);

  isContextMenuOpen = true;
  menu.popup({
    window: win,
    callback: () => {
      isContextMenuOpen = false;
      if (zOrderMode === 'bottom' && !win.isDestroyed()) {
        setTimeout(() => {
          if (zOrderMode === 'bottom' && !win.isDestroyed()) {
            setPlatformBottomMode(win, true);
          }
        }, 30);
      }
    },
  });
});

app.on('will-quit', () => {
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
  app.on('second-instance', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) {
        mainWindow.restore();
      }
      if (zOrderMode !== 'bottom') {
        mainWindow.focus();
      }
    }
  });

  app.whenReady().then(async () => {
    await setupMediaPermissions();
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
