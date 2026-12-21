# src/bridges/antigravity-sdk.py - Antigravity Python SDK Bridge
import os
import re
import sys
import json
import math
import time
import tempfile
from pathlib import Path

DEFAULT_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000  # 24 hours

SAFE_AGENT_REGEX = re.compile(r"^[a-zA-Z0-9_-]+$")
DOS_DEVICE_REGEX = re.compile(
    r"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]|CONIN\$|CONOUT\$|CLOCK\$)(\..*)?$",
    re.IGNORECASE,
)


def validate_agent_name(agent_name: str) -> str:
    """Strictly validate an agent identifier, rejecting traversal, separators, null/control bytes, and DOS devices."""
    if not isinstance(agent_name, str) or not agent_name or agent_name != agent_name.strip():
        raise ValueError(f"Invalid agent_name: {agent_name!r}")
    if "\x00" in agent_name or any(ord(ch) < 32 or ord(ch) == 127 for ch in agent_name):
        raise ValueError(f"Control characters rejected in agent_name: {agent_name!r}")
    if ".." in agent_name or "/" in agent_name or "\\" in agent_name:
        raise ValueError(f"Path traversal rejected in agent_name: {agent_name!r}")
    if DOS_DEVICE_REGEX.match(agent_name):
        raise ValueError(f"Reserved Windows DOS device name rejected: {agent_name!r}")
    if not SAFE_AGENT_REGEX.match(agent_name):
        raise ValueError(
            f"Invalid agent_name {agent_name!r}: only [a-zA-Z0-9_-]+ characters are allowed"
        )
    return agent_name


def _is_contained_path(target: Path, base_dir: Path) -> bool:
    """Verify base_dir and every path segment from base_dir to target are non-symlinks strictly inside base_dir."""
    try:
        base_abs = Path(os.path.abspath(base_dir))
        target_abs = Path(os.path.abspath(target))
        if not target_abs.is_relative_to(base_abs) or target_abs == base_abs:
            return False
        if base_abs.is_symlink():
            return False
        rel = target_abs.relative_to(base_abs)
        current = base_abs
        for part in rel.parts:
            current = current / part
            if current.is_symlink():
                return False
        resolved_base = base_abs.resolve()
        resolved_target = target_abs.resolve()
        return resolved_target.is_relative_to(resolved_base) and resolved_target != resolved_base
    except OSError:
        return False


def _safe_read_json(file_path: Path, base_dir: Path):
    """Verify containment and read JSON file using O_NOFOLLOW on POSIX."""
    if not _is_contained_path(file_path, base_dir):
        raise ValueError(f"Unsafe path rejected: {file_path}")
    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    fd = os.open(str(file_path), flags)
    try:
        f = os.fdopen(fd, "r", encoding="utf-8")
    except Exception:
        os.close(fd)
        raise
    with f:
        return json.load(f)

# Ensure UTF-8 stdout on Windows
if sys.platform == "win32":
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def get_mesh_dir() -> Path:
    """Resolve the active mesh directory dynamically from INTERCOM_MESH_DIR or repo default."""
    configured = os.environ.get("INTERCOM_MESH_DIR", "").strip()
    if configured:
        p = Path(configured)
        return p if p.is_absolute() else (Path.cwd() / p).resolve()
    return Path(__file__).resolve().parent.parent.parent / "mesh"


def get_agent_dir_path() -> Path:
    """Resolve the Pi coding agent directory dynamically from PI_CODING_AGENT_DIR or home."""
    configured = os.environ.get("PI_CODING_AGENT_DIR", "").strip()
    if configured:
        p = Path(configured)
        return p if p.is_absolute() else (Path.cwd() / p).resolve()
    home = os.environ.get("USERPROFILE") or os.environ.get("HOME") or str(Path.home())
    return Path(home) / ".pi" / "agent"


def get_broker_port(default_port=None):
    """Resolve the Pi Intercom broker port dynamically from broker.port.json or PORT env."""
    port_file = get_agent_dir_path() / "intercom" / "broker.port.json"
    if port_file.exists():
        try:
            with open(port_file, "r", encoding="utf-8") as f:
                data = json.load(f)
            port_val = data.get("port")
            if isinstance(port_val, int) and 1 <= port_val <= 65535:
                return port_val
        except Exception:
            pass

    for env_key in ("PI_INTERCOM_PORT", "INTERCOM_PORT", "PORT"):
        raw = os.environ.get(env_key, "").strip()
        if raw:
            try:
                parsed = int(raw)
                if 1 <= parsed <= 65535:
                    return parsed
            except ValueError:
                pass

    return default_port


def get_daemon_port(default_port: int = 4150) -> int:
    """Resolve the Intercom HTTP daemon port dynamically from INTERCOM_PORT or PORT env."""
    for env_key in ("INTERCOM_PORT", "PORT"):
        raw = os.environ.get(env_key, "").strip()
        if raw:
            try:
                parsed = int(raw)
                if 1 <= parsed <= 65535:
                    return parsed
            except ValueError:
                pass
    return default_port


MESH_DIR = get_mesh_dir()
MESH_DIR.mkdir(parents=True, exist_ok=True)

try:
    from google.antigravity import Agent
    sdk_available = True
except ImportError:
    sdk_available = False


def _read_ack_tombstones(mesh_dir: Path, clean_agent: str, ttl_ms: int = DEFAULT_TOMBSTONE_TTL_MS) -> set:
    """Read non-expired acknowledgement tombstone IDs from <mesh_dir>/tombstones/<clean_agent>.json."""
    tombstones = set()
    tombstone_file = mesh_dir / "tombstones" / f"{clean_agent}.json"
    if not _is_contained_path(tombstone_file, mesh_dir):
        return tombstones
    if not tombstone_file.exists() or tombstone_file.is_symlink():
        return tombstones
    try:
        data = _safe_read_json(tombstone_file, mesh_dir)
    except Exception:
        return tombstones
    if not isinstance(data, dict):
        return tombstones
    now_ms = time.time() * 1000.0
    for msg_id, ts in data.items():
        if not isinstance(msg_id, str) or not msg_id.strip():
            continue
        if isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts):
            continue
        if (now_ms - ts) <= ttl_ms:
            tombstones.add(msg_id.strip())
    return tombstones


def _extract_message_id_from_filename(filename: str):
    if not isinstance(filename, str) or not filename.endswith(".json"):
        return None
    sep_idx = filename.find("_")
    if sep_idx <= 0:
        return None
    return filename[sep_idx + 1 : -5]


def check_inbox(agent_name="antigravity"):
    unread = []
    seen_ids = set()
    mesh_dir = get_mesh_dir()
    validated_agent = validate_agent_name(agent_name)
    clean_agent = validated_agent.lower()

    # Load active (non-expired) acknowledgement tombstones
    tombstones = _read_ack_tombstones(mesh_dir, clean_agent)

    # 1. Discrete Inboxes (Configured/Global Mesh & Local Workspace)
    cwd = Path.cwd()
    candidate_inboxes = [
        (mesh_dir / "inbox" / clean_agent, mesh_dir),
        (cwd / ".agents" / "mesh" / "inbox" / clean_agent, cwd),
    ]
    if not os.environ.get("INTERCOM_MESH_DIR", "").strip():
        home_dir = os.environ.get("USERPROFILE") or os.environ.get("HOME")
        if home_dir:
            home_mesh_dir = Path(home_dir) / ".intercom-global" / "mesh"
            candidate_inboxes.append((home_mesh_dir / "inbox" / clean_agent, home_mesh_dir))
            if home_mesh_dir.resolve() != mesh_dir.resolve():
                tombstones |= _read_ack_tombstones(home_mesh_dir, clean_agent)

    # Deduplicate resolved paths while preserving order and enforcing containment
    unique_inboxes = []
    seen_dirs = set()
    for candidate_dir, root_anchor in candidate_inboxes:
        if not _is_contained_path(candidate_dir, root_anchor):
            continue
        resolved = str(candidate_dir.resolve())
        if resolved not in seen_dirs:
            seen_dirs.add(resolved)
            unique_inboxes.append((candidate_dir, root_anchor))

    for inbox_dir, root_anchor in unique_inboxes:
        if not _is_contained_path(inbox_dir, root_anchor):
            continue
        if not inbox_dir.exists() or inbox_dir.is_symlink():
            continue
        for json_file in sorted(inbox_dir.glob("*.json")):
            if json_file.name.startswith(".tmp_") or json_file.name.startswith("."):
                continue
            if not _is_contained_path(json_file, root_anchor):
                continue
            file_msg_id = _extract_message_id_from_filename(json_file.name)
            if file_msg_id and file_msg_id in tombstones:
                continue
            try:
                data = _safe_read_json(json_file, root_anchor)
                if not isinstance(data, dict):
                    continue
                msg_id = data.get("id") or data.get("messageId") or json_file.stem
                if str(msg_id) in tombstones:
                    continue
                if msg_id in seen_ids:
                    continue
                seen_ids.add(msg_id)

                sender = data.get("sender") or data.get("from") or "unknown"
                payload = data.get("payload")
                if isinstance(payload, dict) and "message" in payload:
                    body = payload["message"]
                else:
                    body = data.get("message") or data.get("content") or ""

                unread.append({
                    "id": msg_id,
                    "from": sender,
                    "sender": sender,
                    "message": body,
                    "type": data.get("type", "task_dispatch"),
                    "priority": data.get("priority", "NORMAL"),
                    "timestamp": data.get("timestamp"),
                    "file": str(json_file)
                })
            except Exception:
                # ignore malformed or unsafe files
                continue

    # 2. Legacy Monolithic Fallback (mesh/<agent_name>.json)
    legacy_file = mesh_dir / f"{clean_agent}.json"
    if legacy_file.exists() and _is_contained_path(legacy_file, mesh_dir):
        try:
            data = _safe_read_json(legacy_file, mesh_dir)
            if isinstance(data, list):
                modified = False
                for m in data:
                    if isinstance(m, dict) and not m.get("read", False):
                        m_id = m.get("id") or m.get("messageId")
                        if m_id and str(m_id) in tombstones:
                            m["read"] = True
                            modified = True
                            continue
                        if not m_id or m_id not in seen_ids:
                            unread.append(m)
                            if m_id:
                                seen_ids.add(m_id)
                        m["read"] = True
                        modified = True
                if modified:
                    tmp_fd, tmp_path = tempfile.mkstemp(
                        prefix=f".{legacy_file.name}.",
                        suffix=".tmp",
                        dir=str(legacy_file.parent)
                    )
                    try:
                        with os.fdopen(tmp_fd, "w", encoding="utf-8") as tf:
                            json.dump(data, tf, indent=2)
                        if not _is_contained_path(legacy_file, mesh_dir):
                            raise ValueError(f"Unsafe legacy_file target rejected: {legacy_file}")
                        os.replace(tmp_path, legacy_file)
                    finally:
                        if os.path.exists(tmp_path):
                            try:
                                os.unlink(tmp_path)
                            except OSError:
                                pass
        except Exception:
            pass

    return unread


def main():
    mesh_dir = get_mesh_dir()
    mesh_dir.mkdir(parents=True, exist_ok=True)
    broker_port = get_broker_port()
    daemon_port = get_daemon_port()

    print("🚀 [ANTIGRAVITY PYTHON BRIDGE]")
    print(f"📁 Mesh Directory: {mesh_dir}")
    print(f"🌐 Daemon Port   : {daemon_port}")
    if broker_port is not None:
        print(f"🔌 Broker Port   : {broker_port}")
    print(f"📦 SDK Installed : {sdk_available}")

    unread = check_inbox("antigravity")
    if not unread:
        print("📭 No unread messages in inbox.")
    else:
        print(f"📬 Found {len(unread)} unread task(s):")
        for m in unread:
            print(f"- From {m.get('from') or m.get('sender')}: {m.get('message')}")


if __name__ == "__main__":
    main()
