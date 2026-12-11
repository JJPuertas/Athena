from __future__ import annotations

import sys
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))



# The voice runtime, including the installer lock and its DLLs, is Windows-only.
if sys.platform != "win32":
    collect_ignore_glob = ["test_voice_*.py"]
