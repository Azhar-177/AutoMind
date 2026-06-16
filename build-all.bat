@echo off
REM ============================================================
REM  AutoMind Desktop — Complete Build Pipeline
REM
REM  This script builds everything from source:
REM    1. FastAPI backend → PyInstaller .exe
REM    2. React frontend  → Vite production build
REM    3. Electron app     → NSIS Windows installer
REM
REM  Prerequisites:
REM    - Python 3.10+ with pip
REM    - Node.js 18+ with npm
REM    - All project dependencies installed
REM ============================================================

echo.
echo =====================================================
echo   AutoMind Desktop — Full Build Pipeline
echo =====================================================
echo.
echo   Step 1: Build FastAPI backend (PyInstaller)
echo   Step 2: Build React frontend (Vite)
echo   Step 3: Package Electron app (electron-builder)
echo.
echo =====================================================
echo.

REM ─── Step 1: Build Backend ──────────────────────────
echo.
echo [STEP 1/3] Building FastAPI backend...
echo ─────────────────────────────────────
call build-backend.bat
if errorlevel 1 (
    echo [FATAL] Backend build failed. Aborting.
    exit /b 1
)

REM Verify backend output exists
if not exist "backend\dist\automind_backend\automind_backend.exe" (
    echo [FATAL] Backend executable not found after build.
    exit /b 1
)
echo [OK] Backend build verified.
echo.

REM ─── Step 2: Build Frontend ─────────────────────────
echo [STEP 2/3] Building React frontend...
echo ─────────────────────────────────────

pushd frontend

REM Install frontend dependencies if needed
if not exist "node_modules" (
    echo [INFO] Installing frontend dependencies...
    call npm install
)

REM Build production bundle
call npm run build
if errorlevel 1 (
    echo [FATAL] Frontend build failed. Aborting.
    popd
    exit /b 1
)

popd

REM Verify frontend build output
if not exist "frontend\dist\index.html" (
    echo [FATAL] Frontend build output not found.
    exit /b 1
)
echo [OK] Frontend build verified.
echo.

REM ─── Step 3: Build Electron Installer ───────────────
echo [STEP 3/3] Packaging Electron installer...
echo ─────────────────────────────────────

REM Install root dependencies (Electron + electron-builder)
if not exist "node_modules" (
    echo [INFO] Installing Electron dependencies...
    call npm install
)

REM Run electron-builder
call npx electron-builder --win --x64
if errorlevel 1 (
    echo [FATAL] Electron builder failed. Aborting.
    exit /b 1
)

echo.
echo =====================================================
echo   BUILD COMPLETE!
echo =====================================================
echo.
echo   Installer location: dist_electron\
echo.
echo   Look for: AutoMind-Setup-1.0.0.exe
echo.
echo =====================================================
