import subprocess
import logging
import traceback
import shutil
import io
import contextlib

def execute_python_code(code: str) -> str:
    """
    Physically executes python code inside a subprocess if available.
    If python is not found in the system PATH, falls back safely to in-process execution.
    """
    # Strip markdown if hallucinated by base models
    code = code.replace("```python", "").replace("```", "").strip()
    logging.info("Executing generated Python code...")
    
    python_exe = shutil.which("python")
    if python_exe:
        try:
            logging.info(f"Using system python: {python_exe}")
            result = subprocess.run(
                [python_exe, "-c", code],
                capture_output=True,
                text=True,
                timeout=5
            )
            if result.returncode == 0:
                logging.info("Subprocess Python execution returned code 0.")
                return f"SUCCESS:\n{result.stdout}"
            else:
                logging.warning(f"Subprocess Python execution returned code {result.returncode}. Error output:\n{result.stderr}")
                return f"ERROR:\n{result.stderr}"
        except subprocess.TimeoutExpired:
            logging.error("Subprocess execution TIMEOUT (exceeded 5 seconds).")
            return "ERROR: Execution completely timed out."
        except Exception as e:
            logging.warning(f"Subprocess execution failed: {e}. Falling back to in-process execution.")
            
    # Fallback to in-process exec
    logging.info("Falling back to in-process Python exec...")
    stdout_capture = io.StringIO()
    stderr_capture = io.StringIO()
    
    try:
        compiled_code = compile(code, "<string>", "exec")
        with contextlib.redirect_stdout(stdout_capture), contextlib.redirect_stderr(stderr_capture):
            exec(compiled_code, {"__builtins__": __builtins__}, {})
        
        stdout_val = stdout_capture.getvalue()
        stderr_val = stderr_capture.getvalue()
        
        if stderr_val:
            logging.warning(f"In-process execution returned errors:\n{stderr_val}")
            return f"ERROR:\n{stderr_val}\nStdout:\n{stdout_val}"
            
        logging.info("In-process execution completed successfully.")
        return f"SUCCESS:\n{stdout_val}"
    except Exception as e:
        tb = traceback.format_exc()
        logging.error(f"In-process execution FAILURE: {e}\n{tb}")
        return f"ERROR: In-process execution failed: {str(e)}"

