# ─── Langchain Debug Hotfix ───────────────────────────────────────
import sys
from types import ModuleType
try:
    import langchain
    if not hasattr(langchain, "debug"):
        langchain.debug = False
    if not hasattr(langchain, "verbose"):
        langchain.verbose = False
    if not hasattr(langchain, "llm_cache"):
        langchain.llm_cache = None
except Exception:
    langchain_mock = ModuleType("langchain")
    langchain_mock.debug = False
    langchain_mock.verbose = False
    langchain_mock.llm_cache = None
    sys.modules["langchain"] = langchain_mock
# ──────────────────────────────────────────────────────────────────

from fastapi import FastAPI, WebSocket, WebSocketDisconnect, UploadFile, File, Depends, HTTPException, status
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse
from sqlalchemy.orm import Session
from models.schemas import ProblemRequest
from db import init_db, get_db, ActivityHistory
import auth
from auth import get_current_user
import os
import sys
import logging


# ─── PyInstaller-Safe Writable Directory Helper ──────────────────
def get_robust_dir(env_var_name, default_subfolder):
    val = os.environ.get(env_var_name)
    if val:
        return val
    if getattr(sys, 'frozen', False):
        local_app_data = os.environ.get("LOCALAPPDATA")
        if not local_app_data:
            local_app_data = os.path.join(os.path.expanduser("~"), "AppData", "Local")
        target = os.path.join(local_app_data, "AutoMind", default_subfolder)
    else:
        target = os.path.join(os.path.dirname(os.path.abspath(__file__)), default_subfolder)
    try:
        os.makedirs(target, exist_ok=True)
    except Exception as e:
        print(f"CRITICAL: Failed to create directory '{target}': {e}", file=sys.stderr)
    return target

def get_robust_data_dir():
    val = os.environ.get("AUTOMIND_DATA_DIR")
    if val:
        return val
    if getattr(sys, 'frozen', False):
        local_app_data = os.environ.get("LOCALAPPDATA")
        if not local_app_data:
            local_app_data = os.path.join(os.path.expanduser("~"), "AppData", "Local")
        target = os.path.join(local_app_data, "AutoMind")
    else:
        target = os.path.dirname(os.path.abspath(__file__))
    try:
        os.makedirs(target, exist_ok=True)
    except Exception as e:
        print(f"CRITICAL: Failed to create directory '{target}': {e}", file=sys.stderr)
    return target

UPLOADS_DIR = get_robust_dir("AUTOMIND_UPLOADS_DIR", "uploads")
LOGS_DIR = get_robust_dir("AUTOMIND_LOGS_DIR", "logs")
DATA_DIR = get_robust_data_dir()

# ─── Configure Global Logger ─────────────────────────────────────
log_file = os.path.join(LOGS_DIR, "backend_runtime.log")
logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s [%(levelname)s] %(name)s: %(message)s",
    handlers=[
        logging.FileHandler(log_file, encoding="utf-8"),
        logging.StreamHandler(sys.stdout)
    ]
)

app = FastAPI(title="AutoMind Local Exec API")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

@app.on_event("startup")
def startup_event():
    logging.info(f"AutoMind Backend starting — Data dir: {DATA_DIR}")
    logging.info(f"  Uploads: {UPLOADS_DIR}")
    logging.info(f"  Logs: {LOGS_DIR}")
    logging.info(f"  Log File Path: {log_file}")
    
    # Check directory access
    for path_name, path_val in [("Uploads", UPLOADS_DIR), ("Logs", LOGS_DIR), ("Data", DATA_DIR)]:
        exists = os.path.exists(path_val)
        writable = os.access(path_val, os.W_OK) if exists else False
        logging.info(f"  Directory Diagnostic: '{path_name}' exists={exists}, writable={writable}")
        
    init_db()

@app.get("/health")
def health_check():
    return {"status": "ok", "service": "local_backend"}

_orchestrator = None

def get_orchestrator():
    global _orchestrator
    if _orchestrator is None:
        from graph import SwarmOrchestrator
        _orchestrator = SwarmOrchestrator()
    return _orchestrator
connected_clients = []

@app.websocket("/ws/status")
async def websocket_endpoint(websocket: WebSocket):
    await websocket.accept()
    connected_clients.append(websocket)
    try:
        while True:
            await websocket.receive_text()
    except WebSocketDisconnect:
        if websocket in connected_clients:
            connected_clients.remove(websocket)

async def broadcast_status(message: dict):
    for client in list(connected_clients):
        try:
            await client.send_json(message)
        except Exception:
            if client in connected_clients:
                connected_clients.remove(client)

# Include local routers
from routers import code as code_routes, data as data_routes

app.include_router(code_routes.router)
app.include_router(data_routes.router)

@app.post("/api/chat/upload")
async def chat_upload_files(files: list[UploadFile] = File(...)):
    uploaded = []
    for f in files:
        content = await f.read()
        try:
            text = content.decode("utf-8")
        except UnicodeDecodeError:
            text = "[Binary or unsupported file]"
        
        preview = text[:2000] + ("..." if len(text) > 2000 else "")
        uploaded.append({"filename": f.filename, "preview": preview})
    return {"status": "ok", "files": uploaded}

@app.post("/solve")
async def solve_problem(req: ProblemRequest):
    logging.info(f"Received problem request to solve (mode: {req.mode}): {req.problem[:100]}...")
    try:
        orchestrator = get_orchestrator()
        res = await orchestrator.run_pipeline(
            problem=req.problem,
            state_mode=req.mode,
            history=req.history,
            ws_callback=broadcast_status,
            file_context=req.file_context
        )
        logging.info("Pipeline solved successfully.")
        return {"status": "success", "data": res}
    except Exception as e:
        import traceback
        import sys
        import requests
        
        tb = traceback.format_exc()
        logging.error(f"EXCEPTION CAUGHT IN /solve ENDPOINT: {e}\n{tb}")
        
        # ── Diagnostic gathering ──
        diagnostics = []
        
        # 1. Check database existence and path
        from db import LOCAL_DB_PATH
        db_exists = os.path.exists(LOCAL_DB_PATH)
        diagnostics.append(f"SQLite DB path: {LOCAL_DB_PATH} (exists: {db_exists})")
        
        # 2. Check writable directories
        diagnostics.append(f"Uploads dir: {UPLOADS_DIR} (exists: {os.path.exists(UPLOADS_DIR)})")
        diagnostics.append(f"Logs dir: {LOGS_DIR} (exists: {os.path.exists(LOGS_DIR)})")
        
        # 3. Check local Ollama health status
        ollama_status = "Unknown"
        installed_models = []
        try:
            o_res = requests.get("http://127.0.0.1:11434/api/tags", timeout=2)
            ollama_status = f"Running (HTTP {o_res.status_code})"
            data = o_res.json()
            installed_models = [m["name"] for m in data.get("models", [])]
        except Exception as o_err:
            ollama_status = f"Offline/Failed to connect: {o_err}"
        diagnostics.append(f"Ollama status: {ollama_status}")
        diagnostics.append(f"Installed Ollama models: {installed_models}")
        
        # 4. Check if we are running in PyInstaller bundled mode
        is_frozen = getattr(sys, "frozen", False)
        diagnostics.append(f"Running packaged (PyInstaller frozen): {is_frozen}")
        if is_frozen:
            diagnostics.append(f"sys._MEIPASS: {getattr(sys, '_MEIPASS', 'Not defined')}")
            diagnostics.append(f"sys.executable: {sys.executable}")
            
        diagnostics_str = "\n".join(diagnostics)
        logging.error(f"Solve Diagnostics:\n{diagnostics_str}")
        
        # Format a user-friendly but detailed markdown error message to return
        error_details = {
            "research": "Pipeline execution failed.",
            "reasoning": "An exception occurred in the backend swarm.",
            "code": "",
            "critique": "",
            "optimized": "",
            "explanation": (
                f"### ❌ Backend Swarm Execution Failure\n\n"
                f"**Exception:** `{type(e).__name__}: {str(e)}`\n\n"
                f"**Traceback:**\n```python\n{tb}\n```\n\n"
                f"**System Diagnostics:**\n```\n{diagnostics_str}\n```\n\n"
                f"*Please inspect `backend_runtime.log` for full details.*"
            ),
            "optimization": ""
        }
        
        # Return HTTP 200 containing status: success and error payload so frontend displays it nicely
        return {"status": "success", "data": error_details}

# Activity History
@app.get("/api/history")
def get_history(current_user = Depends(get_current_user), db: Session = Depends(get_db)):
    history = db.query(ActivityHistory).filter(ActivityHistory.user_id == current_user.id).order_by(ActivityHistory.timestamp.desc()).all()
    res = []
    for h in history:
        res.append({
            "id": h.id,
            "title": h.title,
            "activity_type": h.activity_type,
            "subtitle": h.subtitle,
            "payload": h.payload,
            "timestamp": h.timestamp.isoformat() + "Z"
        })
    return res

@app.delete("/api/history")
def delete_history(current_user = Depends(get_current_user), db: Session = Depends(get_db)):
    db.query(ActivityHistory).filter(ActivityHistory.user_id == current_user.id).delete()
    db.commit()
    return {"success": True}

@app.get("/api/system/health")
def get_system_health():
    import requests
    import time
    try:
        start = time.time()
        res = requests.get("http://127.0.0.1:11434/api/tags", timeout=3)
        latency = round((time.time() - start) * 1000)
        if res.status_code == 200:
            models = [m["name"] for m in res.json().get("models", [])]
            model_name = "Qwen" if any("qwen" in m for m in models) else (models[0].split(":")[0].capitalize() if models else "Unknown")
            return {"status": "connected", "model": model_name, "latency": latency}
        return {"status": "disconnected", "model": "Error", "latency": 0}
    except Exception:
        return {"status": "disconnected", "model": "Offline", "latency": 0}

@app.get("/api/system/status")
def get_system_status():
    import requests
    try:
        res = requests.get("http://127.0.0.1:11434/api/tags", timeout=3)
        if res.status_code == 200:
            models = [m["name"] for m in res.json().get("models", [])]
            return {
                "status": "online",
                "models": models,
                "has_llama3": "llama3:latest" in models or "llama3" in models,
                "has_mistral": "mistral:latest" in models or "mistral" in models,
                "has_qwen": "qwen2.5-coder:7b" in models
            }
        return {"status": "error", "message": f"Ollama returned {res.status_code}"}
    except Exception as e:
        return {"status": "offline", "message": "Ollama is not running locally on port 11434."}

REQUIRED_MODELS = ["qwen2.5-coder:7b", "llama3", "mistral"]

@app.get("/api/system/ollama/verify")
def verify_ollama_models():
    """
    Comprehensive verification endpoint for Ollama + required models.
    Used by the frontend to gate AI features until all models are available.
    """
    import requests
    import time
    import shutil

    result = {
        "ollama_installed": False,
        "ollama_running": False,
        "ollama_path": shutil.which("ollama"),
        "models_ready": False,
        "models": {},
        "missing_models": [],
        "all_ready": False,
        "latency_ms": 0,
    }

    # Check if ollama binary is findable
    result["ollama_installed"] = result["ollama_path"] is not None

    # Check if Ollama API is responding
    try:
        start = time.time()
        res = requests.get("http://127.0.0.1:11434/api/tags", timeout=5)
        result["latency_ms"] = round((time.time() - start) * 1000)

        if res.status_code == 200:
            result["ollama_running"] = True
            installed_models = [m["name"] for m in res.json().get("models", [])]

            for required in REQUIRED_MODELS:
                is_present = any(
                    m == required or m == f"{required}:latest" or m.startswith(f"{required}:")
                    for m in installed_models
                )
                result["models"][required] = {
                    "installed": is_present,
                    "status": "ready" if is_present else "missing",
                }
                if not is_present:
                    result["missing_models"].append(required)

            result["models_ready"] = len(result["missing_models"]) == 0
            result["all_ready"] = result["models_ready"]
    except Exception as e:
        result["error"] = str(e)

    return result

@app.post("/api/system/ollama/pull/{model_name}")
async def pull_ollama_model(model_name: str):
    """
    Trigger an Ollama model pull via the Ollama API.
    Returns the final status. For streaming progress, use the Electron IPC setup flow.
    """
    import requests

    if model_name not in REQUIRED_MODELS:
        raise HTTPException(status_code=400, detail=f"Model '{model_name}' is not in the required models list.")

    try:
        res = requests.post("http://127.0.0.1:11434/api/pull", json={"name": model_name, "stream": False}, timeout=600)
        if res.status_code == 200:
            return {"status": "success", "model": model_name, "message": f"Model {model_name} pulled successfully."}
        return {"status": "error", "model": model_name, "message": f"Ollama returned HTTP {res.status_code}"}
    except requests.exceptions.Timeout:
        raise HTTPException(status_code=504, detail="Model pull timed out. The model may still be downloading.")
    except Exception as e:
        raise HTTPException(status_code=500, detail=f"Failed to pull model: {str(e)}")

@app.post("/api/settings/clear-cache")
def clear_system_cache(current_user = Depends(get_current_user), db: Session = Depends(get_db)):
    import glob
    files = glob.glob(os.path.join(UPLOADS_DIR, "*.csv"))
    for f in files:
        try:
            os.remove(f)
        except:
            pass
    db.add(ActivityHistory(user_id=current_user.id, title="Cleared System Cache", activity_type="settings", subtitle=f"Deleted {len(files)} temporary files."))
    db.commit()
    return {"success": True, "files_deleted": len(files)}

# ─── Entry point for PyInstaller bundled executable ───────────────
if __name__ == "__main__":
    import uvicorn
    uvicorn.run(
        app,
        host="127.0.0.1",
        port=8000,
        log_level="info",
    )
