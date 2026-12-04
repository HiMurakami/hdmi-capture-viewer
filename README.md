# HDMI Capture Viewer

UGREEN等のUSB接続HDMIキャプチャーボード（UVCデバイス）を使用して、Raspberry Piなどの外部HDMI出力映像をPCデスクトップ上に軽量表示するためのElectron製ビューアです（**Windows / macOS / Linux 対応**）。

## ダウンロード・実行方法（開発環境不要）

[**最新 Releases ページ**](https://github.com/HiMurakami/hdmi-capture-viewer/releases/latest) からお使いの OS 向けのファイルをダウンロードしてすぐに実行できます。

### Windows
1. **`HDMI-Capture-Viewer-Setup-1.4.0.exe`** をダウンロードし、ダブルクリックして実行します。
   - ※ 初回起動時に Windows SmartScreen（「WindowsによってPCが保護されました」）が表示された場合は、**「詳細情報」→「実行」** をクリックしてください。
   - 管理者権限不要で自動配置され、そのままアプリが起動します。
2. **タスクバーにピン留め**：起動中にタスクバー上のアイコンを右クリック → **「タスクバーにピン留めする」** を選択します。
   - インストーラー不要で使いたい場合は `HDMI-Capture-Viewer-1.4.0-win-x64.zip` を解凍し、`HDMI Capture Viewer.exe` を実行してください。

### macOS（Apple Silicon `arm64` / Intel `x64`）
1. Apple Silicon（M1以降）は **`HDMI-Capture-Viewer-1.4.0-mac-arm64.dmg`**、Intel Mac は **`HDMI-Capture-Viewer-1.4.0-mac-x64.dmg`** をダウンロードして開き、`HDMI Capture Viewer.app` を `Applications` フォルダへドラッグします。
2. ※ 初回起動時に Gatekeeper の警告が出た場合は、ターミナルで以下を実行するか、「システム設定 ＞ プライバシーとセキュリティ ＞ このまま開く」から許可してください：
   ```bash
   xattr -cr "/Applications/HDMI Capture Viewer.app"
   ```
3. Dock 上のアイコンを右クリック → **「オプション ＞ Dock に残す」** でピン留めできます。

### Linux（`x64`）
- **AppImage 版（どのディストリビューションでも単体実行）**：
  ```bash
  chmod +x HDMI-Capture-Viewer-1.4.0-linux-x64.AppImage
  ./HDMI-Capture-Viewer-1.4.0-linux-x64.AppImage
  ```
- **Debian / Ubuntu 版（`.deb`・ランチャー／ドックへのピン留め対応）**：
  ```bash
  sudo apt install ./HDMI-Capture-Viewer-1.4.0-linux-x64.deb
  ```

---

## 特徴

- **完全枠なし（Frameless）ウィンドウ**：タイトルバーや余計なUIのない映像のみのシンプルな表示。
- **画面上端ドロップで全画面表示**：ウィンドウをドラッグしながら画面上端に持っていくとガイド枠が表示され、ドロップするとタスクバー／メニューバーの上まで覆う全画面表示になります。
- **全画面からのドラッグ縮小移動**：全画面状態でも、画面をドラッグして掴むと自動的に小さいウィンドウに戻ってそのまま移動可能。
- **多彩な解像度切替**：デフォルトの **1080p (1920×1080)** に加え、**4K (3840×2160)**、**WUXGA (1920×1200)**、**UXGA (1600×1200)**、**WXGA (1280×800)**、**1200×800**、**720p (1280×720)** をワンクリックで切替（30Hz上限デバイスも自動フォールバック対応）。
- **最背面配置 & 画面固定モード**：他ウィンドウの後ろに壁紙感覚で置ける「最背面に配置」や、誤操作での移動・リサイズを防ぐ「画面を固定（左クリック・ドラッグ無効）」に対応。
- **無信号（No Signal）画面の自動差し替え**：キャプチャーボード固有の「无信号 / No Signal」画面を超軽量（0.5秒間隔・極小ピクセル比較）で検知し、スタイリッシュな専用 `No Signal` 画面へ自動で差し替え（任意の無信号パターンの手動記憶にも対応）。
- **表示モード切替**：ウィンドウサイズに合わせて引き伸ばす `fill`（デフォルト）と、アスペクト比を維持する `contain` に対応。
- **UVCキャプチャーボード自動優先選択**：接続されているビデオキャプチャデバイスからUSB HDMIキャプチャーボードを優先的に自動選択し、ホットプラグにも対応。

## 右クリックメニュー項目

- **解像度**：`4K (3840×2160)` / `WUXGA (1920×1200)` / `UXGA (1600×1200)` / `1080p (1920×1080)` / `WXGA (1280×800)` / `1200×800` / `720p (1280×720)`
- **入力デバイス**：接続中のビデオキャプチャデバイス一覧から選択 / 再読み込み
- **映像の表示方法**：`引き伸ばし (fill)` / `アスペクト比維持 (contain)`
- **無信号画面の差し替え**：オン/オフ切替 / 現在の映像を無信号パターンとして記憶 / リセット
- **常に最前面に表示**：オン / オフ
- **最背面に配置**：オン / オフ
- **画面を固定（左クリック・ドラッグ無効）**：オン / オフ（右クリックメニューは固定中も操作可能）
- **全画面表示 / 元のサイズに戻す**
- **最小化**
- **アプリ終了**

---

## ソースコードからの開発・ビルド方法

```bash
git clone https://github.com/HiMurakami/hdmi-capture-viewer.git
cd hdmi-capture-viewer
npm install

# 開発起動
npm start

# OS別パッケージビルド
npm run dist:win
npm run dist:mac
npm run dist:linux
```

## ライセンス

MIT License
