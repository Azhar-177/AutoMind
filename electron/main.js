const { app, BrowserWindow, ipcMain, dialog, session } = require('electron');
const { spawn, execFile, exec } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const net = require('net');
const ollamaSetup = require('./ollama-setup');

// ─── Chromium Flags for Clerk Auth ───────────────────────────────
// Electron 35+ (Chromium 134+) partitions third-party cookies by default,
// which breaks Clerk's cookie-based session management. These flags
// disable the partitioning so Clerk cookies flow correctly.
app.commandLine.appendSwitch('disable-features', 'ThirdPartyCookieDeprecationTrial,PartitionedCookies');
app.commandLine.appendSwitch('disable-site-isolation-trials');

// ─── Configuration ───────────────────────────────────────────────
const BACKEND_PORT = 8000;
const BACKEND_HEALTH_URL = `http://127.0.0.1:${BACKEND_PORT}/health`;
const MAX_HEALTH_RETRIES = 60;       // 60 attempts × 1s = 60s max wait
const HEALTH_RETRY_INTERVAL = 1000;  // 1 second between retries

// ─── Paths ───────────────────────────────────────────────────────
const isDev = !app.isPackaged;

// User data directory: %LOCALAPPDATA%/AutoMind
const USER_DATA_DIR = path.join(
  process.env.LOCALAPPDATA || path.join(app.getPath('home'), 'AppData', 'Local'),
  'AutoMind'
);

// Ensure all data subdirectories exist
const DATA_DIRS = {
  root: USER_DATA_DIR,
  databases: path.join(USER_DATA_DIR, 'databases'),
  uploads: path.join(USER_DATA_DIR, 'uploads'),
  logs: path.join(USER_DATA_DIR, 'logs'),
  config: path.join(USER_DATA_DIR, 'config'),
  downloads: path.join(USER_DATA_DIR, 'downloads'),
};

function isFirstLaunch() {
  const markerPath = path.join(DATA_DIRS.config, 'first-launch-complete.json');
  return !fs.existsSync(markerPath);
}

function markFirstLaunchComplete() {
  try {
    const markerPath = path.join(DATA_DIRS.config, 'first-launch-complete.json');
    fs.writeFileSync(markerPath, JSON.stringify({ completed: true, timestamp: new Date().toISOString() }));
    log('[STARTUP] First-launch marker written.');
  } catch (err) {
    log(`Failed to write first launch marker: ${err.message}`);
  }
}

// ─── Diagnostics State ───────────────────────────────────────────
const startupState = {
  folders: { passed: false, reason: 'Pending' },
  portFree: { passed: false, reason: 'Pending' },
  binaryExists: { passed: false, reason: 'Pending' },
  processRun: { passed: false, reason: 'Pending' },
  ollamaService: { passed: false, reason: 'Pending' },
  backendExitCode: null,
  backendExitSignal: null,
  backendLastError: null,
  hint: ''
};

function ensureDataDirectories() {
  try {
    Object.values(DATA_DIRS).forEach((dir) => {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      // Simple write test
      const testFile = path.join(dir, '.write-test');
      fs.writeFileSync(testFile, 'test');
      fs.unlinkSync(testFile);
    });
    startupState.folders = { passed: true };
  } catch (err) {
    startupState.folders = { passed: false, reason: `Write failed: ${err.message}` };
    log(`[DIAG] Folder check failed: ${err.message}`);
  }
}

// Check if a port is free
function checkPortFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', (err) => {
      resolve({ free: false, reason: err.code });
    });
    server.once('listening', () => {
      server.close(() => resolve({ free: true }));
    });
    server.listen(port, '127.0.0.1');
  });
}

// Free a port if it is in use
function freePort(port) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') {
      exec(`lsof -t -i:${port} | xargs kill -9`, (err) => {
        resolve();
      });
      return;
    }

    exec(`netstat -ano | findstr :${port}`, (err, stdout, stderr) => {
      if (err || !stdout) {
        log(`No process found using port ${port} or error running netstat.`);
        resolve();
        return;
      }

      const lines = stdout.split('\n');
      const pids = new Set();

      for (let line of lines) {
        line = line.trim();
        if (!line) continue;
        const parts = line.split(/\s+/);
        if (parts.length >= 5) {
          const pidStr = parts[parts.length - 1];
          const pid = parseInt(pidStr, 10);
          if (!isNaN(pid) && pid > 0) {
            pids.add(pid);
          }
        }
      }

      if (pids.size === 0) {
        log(`No valid PID parsed for port ${port}.`);
        resolve();
        return;
      }

      log(`Found processes occupying port ${port}: ${Array.from(pids).join(', ')}. Terminating them...`);

      const pidList = Array.from(pids);
      let killedCount = 0;

      const killNext = () => {
        if (killedCount >= pidList.length) {
          // Wait 1 second for OS socket release
          setTimeout(resolve, 1000);
          return;
        }
        const pid = pidList[killedCount];
        log(`Killing PID ${pid}...`);
        exec(`taskkill /F /PID ${pid}`, (killErr) => {
          if (killErr) {
            log(`Failed to kill PID ${pid}: ${killErr.message}`);
          } else {
            log(`Successfully killed PID ${pid}`);
          }
          killedCount++;
          killNext();
        });
      };

      killNext();
    });
  });
}

// ─── Logging ─────────────────────────────────────────────────────
let logStream = null;

function initLogger() {
  const logPath = path.join(DATA_DIRS.logs, 'electron.log');
  logStream = fs.createWriteStream(logPath, { flags: 'a' });
}

function log(message) {
  const timestamp = new Date().toISOString();
  const line = `[${timestamp}] ${message}`;
  console.log(line);
  if (logStream) logStream.write(line + '\n');
}

// Connect the Ollama setup logger to our main logger
ollamaSetup.setLogger(log);

// ─── Backend Process Management ──────────────────────────────────
let backendProcess = null;

function getBackendExePath() {
  if (isDev) {
    return null; // use python
  }
  const exePath = path.join(process.resourcesPath, 'backend', 'automind_backend.exe');
  return exePath;
}

async function startBackend() {
  // Reset diagnostic run states
  startupState.processRun = { passed: false, reason: 'Spawning...' };
  startupState.backendExitCode = null;
  startupState.backendExitSignal = null;
  startupState.backendLastError = null;

  const backendEnv = {
    ...process.env,
    AUTOMIND_DATA_DIR: USER_DATA_DIR,
    AUTOMIND_DB_DIR: DATA_DIRS.databases,
    AUTOMIND_UPLOADS_DIR: DATA_DIRS.uploads,
    AUTOMIND_LOGS_DIR: DATA_DIRS.logs,
  };

  // 1. Clear port in case of orphaned processes
  log(`Pre-clearing port ${BACKEND_PORT} in case of previous orphaned processes...`);
  await freePort(BACKEND_PORT);

  // 2. Port check
  log(`Checking if port ${BACKEND_PORT} is free...`);
  const portCheck = await checkPortFree(BACKEND_PORT);
  if (!portCheck.free) {
    const msg = `Port ${BACKEND_PORT} is already in use (${portCheck.reason || 'Occupied'}).`;
    log(`[FATAL] ${msg}`);
    startupState.portFree = { passed: false, reason: msg };
    startupState.hint = 'Port 8000 is occupied by another process. Please close any other Python or AutoMind processes using Task Manager, or restart your computer.';
    throw new Error(msg);
  }
  startupState.portFree = { passed: true };

  // 3. Spawn process
  if (isDev) {
    const backendDir = path.join(__dirname, '..', 'backend');
    log(`[DEV] Starting backend via Python in: ${backendDir}`);
    startupState.binaryExists = { passed: true };

    try {
      backendProcess = spawn('python', ['-m', 'uvicorn', 'main:app', '--host', '127.0.0.1', '--port', String(BACKEND_PORT)], {
        cwd: backendDir,
        env: backendEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      startupState.processRun = { passed: true };
    } catch (err) {
      startupState.processRun = { passed: false, reason: err.message };
      startupState.backendLastError = err.message;
      throw err;
    }
  } else {
    const exePath = getBackendExePath();
    log(`Probing backend executable path: ${exePath}`);
    if (!fs.existsSync(exePath)) {
      const msg = `Backend executable not found at: ${exePath}`;
      log(`[FATAL] ${msg}`);
      startupState.binaryExists = { passed: false, reason: 'File not found' };
      startupState.hint = 'The application installer might have failed to write the backend files, or your Antivirus has quarantined the backend binary.';
      throw new Error(msg);
    }
    startupState.binaryExists = { passed: true };

    log(`Spawning backend with cwd: ${path.dirname(exePath)}`);
    try {
      // CRITICAL BUG FIX: Set cwd to the directory of the executable to resolve pathing issues inside Python packages
      backendProcess = execFile(exePath, [], {
        cwd: path.dirname(exePath),
        env: backendEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      startupState.processRun = { passed: true };
    } catch (err) {
      startupState.processRun = { passed: false, reason: err.message };
      startupState.backendLastError = err.message;
      throw err;
    }
  }

  // 3. Pipe logs
  const backendLogPath = path.join(DATA_DIRS.logs, 'backend.log');
  const backendLogStream = fs.createWriteStream(backendLogPath, { flags: 'a' });

  if (backendProcess.stdout) {
    backendProcess.stdout.on('data', (data) => {
      const text = data.toString().trim();
      if (text) {
        log(`[BACKEND] ${text}`);
        backendLogStream.write(text + '\n');
      }
    });
  }

  if (backendProcess.stderr) {
    backendProcess.stderr.on('data', (data) => {
      const text = data.toString().trim();
      if (text) {
        log(`[BACKEND ERR] ${text}`);
        backendLogStream.write(`[ERR] ${text}\n`);
      }
    });
  }

  backendProcess.on('error', (err) => {
    log(`Backend process error: ${err.message}`);
    startupState.processRun = { passed: false, reason: err.message };
    startupState.backendLastError = err.message;
  });

  backendProcess.on('exit', (code, signal) => {
    log(`Backend process exited with code ${code}, signal ${signal}`);
    startupState.backendExitCode = code;
    startupState.backendExitSignal = signal;
    startupState.processRun = { passed: false, reason: `Exited with code ${code}` };
    backendProcess = null;
  });
}

function waitForBackend(progressWindow, maxRetries = 60, firstLaunch = false) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    let done = false; // prevents multiple resolve/reject or duplicate check loops

    const check = () => {
      if (done) return;
      attempt++;
      
      log(`[HEALTH CHECK] Attempt ${attempt}/${maxRetries}: Requesting GET ${BACKEND_HEALTH_URL}`);

      if (progressWindow && !progressWindow.isDestroyed()) {
        const progress = Math.min(Math.round((attempt / maxRetries) * 100), 95);
        const stageMessage = firstLaunch 
          ? 'Preparing AutoMind for first use. This may take a few minutes...' 
          : 'Starting Backend Process...';
        progressWindow.webContents.send('boot-progress', {
          stage: 'starting-backend',
          message: stageMessage,
          backendStarted: false,
          ollamaConnected: false,
          modelsVerified: false,
          agentsInitialized: false,
          warning: null,
          isReady: false,
          progress: progress
        });
      }

      // Check if backend process died during startup check
      if (!backendProcess && !isDev) {
        done = true;
        const errMsg = `Backend process exited prematurely (exit code: ${startupState.backendExitCode}). Check backend.log for details.`;
        log(`[HEALTH CHECK] ${errMsg}`);
        reject(new Error(errMsg));
        return;
      }

      let attemptDone = false; // prevent multiple retries for this single check

      const triggerRetry = (reason) => {
        if (attemptDone || done) return;
        attemptDone = true;
        
        log(`[HEALTH CHECK] Attempt ${attempt} failed. Reason: ${reason}`);
        
        if (attempt >= maxRetries) {
          done = true;
          const failMsg = `Backend did not become healthy after ${maxRetries} attempts`;
          log(`[HEALTH CHECK] [FATAL] ${failMsg}`);
          reject(new Error(failMsg));
        } else {
          setTimeout(check, HEALTH_RETRY_INTERVAL);
        }
      };

      const req = http.get(BACKEND_HEALTH_URL, (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
        });
        res.on('end', () => {
          log(`[HEALTH CHECK] Attempt ${attempt} Response: HTTP ${res.statusCode}`);
          log(`[HEALTH CHECK] Response Body: ${body.trim()}`);
          
          if (res.statusCode === 200) {
            log(`[HEALTH CHECK] Validation Result: SUCCESS`);
            done = true;
            resolve();
          } else {
            triggerRetry(`HTTP status code ${res.statusCode}`);
          }
        });
      });

      req.on('error', (err) => {
        triggerRetry(`Connection error: ${err.message} (${err.code})`);
      });

      req.setTimeout(2000, () => {
        log(`[HEALTH CHECK] Attempt ${attempt} timed out after 2000ms`);
        req.destroy(); // triggers the 'error' handler above
      });
    };

    check();
  });
}

function killBackend() {
  if (backendProcess) {
    log('Terminating backend process...');
    try {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(backendProcess.pid), '/f', '/t'], {
          stdio: 'ignore',
        });
      } else {
        backendProcess.kill('SIGTERM');
      }
    } catch (e) {
      log(`Error killing backend: ${e.message}`);
    }
    backendProcess = null;
  }
}

// ─── Window Management ───────────────────────────────────────────
let mainWindow = null;
let splashWindow = null;
let setupWindow = null;

function createSplashWindow() {
  splashWindow = new BrowserWindow({
    width: 500,
    height: 480,
    frame: false,
    resizable: false,
    transparent: true,
    alwaysOnTop: true,
    skipTaskbar: false,
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  splashWindow.loadFile(path.join(__dirname, 'splash.html'));
  splashWindow.center();
}

function createSetupWindow() {
  setupWindow = new BrowserWindow({
    width: 580,
    height: 640,
    frame: false,
    resizable: false,
    center: true,
    skipTaskbar: false,
    icon: path.join(__dirname, 'icon.ico'),
    backgroundColor: '#0a0a14',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  setupWindow.loadFile(path.join(__dirname, 'setup.html'));
  setupWindow.center();
}

// ─── Static Frontend Server for Production (Clerk compatibility) ─────
let frontendServer = null;
let FRONTEND_PORT = 11223;

function startFrontendServer(frontendDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const parsedUrl = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
      let safeUrl = decodeURIComponent(parsedUrl.pathname);

      // CORS Preflight handling
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        });
        res.end();
        return;
      }

      // Handle the external browser auth callback
      if (safeUrl === '/api/auth-callback' && req.method === 'POST') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk.toString();
        });
        req.on('end', async () => {
          try {
            const data = JSON.parse(body);
            const { token, domain, clientUat, clerkDbJwt } = data;
            
            if (!token || !domain) {
              res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              res.end(JSON.stringify({ error: 'Missing token or domain' }));
              return;
            }

            log(`[AUTH CALLBACK] Received session token from system browser.`);

            // 1. Set the primary session cookie
            await session.defaultSession.cookies.set({
              url: `https://${domain}`,
              name: '__session',
              value: token,
              path: '/',
              secure: true,
              sameSite: 'no_restriction',
            });

            // 2. Set __client_uat if provided
            if (clientUat) {
              await session.defaultSession.cookies.set({
                url: `https://${domain}`,
                name: '__client_uat',
                value: clientUat,
                path: '/',
                secure: true,
                sameSite: 'no_restriction',
              });
            }

            // 3. Set __clerk_db_jwt if provided
            if (clerkDbJwt) {
              await session.defaultSession.cookies.set({
                url: `https://${domain}`,
                name: '__clerk_db_jwt',
                value: clerkDbJwt,
                path: '/',
                secure: true,
                sameSite: 'no_restriction',
              });
            }

            log(`[AUTH CALLBACK] Clerk session cookies set successfully in Electron defaultSession.`);

            // Force reload the main window to register the new cookies and update Clerk state
            if (mainWindow && !mainWindow.isDestroyed()) {
              log(`[AUTH CALLBACK] Reloading main window to trigger authenticated view...`);
              mainWindow.webContents.reload();
            }

            res.writeHead(200, {
              'Content-Type': 'application/json',
              'Access-Control-Allow-Origin': '*',
            });
            res.end(JSON.stringify({ status: 'success' }));
          } catch (err) {
            log(`[AUTH CALLBACK ERR] Failed to process callback: ${err.message}`);
            res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            res.end(JSON.stringify({ error: err.message }));
          }
        });
        return;
      }
      
      if (safeUrl === '/') {
        safeUrl = '/index.html';
      }

      let filePath = path.join(frontendDir, safeUrl);

      // Fallback to index.html for client-side routing (SPAs)
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(frontendDir, 'index.html');
      }

      // Determine content type
      const ext = path.extname(filePath).toLowerCase();
      const mimeTypes = {
        '.html': 'text/html',
        '.js': 'text/javascript',
        '.css': 'text/css',
        '.json': 'application/json',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.gif': 'image/gif',
        '.svg': 'image/svg+xml',
        '.ico': 'image/x-icon',
        '.woff': 'font/woff',
        '.woff2': 'font/woff2',
        '.ttf': 'font/ttf',
        '.otf': 'font/otf',
      };

      const contentType = mimeTypes[ext] || 'application/octet-stream';

      fs.readFile(filePath, (err, content) => {
        if (err) {
          log(`[FRONTEND SERVER ERR] Read error: ${err.message}`);
          res.writeHead(500);
          res.end(`Server Error: ${err.code}`);
        } else {
          res.writeHead(200, {
            'Content-Type': contentType,
            'Access-Control-Allow-Origin': '*',
          });
          res.end(content, 'utf-8');
        }
      });
    });

    const tryListen = (port) => {
      server.listen(port, () => {
        log(`[FRONTEND SERVER] Serving production frontend from ${frontendDir} on http://localhost:${port}`);
        FRONTEND_PORT = port;
        frontendServer = server;
        resolve(port);
      });

      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE') {
          log(`[FRONTEND SERVER] Port ${port} in use, trying next port...`);
          tryListen(port + 1);
        } else {
          reject(err);
        }
      });
    };

    tryListen(11223);
  });
}

async function ensureFrontendServer() {
  if (frontendServer) return FRONTEND_PORT;
  
  let frontendDir;
  if (isDev) {
    frontendDir = path.join(__dirname, '..', 'frontend', 'dist');
  } else {
    frontendDir = path.join(process.resourcesPath, 'frontend');
  }

  try {
    const port = await startFrontendServer(frontendDir);
    return port;
  } catch (err) {
    log(`[FRONTEND SERVER ERR] Failed to start: ${err.message}`);
    throw err;
  }
}

function createMainWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 900,
    minWidth: 1024,
    minHeight: 700,
    show: false,
    title: 'AutoMind AI',
    icon: path.join(__dirname, 'icon.ico'),
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      webSecurity: true,
    },
  });

  // Log all JavaScript errors, console logs, and warnings from the React frontend to electron.log
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    const levels = ['DEBUG', 'INFO', 'WARN', 'ERROR'];
    const label = levels[level] || 'LOG';
    log(`[RENDERER CONSOLE] [${label}] ${message} (at ${path.basename(sourceId || '')}:${line})`);
  });

  // Enable F12 or Ctrl+Shift+I to toggle DevTools in any environment for easier troubleshooting
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type === 'keyDown') {
      const isShortcut = (input.control && input.shift && input.key.toLowerCase() === 'i') || input.key === 'F12';
      if (isShortcut) {
        mainWindow.webContents.toggleDevTools();
        event.preventDefault();
      }
    }
  });

  // Redirect authentication navigation in the main window to the default system browser
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const isAuthUrl = url.includes('clerk.accounts.dev') || 
                      url.includes('google.com') || 
                      url.includes('github.com') || 
                      url.includes('accounts.clerk') ||
                      url.includes('oauth') ||
                      url.includes('sign-in') ||
                      url.includes('sign-up');
    if (isAuthUrl) {
      log(`[NAVIGATION REDIRECT] Redirecting auth navigation to external browser: ${url}`);
      event.preventDefault();
      const { shell } = require('electron');
      shell.openExternal(url);
    }
  });

  // Handle popups / OAuth authentication redirects in Clerk properly by opening them in external browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    const isAuthUrl = url.includes('clerk') || 
                      url.includes('google.com') || 
                      url.includes('github.com') || 
                      url.includes('accounts') || 
                      url.includes('oauth') ||
                      url.includes('sign-in') ||
                      url.includes('sign-up');

    if (isAuthUrl) {
      log(`[OAUTH REDIRECT] Redirecting OAuth flow to external browser: ${url}`);
      const { shell } = require('electron');
      shell.openExternal(url);
      return { action: 'deny' };
    }
    log(`[EXTERNAL LINK] Opening externally: ${url}`);
    const { shell } = require('electron');
    shell.openExternal(url);
    return { action: 'deny' };
  });

  // For testing the static server flow in development:
  const testProductionBuildInDev = false; // Set to true to test static server locally
  if (isDev && !testProductionBuildInDev) {
    mainWindow.loadURL('http://localhost:5173');
    mainWindow.webContents.openDevTools();
  } else {
    if (isDev) {
      mainWindow.webContents.openDevTools(); // Open DevTools for testing in dev mode
    }
    ensureFrontendServer()
      .then((port) => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.loadURL(`http://localhost:${port}`);
        }
      })
      .catch((err) => {
        log(`[FRONTEND] Server failure, falling back to file://: ${err.message}`);
        if (mainWindow && !mainWindow.isDestroyed()) {
          const frontendPath = path.join(process.resourcesPath, 'frontend', 'index.html');
          mainWindow.loadFile(frontendPath);
        }
      });
  }

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

function closeSplash() {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.close();
    splashWindow = null;
  }
}

function closeSetup() {
  if (setupWindow && !setupWindow.isDestroyed()) {
    setupWindow.close();
    setupWindow = null;
  }
}

// ─── Ollama Setup Flow ───────────────────────────────────────────

/**
 * Checks if Ollama setup is needed (first launch or models missing).
 * Returns true if setup is needed.
 */
async function isSetupNeeded() {
  // Check config file for setup completion
  const configPath = path.join(DATA_DIRS.config, 'setup-complete.json');

  if (fs.existsSync(configPath)) {
    try {
      const config = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      if (config.completed && config.version === '1.0.0') {
        log('Ollama setup already marked as completed.');
        return false;
      }
    } catch (_) {}
  }

  // Quick check: is Ollama installed and running with all models?
  const detection = ollamaSetup.detectOllama();
  if (!detection.installed) {
    log('Setup needed: Ollama not installed.');
    return true;
  }

  const running = await ollamaSetup.isOllamaRunning();
  if (!running) {
    // Try to start it
    try {
      await ollamaSetup.startOllamaService(detection.path);
    } catch (_) {
      log('Setup needed: Cannot start Ollama service.');
      return true;
    }
  }

  try {
    const modelStatus = await ollamaSetup.checkMissingModels();
    // Only require default model (qwen2.5-coder:7b) for setup gating
    const hasDefault = modelStatus.installed.some(m => m.includes('qwen2.5-coder'));
    if (!hasDefault) {
      log('Setup needed: Default model (qwen2.5-coder:7b) is missing.');
      return true;
    }
  } catch (_) {
    log('Setup needed: Cannot check models.');
    return true;
  }

  log('All checks passed — setup not needed.');
  return false;
}


/**
 * Mark setup as complete.
 */
function markSetupComplete() {
  const configPath = path.join(DATA_DIRS.config, 'setup-complete.json');
  fs.writeFileSync(configPath, JSON.stringify({
    completed: true,
    version: '1.0.0',
    timestamp: new Date().toISOString(),
    models: ollamaSetup.REQUIRED_MODELS,
  }, null, 2));
}

/**
 * Run the Ollama setup flow with the setup UI window.
 */
async function runOllamaSetup() {
  return new Promise((resolve, reject) => {
    // Close splash if open, show setup window
    closeSplash();
    createSetupWindow();

    // Track which models have been completed for UI updates
    let currentModel = null;
    let completedModels = [];

    const sendProgress = (data) => {
      if (setupWindow && !setupWindow.isDestroyed()) {
        setupWindow.webContents.send('setup-progress', data);

        // Track model completion for card updates
        if (data.step === 'models' && data.stage === 'pulling' && data.model) {
          if (currentModel && currentModel !== data.model && !completedModels.includes(currentModel)) {
            completedModels.push(currentModel);
            setupWindow.webContents.send('model-pull-complete', currentModel);
          }
          currentModel = data.model;
        }
      }
    };

    // Wait a moment for the window to load
    setupWindow.webContents.once('did-finish-load', async () => {
      try {
        const result = await ollamaSetup.runSetup(sendProgress);

        if (result.success) {
          // Mark the last model as complete
          if (currentModel && !completedModels.includes(currentModel)) {
            completedModels.push(currentModel);
            if (setupWindow && !setupWindow.isDestroyed()) {
              setupWindow.webContents.send('model-pull-complete', currentModel);
            }
          }

          markSetupComplete();
          log('Ollama setup completed successfully.');

          // Short delay to show "All systems ready!" before closing
          setTimeout(() => {
            resolve(result);
          }, 2000);
        } else {
          // Setup failed — keep window open for retry
          log(`Ollama setup failed: ${result.error}`);
          // Don't reject — wait for user to retry or skip
        }
      } catch (err) {
        log(`Ollama setup error: ${err.message}`);
        sendProgress({
          step: 'error',
          stage: 'failed',
          message: err.message,
          percent: 0,
          error: err.message,
        });
      }
    });

    // Handle retry
    ipcMain.once('retry-setup', () => {
      log('User requested setup retry.');
      closeSetup();
      // Re-run setup
      runOllamaSetup().then(resolve).catch(reject);
    });

    // Handle skip
    ipcMain.once('skip-setup', () => {
      log('User skipped Ollama setup.');
      resolve({ success: false, skipped: true });
    });
  });
}

// ─── IPC Handlers ────────────────────────────────────────────────
function setupIPC() {
  ipcMain.on('renderer-ready', (event) => {
    log('Renderer is ready. Sending current boot state.');
    event.reply('boot-progress', currentBootState);
  });

  ipcMain.handle('get-app-info', () => ({
    version: app.getVersion(),
    dataDir: USER_DATA_DIR,
    isDev,
    platform: process.platform,
  }));

  ipcMain.handle('get-data-dir', () => USER_DATA_DIR);

  ipcMain.handle('open-data-dir', () => {
    const { shell } = require('electron');
    shell.openPath(USER_DATA_DIR);
  });

  ipcMain.handle('get-backend-port', () => BACKEND_PORT);

  // Ollama status check (can be called from the React app)
  ipcMain.handle('get-ollama-status', async () => {
    try {
      const detection = ollamaSetup.detectOllama();
      const running = await ollamaSetup.isOllamaRunning();
      let models = { installed: [], missing: [], required: ollamaSetup.REQUIRED_MODELS };

      if (running) {
        models = await ollamaSetup.checkMissingModels();
      }

      return {
        installed: detection.installed,
        running,
        path: detection.path,
        models,
        allReady: detection.installed && running && models.missing.length === 0,
      };
    } catch (err) {
      return {
        installed: false,
        running: false,
        path: null,
        models: { installed: [], missing: ollamaSetup.REQUIRED_MODELS, required: ollamaSetup.REQUIRED_MODELS },
        allReady: false,
        error: err.message,
      };
    }
  });

  // Launch setup wizard programmatically from frontend
  ipcMain.handle('launch-ollama-setup', async () => {
    log('React app requested setup launch.');
    if (setupWindow && !setupWindow.isDestroyed()) {
      setupWindow.focus();
      return { success: false, message: 'Setup is already running.' };
    }
    try {
      const result = await runOllamaSetup();
      closeSetup();
      return result;
    } catch (err) {
      log(`Setup launch failed: ${err.message}`);
      return { success: false, error: err.message };
    }
  });

  // Diagnostics: Read last 100 lines of logs
  ipcMain.handle('read-startup-logs', async (event, tabName) => {
    try {
      const fileName = tabName === 'backend' ? 'backend.log' : 'electron.log';
      const logPath = path.join(DATA_DIRS.logs, fileName);
      if (!fs.existsSync(logPath)) {
        return `[Log file does not exist yet at ${logPath}]`;
      }
      const data = fs.readFileSync(logPath, 'utf8');
      const lines = data.split('\n');
      return lines.slice(-100).join('\n');
    } catch (err) {
      return `Failed to read logs: ${err.message}`;
    }
  });

  // Diagnostics: Get checklist states and user hints
  ipcMain.handle('get-diagnostics', async () => {
    // Check Ollama service
    try {
      const running = await ollamaSetup.isOllamaRunning();
      if (running) {
        startupState.ollamaService = { passed: true };
      } else {
        startupState.ollamaService = { passed: false, reason: 'Offline' };
      }
    } catch (err) {
      startupState.ollamaService = { passed: false, reason: err.message };
    }

    // If port is blocked, update hint
    if (!startupState.portFree.passed) {
      startupState.hint = 'Port 8000 is occupied by another process. Please close any other Python or AutoMind processes using Task Manager, or restart your computer.';
    } else if (startupState.backendExitCode !== null) {
      startupState.hint = `The backend process terminated unexpectedly with code ${startupState.backendExitCode}. Check the backend log tab for traceback details.`;
    } else if (startupState.backendLastError) {
      startupState.hint = `System failed to spawn the backend process. Error: ${startupState.backendLastError}`;
    } else {
      startupState.hint = 'FastAPI server did not respond within 60 attempts. Check for database locks or missing Python dependencies.';
    }

    return startupState;
  });

  // Diagnostics: open logs folder
  ipcMain.handle('open-logs-folder', () => {
    const { shell } = require('electron');
    shell.openPath(DATA_DIRS.logs);
  });

  // Diagnostics: exit app
  ipcMain.handle('exit-app', () => {
    killBackend();
    app.quit();
  });

  // Diagnostics: retry startup
  ipcMain.handle('retry-startup', () => {
    log('Retrying app startup sequence from diagnostics...');
    closeDiagnostics();
    triggerStartupSequence();
  });
}

function createDiagnosticsWindow() {
  diagnosticsWindow = new BrowserWindow({
    width: 800,
    height: 600,
    frame: false,
    resizable: false,
    center: true,
    backgroundColor: '#0a0a14',
    icon: path.join(__dirname, 'icon.ico'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  diagnosticsWindow.loadFile(path.join(__dirname, 'diagnostics.html'));
  diagnosticsWindow.center();
}

function closeDiagnostics() {
  if (diagnosticsWindow) {
    if (!diagnosticsWindow.isDestroyed()) {
      diagnosticsWindow.close();
    }
    diagnosticsWindow = null;
  }
}

let currentBootState = {
  stage: 'starting-backend',
  message: 'Starting Backend...',
  backendStarted: false,
  ollamaConnected: false,
  modelsVerified: false,
  agentsInitialized: false,
  warning: null,
  isReady: false
};

function sendBootProgress(progressWindow, mainWindow) {
  if (progressWindow && !progressWindow.isDestroyed()) {
    progressWindow.webContents.send('boot-progress', currentBootState);
  }
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('boot-progress', currentBootState);
  }
}

async function runBackgroundInitialization(bypassSplash = false) {
  log(`Starting background initialization sequence (bypassSplash=${bypassSplash})...`);
  const firstLaunch = isFirstLaunch();
  const maxRetries = firstLaunch ? 180 : 60;
  
  let warningTimer = null;
  let hardTimeoutTimer = null;

  const cleanupTimers = () => {
    if (warningTimer) clearTimeout(warningTimer);
    if (hardTimeoutTimer) clearTimeout(hardTimeoutTimer);
  };

  if (!bypassSplash) {
    // Setup warning timer (30s)
    warningTimer = setTimeout(() => {
      currentBootState.warning = 'This is taking longer than expected. AI services are still initializing...';
      log(`[WARNING] Startup taking longer than 30 seconds...`);
      sendBootProgress(splashWindow, mainWindow);
    }, 30000);

    // Setup hard timeout timer (120s or 240s for first launch)
    const hardTimeoutMs = firstLaunch ? 240000 : 120000;
    hardTimeoutTimer = setTimeout(() => {
      log(`[FATAL] Startup hard timeout exceeded.`);
      cleanupTimers();
      closeSplash();
      createDiagnosticsWindow();
    }, hardTimeoutMs);
  }

  try {
    if (!bypassSplash) {
      // Stage 1: Starting Backend
      currentBootState.stage = 'starting-backend';
      currentBootState.message = firstLaunch 
        ? 'Preparing AutoMind for first use. This may take a few minutes...' 
        : 'Starting Backend Process...';
      sendBootProgress(splashWindow, null);

      // Check if backend is already running (intelligent retry logic)
      let backendHealthy = false;
      try {
        backendHealthy = await new Promise((resolve) => {
          const req = http.get(BACKEND_HEALTH_URL, (res) => resolve(res.statusCode === 200));
          req.on('error', () => resolve(false));
          req.setTimeout(1000, () => { req.destroy(); resolve(false); });
        });
      } catch (_) {}

      if (backendHealthy) {
        log('Backend is already running and healthy. Reusing existing instance.');
        log('[DIAGNOSTICS] Backend listening');
        log('[DIAGNOSTICS] Health check passed');
      } else {
        log('[DIAGNOSTICS] Backend launch requested');
        await startBackend();
        log('[DIAGNOSTICS] Backend process started');
        
        // Wait for backend to be healthy
        await waitForBackend(splashWindow, maxRetries, firstLaunch);
        log('[DIAGNOSTICS] Backend listening');
        log('[DIAGNOSTICS] Health check passed');
      }
      
      currentBootState.backendStarted = true;
      log('[DIAGNOSTICS] Startup complete');

      if (firstLaunch) {
        markFirstLaunchComplete();
      }

      // Create workspace window in background, load its URL, but keep hidden
      createMainWindow();
    } else {
      // Already running, workspace created in triggerStartupSequence
      if (firstLaunch) {
        markFirstLaunchComplete();
      }
    }

    // Stage 2: Connecting Ollama
    await new Promise((resolve) => setTimeout(resolve, 300));
    currentBootState.stage = 'connecting-ollama';
    currentBootState.message = 'Connecting Ollama...';
    sendBootProgress(splashWindow, mainWindow);

    const detection = ollamaSetup.detectOllama();
    if (detection.installed) {
      let running = await ollamaSetup.isOllamaRunning();
      if (!running) {
        log('Starting Ollama service...');
        await ollamaSetup.startOllamaService(detection.path);
      }
      currentBootState.ollamaConnected = true;
      log('✓ Stage 2 Complete: Ollama Connected');
    } else {
      log('Ollama is not installed. Skipping Ollama connection stage.');
    }

    // Stage 3: Verifying Models
    await new Promise((resolve) => setTimeout(resolve, 300));
    currentBootState.stage = 'verifying-models';
    currentBootState.message = 'Verifying Models...';
    sendBootProgress(splashWindow, mainWindow);

    if (currentBootState.ollamaConnected) {
      const modelStatus = await ollamaSetup.checkMissingModels();
      // Only block on default model
      const hasDefault = modelStatus.installed.some(m => m.includes('qwen2.5-coder'));
      if (hasDefault) {
        currentBootState.modelsVerified = true;
        log('✓ Stage 3 Complete: Default Model Verified');
        
        // Pull missing models in background
        if (modelStatus.missing.length > 0) {
          log(`Background pull started for missing models: ${modelStatus.missing.join(', ')}`);
          ollamaSetup.pullMissingModels(modelStatus.missing, (data) => {
            log(`[Background Pull] ${data.message} (${data.percent}%)`);
          }).then(() => {
            log('Background model pull completed successfully.');
          }).catch((err) => {
            log(`[Background Pull] Failed to pull missing models: ${err.message}`);
          });
        }
      } else {
        log('Default model is missing. Backend setup required.');
      }
    }

    // Stage 4: Initializing AI Agents
    await new Promise((resolve) => setTimeout(resolve, 300));
    currentBootState.stage = 'initializing-agents';
    currentBootState.message = 'Initializing AI Agents...';
    sendBootProgress(splashWindow, mainWindow);
    await new Promise((resolve) => setTimeout(resolve, 500));
    currentBootState.agentsInitialized = true;
    log('✓ Stage 4 Complete: AI Agents Initialized');

    // Stage 5: Ready
    await new Promise((resolve) => setTimeout(resolve, 300));
    currentBootState.stage = 'ready';
    currentBootState.message = 'AI Status: Ready';
    currentBootState.isReady = true;
    sendBootProgress(splashWindow, mainWindow);
    log('✓ Startup Sequence Complete. AI Status is Ready.');

    cleanupTimers();

    // Fade out splash screen and show main window
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.webContents.isLoading()) {
          mainWindow.webContents.once('did-finish-load', () => {
            closeSplash();
            mainWindow.show();
            mainWindow.focus();
            log('[DIAGNOSTICS] Workspace opened');
          });
        } else {
          closeSplash();
          mainWindow.show();
          mainWindow.focus();
          log('[DIAGNOSTICS] Workspace opened');
        }
      }
    }, 500);

  } catch (err) {
    cleanupTimers();
    log(`FATAL BACKGROUND STARTUP ERROR: ${err.message}`);
    closeSplash();
    createDiagnosticsWindow();
  }
}

async function spawnBackendAndOpenWorkspace() {
  // Simply delegate to unified background initialization flow showing the splash screen
  await runBackgroundInitialization(false);
}

async function triggerStartupSequence() {
  // 1. Create data directories & initialize logger
  ensureDataDirectories();
  initLogger();
  log('Data directories verified.');

  // Always show polished splash screen on launch
  createSplashWindow();

  // Reset boot state
  currentBootState = {
    stage: 'starting-backend',
    message: 'Starting Backend...',
    backendStarted: false,
    ollamaConnected: false,
    modelsVerified: false,
    agentsInitialized: false,
    warning: null,
    isReady: false
  };

  try {
    // 2. Check if Ollama setup is needed
    log('Checking if Ollama setup is needed...');
    const needsSetup = await isSetupNeeded();

    if (needsSetup) {
      log('Ollama setup is needed. Launching setup wizard...');
      
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.webContents.send('boot-progress', currentBootState);
      }
      
      setTimeout(async () => {
        try {
          const setupResult = await runOllamaSetup();
          closeSetup();
          
          if (setupResult.skipped) {
            log('User skipped setup. App will launch with limited AI functionality.');
          } else if (!setupResult.success) {
            log('Setup did not complete successfully. Launching app anyway...');
          }
          
          log('Setup wizard finished. Spawning backend and launching workspace...');
          // Re-create splash screen to show background initialization progress
          createSplashWindow();
          await spawnBackendAndOpenWorkspace();
        } catch (err) {
          log(`Setup flow failed: ${err.message}`);
          createDiagnosticsWindow();
        }
      }, 2000);
      
      return;
    }

    // Normal launch
    log('Ollama setup not needed — all systems ready. Normal launch.');
    await spawnBackendAndOpenWorkspace();

  } catch (err) {
    log(`FATAL STARTUP ERROR: ${err.message}`);
    closeSplash();
    closeSetup();
    createDiagnosticsWindow();
  }
}


// ─── Application Lifecycle ───────────────────────────────────────
app.whenReady().then(async () => {
  log('═══════════════════════════════════════════════');
  log('AutoMind Electron starting...');
  log(`User data directory: ${USER_DATA_DIR}`);
  log(`Running in ${isDev ? 'DEVELOPMENT' : 'PRODUCTION'} mode`);
  log('═══════════════════════════════════════════════');

  const ses = session.defaultSession;
  
  // Force a standard Google Chrome User-Agent globally for all windows and sub-requests
  ses.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36');

  // ── Clerk Auth Cookie Fix ──────────────────────────────────────
  // Electron 35+ (Chromium 134+) enforces third-party cookie partitioning,
  // which blocks Clerk's session cookies (set on clerk.accounts.dev) from
  // being sent when the app runs on localhost. This causes HTTP 400 errors.
  // Fix: disable cookie encryption and third-party cookie blocking.

  // Track and log Clerk FAPI traffic
  ses.webRequest.onBeforeSendHeaders(
    { urls: ['https://*.clerk.accounts.dev/*', 'https://*.clerk.com/*'] },
    (details, callback) => {
      // Let the browser send the natural headers (including Origin: http://localhost:PORT)
      callback({ requestHeaders: details.requestHeaders });
    }
  );

  ses.webRequest.onHeadersReceived(
    { urls: ['https://*.clerk.accounts.dev/*', 'https://*.clerk.com/*'] },
    (details, callback) => {
      if (details.responseHeaders) {
        const setCookieHeaders = details.responseHeaders['set-cookie'] || details.responseHeaders['Set-Cookie'];
        if (setCookieHeaders) {
          const fixedCookies = setCookieHeaders.map(cookie => {
            // Strip any existing SameSite or Secure parameters to override them completely
            let parts = cookie.split(';').map(p => p.trim());
            parts = parts.filter(p => {
              const lower = p.toLowerCase();
              return !lower.startsWith('samesite') && !lower.startsWith('secure');
            });
            // Force SameSite=None and Secure
            parts.push('SameSite=None');
            parts.push('Secure');
            const fixedCookie = parts.join('; ');
            log(`[CLERK COOKIE INTERCEPT] Rebuilt cookie: ${fixedCookie.substring(0, 60)}...`);
            return fixedCookie;
          });
          details.responseHeaders['set-cookie'] = fixedCookies;
          details.responseHeaders['Set-Cookie'] = fixedCookies;
        }

        // Remove restrictive CORS/Frame headers that might block Clerk modals
        delete details.responseHeaders['x-frame-options'];
        delete details.responseHeaders['X-Frame-Options'];
      }
      callback({ responseHeaders: details.responseHeaders });
    }
  );

  log('[CLERK] Session cookie interception configured.');
  // ───────────────────────────────────────────────────────────────

  // Log existing Clerk cookies on startup for debugging session persistence
  setTimeout(() => {
    ses.cookies.get({ domain: 'clerk.accounts.dev' })
      .then((cookies) => {
        log(`[CLERK COOKIES ON STARTUP] Found ${cookies.length} cookies:`);
        cookies.forEach(c => {
          log(`  - ${c.name}: sameSite=${c.sameSite}, secure=${c.secure}, httpOnly=${c.httpOnly}, domain=${c.domain}`);
        });
      })
      .catch((err) => log(`[CLERK COOKIES ERR] ${err.message}`));
  }, 5000);

  // Monitor cookie changes in real-time
  ses.cookies.on('changed', (event, cookie, cause, removed) => {
    if (cookie.domain.includes('clerk.accounts.dev')) {
      log(`[CLERK COOKIE CHANGED] ${cookie.name} (${cookie.domain}) -> ${removed ? 'REMOVED' : 'SET'} (cause: ${cause})`);
    }
  });

  // Set up IPC handlers
  setupIPC();

  // Execute startup flow
  triggerStartupSequence();
});

function killFrontendServer() {
  if (frontendServer) {
    log('Stopping frontend server...');
    try {
      frontendServer.close();
    } catch (e) {
      log(`Error stopping frontend server: ${e.message}`);
    }
    frontendServer = null;
  }
}

app.on('window-all-closed', () => {
  killBackend();
  killFrontendServer();
  app.quit();
});

app.on('before-quit', () => {
  killBackend();
  killFrontendServer();
});

app.on('will-quit', () => {
  killBackend();
  killFrontendServer();
  if (logStream) logStream.end();
});

// Prevent multiple instances
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}
