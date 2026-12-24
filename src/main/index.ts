import { app, BrowserWindow, ipcMain, dialog } from 'electron'
import { fileURLToPath } from 'url'
import { dirname } from 'path'
import path from 'path'
import fs from 'fs'
import os from 'os'
import { DEFAULT_SETTINGS } from '../shared/defaults'
import { RtspManager } from './RtspManager'
import { registerYouTubeOAuthIpc } from './YouTubeOAuthServer'
import type { RtspStartOptions } from './RtspManager'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const rtspManager = new RtspManager()

const isDev = process.env.NODE_ENV === 'development'
const basePath = isDev ? process.cwd() : path.join(process.resourcesPath, '..')

// All user data lives in <basePath>/data
const dataDir = path.join(basePath, 'data')
app.setPath('userData', dataDir)

let mainWindow: BrowserWindow | null = null

// Ensure data directory exists
function ensureDataDir() {
  if (!fs.existsSync(dataDir)) {
    fs.mkdirSync(dataDir, { recursive: true })
  }
}

// Load settings from data/settings.json
function loadSettings(): any {
  const settingsPath = path.join(dataDir, 'settings.json')

  console.log('Loading settings from:', settingsPath)

  if (fs.existsSync(settingsPath)) {
    try {
      const content = fs.readFileSync(settingsPath, 'utf-8')
      return { ...DEFAULT_SETTINGS, ...JSON.parse(content) }
    } catch (error) {
      console.error('Error reading settings.json:', error)
      return { ...DEFAULT_SETTINGS }
    }
  }

  // Create default settings file
  ensureDataDir()
  try {
    fs.writeFileSync(settingsPath, JSON.stringify(DEFAULT_SETTINGS, null, 2))
    console.log('Created default settings.json')
  } catch (error) {
    console.error('Error creating settings.json:', error)
  }
  return { ...DEFAULT_SETTINGS }
}

// Save settings to data/settings.json
function saveSettings(settings: any): boolean {
  const settingsPath = path.join(dataDir, 'settings.json')

  ensureDataDir()
  try {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2))
    return true
  } catch (error) {
    console.error('Error saving settings.json:', error)
    return false
  }
}

function sanitizeBackupSegment(value: string): string {
  return value
    .trim()
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '-')
    .replace(/\s+/g, ' ')
}

function getBackupFileName() {
  const machineName = sanitizeBackupSegment(os.hostname() || 'unknown-machine')
  const timestamp = new Date().toISOString().replace('T', ' ').slice(0, 19).replace(/:/g, '-')
  return `obs-tiles settings - ${machineName} - ${timestamp}.json`
}

function backupConfigOnClose() {
  const settings = loadSettings()
  const enabled = Boolean(settings?.autoBackupConfigOnClose)
  const configuredFolder = String(settings?.autoBackupConfigFolder ?? '').trim()

  if (!enabled || !configuredFolder) {
    return
  }

  const backupDir = path.isAbsolute(configuredFolder)
    ? configuredFolder
    : path.join(basePath, configuredFolder)

  const sourceConfigPath = path.join(dataDir, 'settings.json')
  const targetConfigPath = path.join(backupDir, getBackupFileName())

  try {
    fs.mkdirSync(backupDir, { recursive: true })

    if (fs.existsSync(sourceConfigPath)) {
      fs.copyFileSync(sourceConfigPath, targetConfigPath)
      return
    }

    const currentConfigIndex = Number(settings?.currentConfigIndex ?? 0)
    const configs = Array.isArray(settings?.configs) ? settings.configs : []
    const fallbackConfig = configs[currentConfigIndex] ?? configs[0] ?? DEFAULT_SETTINGS.configs[0]
    fs.writeFileSync(targetConfigPath, JSON.stringify(fallbackConfig, null, 2), 'utf-8')
  } catch (error) {
    console.error('Error backing up config.json on close:', error)
  }
}

// Get primary display bounds for validation
function getPrimaryDisplayBounds() {
  const { screen } = require('electron')
  const primaryDisplay = screen.getPrimaryDisplay()
  return primaryDisplay.workArea
}

// Validate and correct window state bounds
function validateWindowState(state: any): any {
  const displayBounds = getPrimaryDisplayBounds()
  const minWidth = 300
  const minHeight = 300
  // Conservative: don't allow window larger than display (with small buffer for DPI/rounding)
  const maxWidth = displayBounds.width + 50
  const maxHeight = displayBounds.height + 50
  
  let isValid = true
  
  // Check width and height
  if (!Number.isFinite(state.width) || state.width < minWidth || state.width > maxWidth) {
    console.warn(`[WindowState] Invalid width ${state.width}; resetting to default 1200`)
    state.width = 1200
    isValid = false
  }
  
  if (!Number.isFinite(state.height) || state.height < minHeight || state.height > maxHeight) {
    console.warn(`[WindowState] Invalid height ${state.height}; resetting to default 800`)
    state.height = 800
    isValid = false
  }
  
  // Check x position (allow slight off-screen, but catch fullscreen/corruption scenarios)
  if (!Number.isFinite(state.x)) {
    console.warn(`[WindowState] Invalid x position ${state.x}; resetting to 0`)
    state.x = 0
    isValid = false
  } else if (state.x < -500 || state.x > displayBounds.width + 500) {
    console.warn(`[WindowState] Out-of-bounds x position ${state.x} (display width: ${displayBounds.width}); resetting to 0`)
    state.x = 0
    isValid = false
  }
  
  // Check y position
  if (!Number.isFinite(state.y)) {
    console.warn(`[WindowState] Invalid y position ${state.y}; resetting to 0`)
    state.y = 0
    isValid = false
  } else if (state.y < -500 || state.y > displayBounds.height + 500) {
    console.warn(`[WindowState] Out-of-bounds y position ${state.y} (display height: ${displayBounds.height}); resetting to 0`)
    state.y = 0
    isValid = false
  }
  
  // Log the state for diagnostics
  console.log(
    `[WindowState] Loaded: x=${state.x}, y=${state.y}, width=${state.width}, height=${state.height}, ` +
    `isMaximized=${state.isMaximized} [displayBounds: ${displayBounds.width}x${displayBounds.height}] [valid=${isValid}]`
  )
  
  return state
}

// Load window state from storage
function loadWindowState() {
  const stateFile = path.join(app.getPath('userData'), 'windowState.json')
  const defaultState = { width: 1200, height: 800, x: 0, y: 0, isMaximized: false }
  
  if (fs.existsSync(stateFile)) {
    try {
      const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'))
      return validateWindowState(state)
    } catch (error) {
      console.error('Error reading window state:', error)
      return defaultState
    }
  }
  
  return defaultState
}

// Save window state to storage
function saveWindowState(window: BrowserWindow) {
  if (!window) return

  try {
    const isMaximized = window.isMaximized()
    const currentState = loadWindowState()
    const bounds = window.getBounds()
    const contentBounds = window.getContentBounds()

    // Defensive: validate before saving
    if (!Number.isFinite(bounds.width) || !Number.isFinite(bounds.height) ||
        !Number.isFinite(bounds.x) || !Number.isFinite(bounds.y)) {
      console.error('[WindowState] Bounds contain NaN or Infinity; skipping save to prevent corruption', {
        bounds,
        isMaximized
      })
      return
    }

    const state = {
      x: isMaximized ? currentState.x ?? bounds.x : bounds.x,
      y: isMaximized ? currentState.y ?? bounds.y : bounds.y,
      // Persist content size to avoid frame rounding drift on fractional DPI scaling.
      width: isMaximized ? currentState.width ?? contentBounds.width : contentBounds.width,
      height: isMaximized ? currentState.height ?? contentBounds.height : contentBounds.height,
      isMaximized,
    }
    
    console.log(
      `[WindowState] Saving: x=${state.x}, y=${state.y}, width=${state.width}, height=${state.height}, isMaximized=${state.isMaximized}`
    )
    
    const stateFile = path.join(app.getPath('userData'), 'windowState.json')
    
    // Ensure directory exists
    const dir = path.dirname(stateFile)
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true })
    }
    
    fs.writeFileSync(stateFile, JSON.stringify(state, null, 2))
  } catch (error) {
    console.error('[WindowState] Error saving window state:', error)
  }
}

function createWindow() {
  const windowState = loadWindowState()
  const appSettings = loadSettings()
  const windowTitle: string = appSettings?.title || 'obs-tiles'

  console.log('[Window] Creating window with state:', windowState)

  mainWindow = new BrowserWindow({
    x: windowState.x,
    y: windowState.y,
    width: windowState.width,
    height: windowState.height,
    useContentSize: true,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  })

  console.log('[Window] BrowserWindow created, bounds:', mainWindow.getBounds())

  // Restore maximized state if it was maximized before
  if (windowState.isMaximized) {
    console.log('[Window] Restoring maximized state')
    mainWindow.maximize()
  }

  // Set window title from stored settings
  mainWindow.webContents.on('page-title-updated', (event) => {
    event.preventDefault()
    mainWindow?.setTitle(windowTitle)
  })

  // Add focus/blur logging for diagnostics
  mainWindow.on('focus', () => {
    console.log('[Window] Focus gained')
  })

  mainWindow.on('blur', () => {
    console.log('[Window] Focus lost')
  })

  mainWindow.on('show', () => {
    console.log('[Window] Window shown, bounds:', mainWindow?.getBounds())
  })

  if (isDev) {
    const DEV_URL = 'http://localhost:5173'
    const MAX_RETRIES = 20
    const RETRY_DELAY_MS = 500
    let loadAttempts = 0

    mainWindow.webContents.openDevTools()
    mainWindow.webContents.on('did-finish-load', () => console.log('[dev] webContents: did-finish-load'))
    mainWindow.webContents.on('did-fail-load', (_e, code, desc, failedUrl, isMainFrame) => {
      console.error(`[dev] webContents: did-fail-load — ${code} ${desc} (${failedUrl})`)
      if (!isMainFrame) return
      if (loadAttempts < MAX_RETRIES) {
        console.log(`[dev] Retrying loadURL in ${RETRY_DELAY_MS}ms (attempt ${loadAttempts + 1}/${MAX_RETRIES})...`)
        setTimeout(() => mainWindow?.loadURL(DEV_URL), RETRY_DELAY_MS)
      } else {
        console.error('[dev] Giving up after max retries.')
      }
    })

    console.log(`[dev] Loading ${DEV_URL} (attempt 1)...`)
    loadAttempts++
    mainWindow.loadURL(DEV_URL)
  } else {
    mainWindow.loadFile(path.join(__dirname, '../renderer/index.html'))
  }

  // Save window state on close
  mainWindow.on('close', () => {
    console.log('[Window] Window closing, saving state')
    backupConfigOnClose()
    saveWindowState(mainWindow!)
  })

  mainWindow.on('closed', () => {
    console.log('[Window] Window closed')
    mainWindow = null
  })

  console.log('[Window] Setup complete')
}

app.on('ready', createWindow)

app.on('window-all-closed', () => {
  rtspManager.stopAll()
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('activate', () => {
  if (mainWindow === null) {
    createWindow()
  }
})

// IPC handlers
ipcMain.handle('get-settings', () => {
  return loadSettings()
})

ipcMain.handle('save-settings', (_event, settings: any) => {
  return saveSettings(settings)
})

ipcMain.handle('select-folder', async (_event, defaultPath?: string) => {
  const result = await dialog.showOpenDialog({
    title: 'Select backup folder',
    defaultPath: typeof defaultPath === 'string' && defaultPath.trim() ? defaultPath : undefined,
    properties: ['openDirectory', 'createDirectory'],
  })

  if (result.canceled || result.filePaths.length === 0) {
    return null
  }

  return result.filePaths[0]
})

// RTSP IPC handlers
ipcMain.handle('rtsp-start', async (event, options: RtspStartOptions) => {
  await rtspManager.start(options, event.sender)
})

ipcMain.handle('rtsp-stop', async (_event, streamId: string) => {
  await rtspManager.stop(streamId)
})

ipcMain.handle('rtsp-set-muted', (_event, streamId: string, muted: boolean) => {
  rtspManager.setMuted(streamId, muted)
})

// ---------------------------------------------------------------------------
// YouTube OAuth IPC
// ---------------------------------------------------------------------------

registerYouTubeOAuthIpc()

// ---------------------------------------------------------------------------
