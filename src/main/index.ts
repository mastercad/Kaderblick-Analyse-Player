import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { app, BrowserWindow, ipcMain, protocol, session } from 'electron'
import { defaultAppInfo } from '../common/appInfo'
import { KVIDEO_SCHEME } from '../common/streaming'
import type { AppSettingsExport, FilterPreset, UpdateStatus } from '../common/types'
import { captureAndSaveScreenshot, exportAppSettingsToJson, importAppSettingsFromJson, exportPresetsToJson, importPresetsFromJson, pickCsvFile, pickVideoFile, pickVideoFiles, preparePlaybackFallbackForPath, saveCsvFile } from './dialogs'
import { readStoredPresets, writeStoredPresets } from './presetStorage'
import { initStreamingProtocol, registerStreamingProtocol } from './streamingProtocol'
import { ffmpegExecutable, getKeyframeTimes, prepareStreamingPlayback } from './videoPlayback'
import { addYouTubeClientReferer, YOUTUBE_EMBED_URLS } from './youtubeRequestIdentity'
import { terminateAllChildProcesses } from './childProcessRegistry'
import { startAutomaticUpdates } from './autoUpdate'
import { startPortableAutomaticUpdates } from './portableUpdate'
import { disabledLinuxChromiumFeatures, shouldDisableAcceleratedVideoDecode } from './linuxChromiumFeatures'
import { cleanupTimelinePreviewCache, getTimelinePreviewCacheState, getTimelinePreviewFileInfo, getTimelinePreviewFrame, markTimelinePreviewPhaseComplete, readTimelinePreviewRange, storeTimelinePreviewSheet } from './timelinePreviewStorage'
import { autoUpdater } from 'electron-updater'

const hasNvidiaDriver = existsSync('/proc/driver/nvidia/version')
const disabledChromiumFeatures = disabledLinuxChromiumFeatures(
  process.platform,
  process.env.XDG_SESSION_TYPE
)
if (disabledChromiumFeatures.length > 0) {
  app.commandLine.appendSwitch('disable-features', disabledChromiumFeatures.join(','))
}
if (shouldDisableAcceleratedVideoDecode(process.platform, hasNvidiaDriver)) {
  app.commandLine.appendSwitch('disable-accelerated-video-decode')
}

const MAIN_SESSION_PARTITION = 'persist:main'

protocol.registerSchemesAsPrivileged([{
  scheme: KVIDEO_SCHEME,
  privileges: {
    secure: true,
    standard: true,
    stream: true,
    supportFetchAPI: true,
    corsEnabled: true
  }
}])

const currentDirectory = path.dirname(fileURLToPath(import.meta.url))

interface UpdateController {
  download: () => Promise<void>
  installAndRestart: () => void
}

let updateStatus: UpdateStatus = { phase: 'idle' }
let updateController: UpdateController = {
  download: async () => undefined,
  installAndRestart: () => undefined
}

const publishUpdateStatus = (status: UpdateStatus): void => {
  updateStatus = status
  for (const window of BrowserWindow.getAllWindows()) {
    window.webContents.send('app:updateStatus', status)
  }
}

function configureYouTubeRequestIdentity(): void {
  session.fromPartition(MAIN_SESSION_PARTITION).webRequest.onBeforeSendHeaders(
    { urls: YOUTUBE_EMBED_URLS },
    (details, callback) => {
      callback({ requestHeaders: addYouTubeClientReferer(details.requestHeaders) })
    }
  )
}

function resolveAppIcon(): string {
  const base = path.join(currentDirectory, '../../assets')
  if (process.platform === 'win32') return path.join(base, 'kaderblick_player_appicon.ico')
  if (process.platform === 'darwin') return path.join(base, 'kaderblick_player_appicon.icns')
  // Linux: Electron requires PNG — use kaderblick_analyse_player_appicon.png when available
  const png = path.join(base, 'kaderblick_analyse_player_appicon.png')
  if (existsSync(png)) return png
  return path.join(base, 'icon.png')
}

const createWindow = (): void => {
  const mainWindow = new BrowserWindow({
    title: 'Kaderblick Analyse Player',
    icon: resolveAppIcon(),
    width: 1480,
    height: 980,
    minWidth: 1180,
    minHeight: 760,
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(currentDirectory, '../preload/index.mjs'),
      sandbox: false,
      partition: MAIN_SESSION_PARTITION,
      // In dev mode the renderer runs on http://localhost (Vite dev server).
      // Chromium blocks file:// video sources from http:// origins without this.
      // In production the renderer loads from file://, so the restriction doesn't apply.
      webSecurity: !process.env.ELECTRON_RENDERER_URL
    }
  })

  // On Windows Electron's default application menu reserves F11 for toggling
  // the BrowserWindow fullscreen state. The renderer uses F11 for fullscreening
  // only the video panel, so remove the hidden native menu and its accelerator.
  mainWindow.setMenu(null)

  mainWindow.on('ready-to-show', () => {
    mainWindow.show()
  })

  mainWindow.webContents.setWindowOpenHandler(() => {
    return { action: 'deny' }
  })

  if (process.env.ELECTRON_RENDERER_URL) {
    void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  } else {
    void mainWindow.loadFile(path.join(currentDirectory, '../renderer/index.html'))
  }
}

app.whenReady().then(() => {
  app.setAppUserModelId('de.fussballverein.video-player')

  configureYouTubeRequestIdentity()
  initStreamingProtocol(ffmpegExecutable)
  registerStreamingProtocol(session.fromPartition(MAIN_SESSION_PARTITION).protocol)

  ipcMain.handle('dialog:pickVideoFile', (event) => pickVideoFile(BrowserWindow.fromWebContents(event.sender)))
  ipcMain.handle('dialog:pickVideoFiles', (event) => pickVideoFiles(BrowserWindow.fromWebContents(event.sender)))
  ipcMain.handle('video:preparePlaybackFallback', (event, sourcePath: string) => {
    return preparePlaybackFallbackForPath(sourcePath, BrowserWindow.fromWebContents(event.sender))
  })
  ipcMain.handle('video:prepareStreamingPlayback', (_, sourcePath: string) => prepareStreamingPlayback(sourcePath))
  ipcMain.handle('video:getKeyframeTimes', (_, sourcePath: string) => getKeyframeTimes(sourcePath))
  ipcMain.handle('preview:fileInfo', (_, sourcePath: string) => getTimelinePreviewFileInfo(sourcePath))
  ipcMain.handle('preview:readRange', (_, sourcePath: string, offset: number, length: number) => readTimelinePreviewRange(sourcePath, offset, length))
  ipcMain.handle('preview:cacheState', (_, sourcePath: string) => getTimelinePreviewCacheState(sourcePath))
  ipcMain.handle('preview:storeSheet', (_, sourcePath: string, sheet) => storeTimelinePreviewSheet(sourcePath, sheet))
  ipcMain.handle('preview:markComplete', (_, sourcePath: string, phase) => markTimelinePreviewPhaseComplete(sourcePath, phase))
  ipcMain.handle('preview:getFrame', (_, sourcePath: string, seconds: number) => getTimelinePreviewFrame(sourcePath, seconds))
  ipcMain.handle('screenshot:save', (_, imageBytes: Uint8Array, suggestedBaseName: string) => (
    captureAndSaveScreenshot(imageBytes, suggestedBaseName)
  ))
  ipcMain.handle('dialog:pickCsvFile', () => pickCsvFile())
  ipcMain.handle('dialog:saveCsvFile', (_, content: string) => saveCsvFile(content))
  ipcMain.handle('presets:load', () => readStoredPresets())
  ipcMain.handle('presets:save', (_, presets: FilterPreset[]) => writeStoredPresets(presets))
  ipcMain.handle('presets:export', (_, presets: FilterPreset[]) => exportPresetsToJson(presets))
  ipcMain.handle('presets:import', () => importPresetsFromJson())
  ipcMain.handle('app:info', () => ({
    ...defaultAppInfo,
    version: app.getVersion()
  }))
  ipcMain.handle('app:settings:export', (_, settings: AppSettingsExport) => exportAppSettingsToJson(settings))
  ipcMain.handle('app:settings:import', () => importAppSettingsFromJson())
  ipcMain.handle('fs:fileExists', (_, filePath: string) => existsSync(filePath))
  ipcMain.handle('app:updateStatus', () => updateStatus)
  ipcMain.handle('app:updateDownload', () => updateController.download())
  ipcMain.handle('app:updateInstallAndRestart', () => updateController.installAndRestart())

  createWindow()
  const portableExecutablePath = process.env.PORTABLE_EXECUTABLE_FILE
  if (app.isPackaged && process.platform === 'win32' && portableExecutablePath) {
    const portableUpdater = startPortableAutomaticUpdates({
      currentVersion: app.getVersion(),
      executablePath: portableExecutablePath,
      temporaryDirectory: app.getPath('temp'),
      fetch: globalThis.fetch,
      publishStatus: publishUpdateStatus
    })
    updateController = {
      download: portableUpdater.download,
      installAndRestart: () => {
        if (portableUpdater.installAndRestart()) app.quit()
      }
    }
  } else {
    updateController = startAutomaticUpdates(
      autoUpdater,
      app.isPackaged ? 'install' : 'disabled',
      publishUpdateStatus
    )
  }
  void cleanupTimelinePreviewCache()

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    }
  })
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('before-quit', terminateAllChildProcesses)
process.once('exit', terminateAllChildProcesses)
