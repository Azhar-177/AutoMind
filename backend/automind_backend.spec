# -*- mode: python ; coding: utf-8 -*-
"""
PyInstaller spec file for AutoMind FastAPI Backend.
Bundles the complete Python runtime + all dependencies into a single directory.

Usage:
  cd backend
  pyinstaller automind_backend.spec

Output:
  backend/dist/automind_backend/automind_backend.exe
"""

import os
import sys
from PyInstaller.utils.hooks import collect_data_files, collect_submodules

block_cipher = None

# Collect all hidden imports that PyInstaller might miss
hidden_imports = [
    # FastAPI + Uvicorn
    'fastapi',
    'uvicorn',
    'uvicorn.logging',
    'uvicorn.loops',
    'uvicorn.loops.auto',
    'uvicorn.protocols',
    'uvicorn.protocols.http',
    'uvicorn.protocols.http.auto',
    'uvicorn.protocols.websockets',
    'uvicorn.protocols.websockets.auto',
    'uvicorn.lifespan',
    'uvicorn.lifespan.on',
    'uvicorn.lifespan.off',
    'starlette',
    'starlette.routing',
    'starlette.responses',
    'starlette.middleware',
    'starlette.middleware.cors',

    # SQLAlchemy
    'sqlalchemy',
    'sqlalchemy.ext.declarative',
    'sqlalchemy.orm',
    'sqlalchemy.dialects.sqlite',

    # Pydantic
    'pydantic',
    'pydantic.deprecated',
    'pydantic.deprecated.decorator',

    # LangChain + Ollama
    'langchain_ollama',
    'langchain_core',
    'langgraph',
    'langgraph.graph',

    # Data libraries
    'pandas',
    'numpy',
    'openpyxl',
    'xlrd',

    # Auth
    'jose',
    'jose.jwt',
    'passlib',
    'passlib.hash',
    'bcrypt',

    # Websockets
    'websockets',

    # Other
    'multipart',
    'python_multipart',
    'pypdf',
    'httptools',
    'dotenv',
    'anyio',
    'anyio._backends',
    'anyio._backends._asyncio',
    'sniffio',
    'h11',
    'httpcore',
    'httpx',
    'certifi',
    'charset_normalizer',
    'idna',
    'requests',
    'urllib3',
    'scipy',
    'scipy.stats',
]

# Collect submodules for key packages
for pkg in ['uvicorn', 'fastapi', 'starlette', 'pydantic', 'sqlalchemy', 'langchain_core', 'langchain_ollama', 'langgraph']:
    try:
        hidden_imports.extend(collect_submodules(pkg))
    except Exception:
        pass

# Collect data files
datas = []
for pkg in ['starlette', 'fastapi', 'pydantic', 'langchain_core', 'langchain_ollama', 'langgraph']:
    try:
        datas.extend(collect_data_files(pkg))
    except Exception:
        pass

a = Analysis(
    ['main.py'],
    pathex=['.'],
    binaries=[],
    datas=datas,
    hiddenimports=hidden_imports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        'tkinter',
        'matplotlib',
        'PIL',
        'IPython',
        'jupyter',
        'notebook',
        'pytest',
        'sphinx',
        'pip',
        'tensorflow',
        'torch',
        'spacy',
        'pyarrow',
        'llvmlite',
        'numba',
        'nltk',
        'h5py',
    ],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name='automind_backend',
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=True,
    console=True,  # Keep console for logging; Electron hides it via windowsHide
    disable_windowed_traceback=False,
    argv_emulation=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=True,
    upx_exclude=[],
    name='automind_backend',
)
