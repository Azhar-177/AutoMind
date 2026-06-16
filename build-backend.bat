@echo off
REM ============================================================
REM  Build AutoMind FastAPI Backend with PyInstaller
REM  Output: backend/dist/automind_backend/automind_backend.exe
REM ============================================================

echo.
echo ===================================================
echo   AutoMind Backend Build (PyInstaller)
echo ===================================================
echo.

REM Check if Python is available
python --version >nul 2>&1
if errorlevel 1 (
    echo [ERROR] Python is not installed or not in PATH.
    echo Please install Python 3.10+ and try again.
    exit /b 1
)

REM Check if PyInstaller is available
python -m PyInstaller --version >nul 2>&1
if errorlevel 1 (
    echo [INFO] PyInstaller not found. Installing...
    pip install pyinstaller
)

REM Navigate to backend directory
pushd backend

REM Clean previous builds
echo [1/3] Cleaning previous build artifacts...
if exist "dist" rmdir /s /q dist
if exist "build" rmdir /s /q build

REM Install backend dependencies
echo [2/3] Installing backend dependencies...
pip install -r requirements.txt
pip install pandas numpy openpyxl xlrd scipy langchain-ollama langgraph httptools python-multipart

REM Run PyInstaller
echo [3/3] Building backend executable...
python -m PyInstaller automind_backend.spec --noconfirm

if errorlevel 1 (
    echo.
    echo [ERROR] PyInstaller build failed!
    popd
    exit /b 1
)

popd

echo.
echo ===================================================
echo   Backend build complete!
echo   Output: backend\dist\automind_backend\
echo ===================================================
echo.
