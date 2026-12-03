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

const RESOLUTIONS = {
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
let lastMenuRequestAt = 0;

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

function sendWindowState(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.send('window-state-changed', {
    isMaximized: win.isMaximized(),
    isFullScreen: win.isFullScreen(),
  });
}

function requestContextMenuFromRenderer(win) {
  if (!win || win.isDestroyed()) return;
  const now = Date.now();
  if (now - lastMenuRequestAt < 150) return;
  lastMenuRequestAt = now;
  win.webContents.send('request-context-menu');
}

function applyResolutionWindowSize(win, resolutionKey) {
  if (!win || win.isDestroyed()) return;
  const target = RESOLUTIONS[resolutionKey] || RESOLUTIONS['1080p'];
  const currentBounds = win.getBounds();
  const display = screen.getDisplayMatching(currentBounds);
  const fitted = fitSizeToWorkArea(target.width, target.height, display.workArea);

  normalSize = { width: fitted.width, height: fitted.height };

  if (!win.isMaximized() && !win.isFullScreen()) {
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

  // Windows/Linux: -webkit-app-region: drag 上での右クリック時にOS標準システムメニューを抑止し、カスタムメニューを開く
  mainWindow.on('system-context-menu', (event) => {
    event.preventDefault();
    requestContextMenuFromRenderer(mainWindow);
  });

  // macOS およびドラッグ領域外（端のリサイズ余白・最大化時）での右クリック対応
  mainWindow.webContents.on('context-menu', (event) => {
    event.preventDefault();
    requestContextMenuFromRenderer(mainWindow);
  });

  // 通常ウィンドウ時のサイズを記憶（最大化からのドラッグ復帰時に使用）
  mainWindow.on('resize', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    setTimeout(() => {
      if (
        !mainWindow ||
        mainWindow.isDestroyed() ||
        mainWindow.isMaximized() ||
        mainWindow.isFullScreen() ||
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

  mainWindow.on('maximize', () => sendWindowState(mainWindow));
  mainWindow.on('unmaximize', () => sendWindowState(mainWindow));
  mainWindow.on('enter-full-screen', () => sendWindowState(mainWindow));
  mainWindow.on('leave-full-screen', () => sendWindowState(mainWindow));
  mainWindow.webContents.on('did-finish-load', () => sendWindowState(mainWindow));

  mainWindow.loadFile(path.join(__dirname, 'index.html'));

  mainWindow.on('closed', () => {
    mainWindow = null;
    dragState = null;
  });
}

// 最大化・全画面状態からドラッグで掴んだ際、ウィンドウを縮小してカーソル下に配置しそのまま移動を開始する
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

  if (win.isFullScreen()) {
    win.setFullScreen(false);
  }
  if (win.isMaximized()) {
    win.unmaximize();
  }

  const newBounds = {
    x: Math.round(cursor.x - restoreWidth * ratioX),
    y: Math.round(cursor.y - restoreHeight * ratioY),
    width: restoreWidth,
    height: restoreHeight,
  };

  win.setBounds(newBounds);
  sendWindowState(win);

  dragState = {
    win,
    startCursor: cursor,
    startBounds: newBounds,
  };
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
});

ipcMain.on('window-drag-end', () => {
  if (dragState && dragState.win && !dragState.win.isDestroyed()) {
    const cursor = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursor);
    // 縮小ドラッグのまま画面最上部へドロップした場合も再最大化に対応
    if (cursor.y <= display.bounds.y + 5) {
      dragState.win.maximize();
    }
  }
  dragState = null;
});

ipcMain.on('toggle-maximize', (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;

  if (win.isFullScreen()) {
    win.setFullScreen(false);
  } else if (win.isMaximized()) {
    win.unmaximize();
  } else {
    win.maximize();
  }
  sendWindowState(win);
});

ipcMain.on('show-context-menu', (event, state = {}) => {
  dragState = null;
  const win = BrowserWindow.fromWebContents(event.sender);
  if (!win || win.isDestroyed()) return;

  const devices = Array.isArray(state.devices) ? state.devices : [];
  const resolution = RESOLUTIONS[state.resolution] ? state.resolution : '1080p';
  const objectFit = state.objectFit === 'contain' ? 'contain' : 'fill';
  const selectedDeviceId = state.selectedDeviceId || '';
  const isAlwaysOnTop = win.isAlwaysOnTop();
  const isExpanded = win.isMaximized() || win.isFullScreen();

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
      checked: isAlwaysOnTop,
      click: () => {
        const next = !win.isAlwaysOnTop();
        if (next) {
          if (process.platform === 'darwin') {
            win.setAlwaysOnTop(true, 'floating');
          } else {
            win.setAlwaysOnTop(true);
          }
        } else {
          win.setAlwaysOnTop(false);
        }
        win.webContents.send('always-on-top-changed', next);
      },
    },
    {
      label: isExpanded ? '元のサイズに戻す' : '最大化（全画面）',
      click: () => {
        if (win.isFullScreen()) {
          win.setFullScreen(false);
        } else if (win.isMaximized()) {
          win.unmaximize();
        } else {
          win.maximize();
        }
        sendWindowState(win);
      },
    },
    {
      label: '最小化',
      click: () => {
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
