const {
  app,
  BrowserWindow,
  Menu,
  ipcMain,
  screen,
  session,
  systemPreferences,
} = require('electron');
const path = require('path');

const APP_ID = 'com.himurakami.hdmi-capture-viewer';
const SNAP_TOP_THRESHOLD_PX = 10;

const RESOLUTIONS = {
  '4k': { width: 3840, height: 2160, label: '4K (3840×2160)' },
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
let isCustomFullScreen = false;
let userAlwaysOnTop = false;
let isApplyingWindowBounds = false;

function getWindowIconPath() {
  return path.join(
    __dirname,
    'build',
    process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  );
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

function syncAlwaysOnTop(win) {
  if (!win || win.isDestroyed()) return;
  if (userAlwaysOnTop || (process.platform === 'win32' && isCustomFullScreen)) {
    if (process.platform === 'darwin') {
      win.setAlwaysOnTop(true, 'floating');
    } else if (process.platform === 'win32') {
      win.setAlwaysOnTop(true, 'screen-saver');
    } else {
      win.setAlwaysOnTop(true);
    }
  } else {
    win.setAlwaysOnTop(false);
  }
}

function sendWindowState(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('window-state-changed', {
    isExpanded: isWindowExpanded(win),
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
      syncAlwaysOnTop(win);
    } else if (process.platform === 'linux') {
      if (win.isMaximized()) win.unmaximize();
      isCustomFullScreen = true;
      win.setFullScreen(true);
      syncAlwaysOnTop(win);
    } else {
      if (win.isFullScreen()) win.setFullScreen(false);
      if (win.isMaximized()) win.unmaximize();
      isCustomFullScreen = true;
      syncAlwaysOnTop(win);
      win.setBounds({
        x: display.bounds.x,
        y: display.bounds.y,
        width: display.bounds.width,
        height: display.bounds.height,
      });
    }
  } finally {
    normalSize = savedNormal;
    isApplyingWindowBounds = false;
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
    syncAlwaysOnTop(win);

    const restoreWidth = Math.max(320, Math.min(savedNormal.width || 1280, Math.round(workArea.width * 0.9)));
    const restoreHeight = Math.max(180, Math.min(savedNormal.height || 720, Math.round(workArea.height * 0.9)));
    const x = Math.round(workArea.x + (workArea.width - restoreWidth) / 2);
    const y = Math.round(workArea.y + (workArea.height - restoreHeight) / 2);

    win.setBounds({ x, y, width: restoreWidth, height: restoreHeight });
  } finally {
    normalSize = savedNormal;
    isApplyingWindowBounds = false;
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

      win.setBounds({
        x,
        y,
        width: fitted.width,
        height: fitted.height,
      });
    } finally {
      isApplyingWindowBounds = false;
    }
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    title: 'HDMI Capture Viewer',
    width: 1280,
    height: 720,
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
  });

  mainWindow.setMenuBarVisibility(false);

  // 通常ウィンドウ時の手動リサイズ寸法を記憶（全画面からの縮小復帰時に使用）
  mainWindow.on('resize', () => {
    if (!mainWindow || mainWindow.isDestroyed() || isApplyingWindowBounds || dragState) return;
    setTimeout(() => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        isApplyingWindowBounds ||
        dragState ||
        isWindowExpanded(mainWindow) ||
        mainWindow.isMinimized()
      ) {
        return;
      }
      const bounds = mainWindow.getBounds();
      const display = screen.getDisplayMatching(bounds);
      if (
        bounds.width < display.workArea.width * 0.96 ||
        bounds.height < display.workArea.height * 0.96
      ) {
        normalSize = { width: bounds.width, height: bounds.height };
      }
    }, 60);
  });

  // Win+↑ 等でOS側から最大化された場合もタスクバー前面全画面に統一する
  mainWindow.on('maximize', () => {
    if (!mainWindow || mainWindow.isDestroyed() || isApplyingWindowBounds) return;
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
    }
    sendWindowState(mainWindow);
  });

  // Windows 全画面中にフォーカスが移った際の制御:
  // 同一モニター上で Alt+Tab / Winキー等を使った場合は他ウィンドウを前面に出せるようにし、
  // マルチモニターで別モニターを操作している間はタスクバー上の全画面を維持する
  mainWindow.on('focus', () => {
    if (process.platform === 'win32' && isCustomFullScreen) {
      syncAlwaysOnTop(mainWindow);
    }
  });

  mainWindow.on('blur', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (process.platform === 'win32' && isCustomFullScreen && !userAlwaysOnTop) {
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

  mainWindow.on('closed', () => {
    mainWindow = null;
    dragState = null;
  });
}

// 通常ウィンドウのドラッグ開始
ipcMain.on('window-drag-start', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed() || isWindowExpanded(win)) {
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
  if (!win || win.isDestroyed()) return;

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
    syncAlwaysOnTop(win);
    win.setBounds(newBounds);

    dragState = {
      win,
      startCursor: cursor,
      startBounds: newBounds,
      snapCandidate: false,
    };
  } finally {
    isApplyingWindowBounds = false;
    sendSnapPreview(win, false);
    sendWindowState(win);
  }
});

ipcMain.on('window-drag-move', () => {
  if (!dragState || !dragState.win || dragState.win.isDestroyed()) {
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

  const cursor = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(cursor);
  if (shouldSnap || cursor.y <= display.bounds.y + SNAP_TOP_THRESHOLD_PX) {
    enterCustomFullScreen(win, display);
  }
});

ipcMain.on('toggle-maximize', (event) => {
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
  const objectFit = state.objectFit === 'contain' ? 'contain' : 'fill';
  const selectedDeviceId = state.selectedDeviceId || '';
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
          label: '引き伸ばし (fill)',
          type: 'radio',
          checked: objectFit === 'fill',
          click: () => {
            win.webContents.send('set-object-fit', 'fill');
          },
        },
        {
          label: 'アスペクト比維持 (contain)',
          type: 'radio',
          checked: objectFit === 'contain',
          click: () => {
            win.webContents.send('set-object-fit', 'contain');
          },
        },
      ],
    },
    { type: 'separator' },
    {
      label: '常に最前面に表示',
      type: 'checkbox',
      checked: userAlwaysOnTop,
      click: () => {
        userAlwaysOnTop = !userAlwaysOnTop;
        syncAlwaysOnTop(win);
        win.webContents.send('always-on-top-changed', userAlwaysOnTop);
      },
    },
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

  menu.popup({ window: win });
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
      mainWindow.focus();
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
