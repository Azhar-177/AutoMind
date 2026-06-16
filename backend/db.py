import sys
import os
import logging
from sqlalchemy import create_engine, Column, Integer, String, DateTime
from sqlalchemy.orm import declarative_base, sessionmaker
from datetime import datetime

# Local Database (SQLite) for ActivityHistory (AI Chat, DataLab)
# When running inside Electron, AUTOMIND_DB_DIR points to %LOCALAPPDATA%/AutoMind/databases/
# In dev mode (no env var), fall back to the directory containing this file.
def get_db_dir():
    db_dir = os.environ.get("AUTOMIND_DB_DIR")
    if db_dir:
        return db_dir
    if getattr(sys, 'frozen', False):
        # Packaged app
        local_app_data = os.environ.get("LOCALAPPDATA")
        if not local_app_data:
            local_app_data = os.path.join(os.path.expanduser("~"), "AppData", "Local")
        target = os.path.join(local_app_data, "AutoMind", "databases")
    else:
        # Dev mode
        target = os.path.dirname(os.path.abspath(__file__))
    try:
        os.makedirs(target, exist_ok=True)
    except Exception as e:
        print(f"CRITICAL: Failed to create database directory '{target}': {e}", file=sys.stderr)
    return target

_DB_DIR = get_db_dir()
LOCAL_DB_PATH = os.path.join(_DB_DIR, "autothink_v2.db")
LOCAL_DATABASE_URL = f"sqlite:///{LOCAL_DB_PATH}"

logging.info(f"Configuring SQLite Database URL: {LOCAL_DATABASE_URL}")

engine = create_engine(LOCAL_DATABASE_URL, connect_args={"check_same_thread": False})
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)
Base = declarative_base()

class ActivityHistory(Base):
    __tablename__ = "activity_history"
    id = Column(Integer, primary_key=True, index=True)
    user_id = Column(String) # Can be 'Guest'
    title = Column(String, index=True)
    activity_type = Column(String) # 'data', 'chat', 'code'
    subtitle = Column(String)
    payload = Column(String, nullable=True)
    timestamp = Column(DateTime, default=datetime.utcnow)

def init_db():
    try:
        logging.info(f"Initializing SQLite database schema at: {LOCAL_DB_PATH}")
        db_dir = os.path.dirname(LOCAL_DB_PATH)
        logging.info(f"Target directory exists: {os.path.exists(db_dir)} (writable: {os.access(db_dir, os.W_OK) if os.path.exists(db_dir) else False})")
        Base.metadata.create_all(bind=engine)
        logging.info("SQLite database schema initialized successfully.")
    except Exception as e:
        import traceback
        logging.critical(f"SQLite DATABASE INITIALIZATION FAILURE: {e}\n{traceback.format_exc()}")
        raise

def get_db():
    db = SessionLocal()
    try:
        yield db
    except Exception as e:
        import traceback
        logging.error(f"Database session error: {e}\n{traceback.format_exc()}")
        raise
    finally:
        db.close()
