# src/bridges/antigravity-sdk.py - Antigravity Python SDK Bridge
import errno
import json
import math
import os
import random
import re
import stat
import sys
import tempfile
import time
import uuid
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_TOMBSTONE_TTL_MS = 24 * 60 * 60 * 1000  # 24 hours

SAFE_AGENT_REGEX = re.compile(r"^[a-zA-Z0-9_-]+$")
DOS_DEVICE_REGEX = re.compile(
    r"^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9]|CONIN\$|CONOUT\$|CLOCK\$)(\..*)?$",
    re.IGNORECASE,
)

RECLAIM_GUARD_TTL_MS = 2000
DEFAULT_LOCK_TTL_MS = 3000
DEFAULT_WITH_LOCK_TTL_MS = 5000
DEFAULT_LOCK_TIMEOUT_MS = 10000
DIR_MODE = 0o700
FILE_MODE = 0o600


class SecurityError(ValueError):
    """Raised when a path escapes mesh containment or traverses a symlink."""


class LockTimeoutError(TimeoutError):
    """Raised when a CAS directory advisory lock cannot be acquired before timeout."""


def _ensure_mesh_dir(mesh_dir: Path) -> Path:
    """Verify mesh_dir is not a symlink or non-directory, create if missing, and enforce DIR_MODE on POSIX."""
    mesh_path = Path(mesh_dir)
    try:
        st = os.lstat(mesh_path)
    except FileNotFoundError:
        try:
            mesh_path.mkdir(mode=DIR_MODE, parents=True, exist_ok=True)
        except FileExistsError:
            pass
        st = os.lstat(mesh_path)
    else:
        if stat.S_ISLNK(st.st_mode):
            raise SecurityError(f"Symlink rejected at mesh directory: {mesh_path}")
        if not stat.S_ISDIR(st.st_mode):
            raise SecurityError(f"Non-directory rejected at mesh directory: {mesh_path}")

    if stat.S_ISLNK(st.st_mode):
        raise SecurityError(f"Symlink rejected at mesh directory: {mesh_path}")
    if not stat.S_ISDIR(st.st_mode):
        raise SecurityError(f"Non-directory rejected at mesh directory: {mesh_path}")

    if sys.platform != "win32" and stat.S_IMODE(st.st_mode) != DIR_MODE:
        os.chmod(mesh_path, DIR_MODE)
    return mesh_path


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


def _sanitize_legacy_name(name: str) -> str:
    """Mirror Node.js sanitizeName() for legacy monolithic mailbox basenames."""
    if not isinstance(name, str):
        return "unknown"
    cleaned_sep = name.replace("\x00", "").replace("\\", "/")
    base = cleaned_sep.rstrip("/").split("/")[-1] if cleaned_sep else ""
    clean = re.sub(r"[^a-zA-Z0-9_\-#.]", "_", base)
    clean = re.sub(r"^\.+", "", clean)
    if not clean:
        return "unknown"
    if DOS_DEVICE_REGEX.match(clean):
        clean = f"safe_{clean}"
    return clean


def get_legacy_inbox_lock_key(agent_name: str) -> str:
    """Derive canonical legacy_inbox_<normalized> lock key matching Node.js getLegacyInboxLockKey()."""
    raw = str(agent_name or "unknown").lower().strip()
    if "#" in raw:
        parts = raw.split("#")
        agent = _sanitize_legacy_name(parts[0])
        session = _sanitize_legacy_name("-".join(parts[1:]))
        base = f"{agent}-{session}"
    else:
        base = _sanitize_legacy_name(raw)
    normalized = re.sub(r"[^a-zA-Z0-9_\-]", "_", base.lower())
    return f"legacy_inbox_{normalized or 'unknown'}"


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


def _assert_contained_non_symlink(target: Path, base_dir: Path, label: str = "path") -> None:
    """Validate target is strictly inside base_dir and neither target nor any ancestor segment is a symlink."""
    if not _is_contained_path(target, base_dir):
        raise SecurityError(f"Unsafe or symlinked {label} rejected: {target}")
    try:
        st = os.lstat(target)
        if stat.S_ISLNK(st.st_mode):
            raise SecurityError(f"Symlink rejected at {label}: {target}")
    except FileNotFoundError:
        pass


def _safe_read_text(file_path: Path, base_dir: Path, *, strict_config: bool = False) -> str:
    """Verify containment and read UTF-8 text file using O_NOFOLLOW on POSIX."""
    _assert_contained_non_symlink(file_path, base_dir, "file")
    try:
        pre_st = os.lstat(file_path)
    except FileNotFoundError:
        raise
    if stat.S_ISLNK(pre_st.st_mode):
        raise SecurityError(f"Symlink rejected at file: {file_path}")
    if not stat.S_ISREG(pre_st.st_mode):
        raise SecurityError(f"Non-regular file rejected: {file_path}")

    flags = os.O_RDONLY
    if hasattr(os, "O_NOFOLLOW"):
        flags |= os.O_NOFOLLOW
    if sys.platform != "win32" and hasattr(os, "O_NONBLOCK"):
        flags |= os.O_NONBLOCK
    try:
        fd = os.open(str(file_path), flags)
    except OSError as err:
        if err.errno == errno.ELOOP:
            raise SecurityError(f"Symlink rejected at file: {file_path}") from err
        raise
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise SecurityError(f"Non-regular file rejected: {file_path}")
        if strict_config and sys.platform != "win32":
            expected_uid = os.geteuid() if hasattr(os, "geteuid") else None
            if expected_uid is not None and st.st_uid != expected_uid:
                raise SecurityError(
                    f"Foreign-owned config file rejected ({st.st_uid} != {expected_uid}): {file_path}"
                )
            mode = stat.S_IMODE(st.st_mode)
            if (mode & 0o002) != 0:
                raise SecurityError(f"World-writable config file rejected (mode {oct(mode)}): {file_path}")
            if (mode & 0o020) != 0:
                raise SecurityError(f"Group-writable config file rejected (mode {oct(mode)}): {file_path}")
        f = os.fdopen(fd, "r", encoding="utf-8")
    except Exception:
        os.close(fd)
        raise
    with f:
        return f.read()


def _atomic_write_text(file_path: Path, content: str, base_dir: Path) -> None:
    """Atomically write UTF-8 text to file_path inside base_dir without following symlinks."""
    _assert_contained_non_symlink(file_path.parent, base_dir, "parent directory")
    _assert_contained_non_symlink(file_path, base_dir, "target file")
    tmp_fd, tmp_path = tempfile.mkstemp(
        prefix=f".{file_path.name}.",
        suffix=".tmp",
        dir=str(file_path.parent),
    )
    try:
        if sys.platform != "win32":
            try:
                os.fchmod(tmp_fd, FILE_MODE)
            except OSError:
                pass
        with os.fdopen(tmp_fd, "w", encoding="utf-8") as tf:
            tf.write(content)
            tf.flush()
            try:
                os.fsync(tf.fileno())
            except OSError:
                pass
        _assert_contained_non_symlink(file_path, base_dir, "target file")
        os.replace(tmp_path, file_path)
    finally:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass


def _now_ms() -> int:
    return int(time.time() * 1000)


def _is_finite_number(value) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def _parse_lock_metadata(meta_raw):
    if not isinstance(meta_raw, str) or not meta_raw.strip():
        return None
    try:
        meta = json.loads(meta_raw)
        if not isinstance(meta, dict):
            return None
        if not _is_finite_number(meta.get("createdAt")):
            return None
        return meta
    except Exception:
        return None


def _evaluate_lock_stale(meta_raw, dir_stat, ttl_ms: int) -> bool:
    now_ms = _now_ms()
    if meta_raw is not None:
        meta = _parse_lock_metadata(meta_raw)
        if meta is not None:
            age = now_ms - meta["createdAt"]
            meta_ttl = meta.get("ttlMs")
            effective_ttl = meta_ttl if (_is_finite_number(meta_ttl) and meta_ttl > 0) else ttl_ms
            if age > effective_ttl:
                return True
            owner_pid = meta.get("ownerPid")
            if (
                sys.platform != "win32"
                and isinstance(owner_pid, int)
                and not isinstance(owner_pid, bool)
                and owner_pid > 0
                and owner_pid != os.getpid()
            ):
                try:
                    os.kill(owner_pid, 0)
                except ProcessLookupError:
                    return True
                except PermissionError:
                    pass
                except OSError as err:
                    if err.errno == errno.ESRCH:
                        return True
            return False
        # Corrupt, empty, or malformed metadata.json falls through to bounded directory-age grace window

    if dir_stat is None:
        return False
    grace_ms = min(1000, max(250, ttl_ms))
    dir_age = now_ms - (dir_stat.st_mtime * 1000.0)
    return dir_age > grace_ms


def _create_lock_metadata(clean_name: str, ttl_ms: int, token: str) -> str:
    return json.dumps(
        {
            "ownerPid": os.getpid(),
            "createdAt": _now_ms(),
            "ttlMs": ttl_ms,
            "resourceName": clean_name,
            "token": token,
        },
        indent=2,
    )


def _retry_fs_op(fn, max_retries: int = 3):
    for attempt in range(max_retries):
        try:
            return fn()
        except OSError as err:
            transient = err.errno in (errno.EACCES, errno.EPERM, errno.EBUSY)
            if not transient or attempt == max_retries - 1:
                raise
            time.sleep(0.01 * (attempt + 1))


def _cleanup_lock_dir(target_dir: Path) -> None:
    try:
        for entry in os.listdir(target_dir):
            try:
                _retry_fs_op(lambda e=entry: os.unlink(target_dir / e))
            except OSError:
                pass
    except OSError:
        pass
    try:
        _retry_fs_op(lambda: os.rmdir(target_dir))
    except OSError:
        pass


def _try_acquire_reclaim_guard(lock_dir: Path, mesh_dir: Path):
    guard_dir = Path(f"{lock_dir}.reclaim")
    _assert_contained_non_symlink(guard_dir, mesh_dir, "reclaim guard directory")
    try:
        os.mkdir(guard_dir, DIR_MODE)
        return guard_dir
    except FileExistsError:
        try:
            st = os.lstat(guard_dir)
            if stat.S_ISLNK(st.st_mode):
                raise SecurityError(f"Symlink rejected at reclaim guard directory: {guard_dir}")
            age = _now_ms() - (st.st_mtime * 1000.0)
            if age > RECLAIM_GUARD_TTL_MS:
                expired_guard = Path(
                    f"{guard_dir}.expired.{os.getpid()}.{uuid.uuid4().hex[:8]}"
                )
                _assert_contained_non_symlink(expired_guard, mesh_dir, "expired reclaim guard")
                os.rename(guard_dir, expired_guard)
                _cleanup_lock_dir(expired_guard)
                try:
                    os.mkdir(guard_dir, DIR_MODE)
                    return guard_dir
                except OSError:
                    return None
        except SecurityError:
            raise
        except OSError:
            pass
        return None
    except OSError:
        return None


def _release_reclaim_guard(guard_dir) -> None:
    if not guard_dir:
        return
    try:
        _retry_fs_op(lambda: os.rmdir(guard_dir), max_retries=3)
    except OSError:
        pass


def _inspect_lock_state(lock_dir: Path, meta_file: Path, mesh_dir: Path) -> dict:
    _assert_contained_non_symlink(lock_dir, mesh_dir, "lock directory")
    dir_stat = os.lstat(lock_dir)
    if stat.S_ISLNK(dir_stat.st_mode):
        raise SecurityError(f"Symlink rejected at lock directory: {lock_dir}")
    meta_raw = None
    try:
        meta_raw = _safe_read_text(meta_file, mesh_dir)
    except SecurityError:
        raise
    except FileNotFoundError:
        meta_raw = None
    parsed_meta = _parse_lock_metadata(meta_raw) if meta_raw is not None else None
    token = (
        parsed_meta["token"]
        if parsed_meta is not None and isinstance(parsed_meta.get("token"), str)
        else None
    )
    return {
        "dir_stat": dir_stat,
        "meta_raw": meta_raw,
        "token": token,
        "corrupt_or_missing": parsed_meta is None,
    }


def _lock_identity_matches(observed: dict, current: dict) -> bool:
    if not observed or not current:
        return False
    obs_stat = observed.get("dir_stat")
    cur_stat = current.get("dir_stat")
    if obs_stat and cur_stat and obs_stat.st_ino and cur_stat.st_ino:
        if obs_stat.st_ino != cur_stat.st_ino:
            return False
    if observed.get("corrupt_or_missing"):
        return bool(current.get("corrupt_or_missing"))
    return current.get("token") == observed.get("token")


def _verify_lock_ownership(meta_file: Path, lock_dir: Path, token: str, mesh_dir: Path) -> bool:
    if not token or not isinstance(token, str):
        return False
    try:
        _assert_contained_non_symlink(lock_dir, mesh_dir, "lock directory")
        dir_stat = os.lstat(lock_dir)
        if stat.S_ISLNK(dir_stat.st_mode):
            return False
        raw = _safe_read_text(meta_file, mesh_dir)
        meta = json.loads(raw)
        if not isinstance(meta, dict):
            return False
        meta_token = meta.get("token")
        if not isinstance(meta_token, str) or not meta_token:
            return False
        return meta_token == token
    except Exception:
        return False


def acquire_lock(
    resource_name: str,
    ttl_ms: int = DEFAULT_LOCK_TTL_MS,
    timeout_ms: int = DEFAULT_LOCK_TIMEOUT_MS,
    mesh_dir: Path = None,
) -> dict:
    """Acquire a Node-compatible CAS directory advisory lock under mesh/locks/<resource>.lock."""
    clean_name = validate_agent_name(resource_name)
    active_mesh_dir = _ensure_mesh_dir(Path(mesh_dir) if mesh_dir is not None else get_mesh_dir())

    locks_dir = active_mesh_dir / "locks"
    _assert_contained_non_symlink(locks_dir, active_mesh_dir, "locks directory")
    if not locks_dir.exists():
        try:
            os.mkdir(locks_dir, DIR_MODE)
        except FileExistsError:
            pass
    _assert_contained_non_symlink(locks_dir, active_mesh_dir, "locks directory")
    locks_stat = os.lstat(locks_dir)
    if not stat.S_ISDIR(locks_stat.st_mode):
        raise SecurityError(f"Non-directory rejected at locks directory: {locks_dir}")

    lock_dir = locks_dir / f"{clean_name}.lock"
    meta_file = lock_dir / "metadata.json"
    _assert_contained_non_symlink(lock_dir, active_mesh_dir, "lock directory")
    _assert_contained_non_symlink(meta_file, active_mesh_dir, "lock metadata")

    deadline = time.monotonic() + (timeout_ms / 1000.0)
    token = str(uuid.uuid4())

    while True:
        _assert_contained_non_symlink(locks_dir, active_mesh_dir, "locks directory")
        _assert_contained_non_symlink(lock_dir, active_mesh_dir, "lock directory")
        try:
            os.mkdir(lock_dir, DIR_MODE)
            try:
                _atomic_write_text(
                    meta_file,
                    _create_lock_metadata(clean_name, ttl_ms, token),
                    active_mesh_dir,
                )
            except Exception:
                _cleanup_lock_dir(lock_dir)
                raise
            return {
                "lockDir": lock_dir,
                "meshDir": active_mesh_dir,
                "resourceName": clean_name,
                "token": token,
                "ownerPid": os.getpid(),
            }
        except SecurityError:
            raise
        except FileExistsError:
            observed = None
            is_stale = False
            try:
                observed = _inspect_lock_state(lock_dir, meta_file, active_mesh_dir)
                is_stale = _evaluate_lock_stale(
                    observed["meta_raw"], observed["dir_stat"], ttl_ms
                )
            except SecurityError:
                raise
            except OSError:
                pass

            if is_stale and observed is not None:
                guard_dir = _try_acquire_reclaim_guard(lock_dir, active_mesh_dir)
                if guard_dir is not None:
                    try:
                        current = _inspect_lock_state(lock_dir, meta_file, active_mesh_dir)
                        if _lock_identity_matches(observed, current) and _evaluate_lock_stale(
                            current["meta_raw"], current["dir_stat"], ttl_ms
                        ):
                            stale_purge_dir = Path(
                                f"{lock_dir}.stale.{os.getpid()}.{uuid.uuid4().hex[:8]}"
                            )
                            _assert_contained_non_symlink(
                                stale_purge_dir, active_mesh_dir, "stale purge directory"
                            )
                            _assert_contained_non_symlink(
                                lock_dir, active_mesh_dir, "lock directory"
                            )
                            os.rename(lock_dir, stale_purge_dir)
                            _cleanup_lock_dir(stale_purge_dir)
                    except SecurityError:
                        raise
                    except OSError:
                        pass
                    finally:
                        _release_reclaim_guard(guard_dir)
                    if time.monotonic() < deadline:
                        continue

            if time.monotonic() >= deadline:
                break
            jitter_s = random.randint(15, 39) / 1000.0
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                break
            time.sleep(min(jitter_s, remaining))

    raise LockTimeoutError(
        f'Lock acquisition timed out after {timeout_ms}ms for resource "{resource_name}"'
    )


def release_lock(lock_handle) -> None:
    """Release a CAS advisory lock using .reclaim guard and fail-closed token verification."""
    if not isinstance(lock_handle, dict):
        return
    lock_dir = lock_handle.get("lockDir")
    token = lock_handle.get("token")
    if not lock_dir or not token:
        return
    lock_dir = Path(lock_dir)
    mesh_dir = Path(lock_handle.get("meshDir") or lock_dir.parent.parent)
    meta_file = lock_dir / "metadata.json"

    try:
        _assert_contained_non_symlink(lock_dir, mesh_dir, "lock directory")
    except SecurityError:
        return

    if not lock_dir.exists():
        return

    guard_dir = None
    guard_deadline = time.monotonic() + 0.5
    while time.monotonic() < guard_deadline:
        try:
            guard_dir = _try_acquire_reclaim_guard(lock_dir, mesh_dir)
        except SecurityError:
            return
        if guard_dir is not None:
            break
        if not lock_dir.exists():
            return
        time.sleep(0.01)
    if guard_dir is None:
        return

    try:
        if not _verify_lock_ownership(meta_file, lock_dir, token, mesh_dir):
            return

        releasing_dir = Path(
            f"{lock_dir}.releasing.{os.getpid()}.{uuid.uuid4().hex[:8]}"
        )
        _assert_contained_non_symlink(releasing_dir, mesh_dir, "releasing lock directory")
        try:
            _retry_fs_op(lambda: os.rename(lock_dir, releasing_dir), max_retries=3)
            _cleanup_lock_dir(releasing_dir)
            return
        except FileNotFoundError:
            return
        except OSError:
            if not _verify_lock_ownership(meta_file, lock_dir, token, mesh_dir):
                return
            _cleanup_lock_dir(lock_dir)
    except Exception:
        # Lock already removed, stolen, or released
        pass
    finally:
        _release_reclaim_guard(guard_dir)


@contextmanager
def with_lock(
    resource_name: str,
    ttl_ms: int = DEFAULT_WITH_LOCK_TTL_MS,
    timeout_ms: int = DEFAULT_LOCK_TIMEOUT_MS,
    mesh_dir: Path = None,
):
    """Context manager executing a critical section under a Node-compatible CAS advisory lock."""
    lock_handle = acquire_lock(
        resource_name,
        ttl_ms=ttl_ms,
        timeout_ms=timeout_ms,
        mesh_dir=mesh_dir,
    )
    try:
        yield lock_handle
    finally:
        release_lock(lock_handle)


def _is_loopback_hostname(hostname) -> bool:
    """Check whether a hostname resolves syntactically to a loopback interface."""
    if not isinstance(hostname, str):
        return False
    host = hostname.strip().lower()
    if host.startswith("[") and host.endswith("]"):
        host = host[1:-1]
    if not host:
        return False
    if host in ("localhost", "::1", "127.0.0.1"):
        return True
    match = re.match(r"^127\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$", host)
    if match:
        return all(0 <= int(part) <= 255 for part in match.groups())
    return False


def _safe_read_json(file_path: Path, base_dir: Path, *, strict_config: bool = False):
    """Verify containment and read JSON file using O_NOFOLLOW on POSIX."""
    return json.loads(_safe_read_text(file_path, base_dir, strict_config=strict_config))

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
    agent_dir = get_agent_dir_path()
    port_file = agent_dir / "intercom" / "broker.port.json"
    try:
        data = _safe_read_json(port_file, agent_dir, strict_config=True)
        if isinstance(data, dict):
            if "host" in data and not _is_loopback_hostname(data.get("host")):
                raise SecurityError(f"Non-loopback broker host rejected: {data.get('host')!r}")
            port_val = data.get("port")
            if isinstance(port_val, int) and not isinstance(port_val, bool) and 1 <= port_val <= 65535:
                return port_val
    except FileNotFoundError:
        pass
    except (SecurityError, ValueError, OSError) as err:
        print(
            f"[intercom] Warning: ignoring unsafe or invalid broker.port.json ({port_file}): {err}",
            file=sys.stderr,
        )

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


MESH_DIR = _ensure_mesh_dir(get_mesh_dir())

try:
    from google.antigravity import Agent
    sdk_available = True
except ImportError:
    sdk_available = False


def _read_ack_tombstones(mesh_dir: Path, agent_name: str, ttl_ms: int = DEFAULT_TOMBSTONE_TTL_MS) -> set:
    """Read non-expired acknowledgement tombstone IDs from <mesh_dir>/tombstones/<agent_name>.json."""
    tombstones = set()
    validated_agent = validate_agent_name(agent_name)
    tombstone_file = mesh_dir / "tombstones" / f"{validated_agent}.json"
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


TERMINAL_ENVELOPE_STATUSES = {"COMPLETED", "ACKNOWLEDGED"}


def _parse_iso_timestamp_ms(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, (int, float)):
        return float(value) if math.isfinite(value) else None
    if isinstance(value, str):
        raw = value.strip()
        if not raw:
            return None
        try:
            iso = raw[:-1] + "+00:00" if raw.endswith("Z") else raw
            dt = datetime.fromisoformat(iso)
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp() * 1000.0
        except ValueError:
            return None
    return None


def _is_envelope_expired(data: dict, now_ms: float) -> bool:
    if not isinstance(data, dict):
        return False
    ttl = data.get("ttl")
    epoch_ms = data.get("epochMs")
    if (
        not isinstance(ttl, bool)
        and isinstance(ttl, (int, float))
        and math.isfinite(ttl)
        and not isinstance(epoch_ms, bool)
        and isinstance(epoch_ms, (int, float))
        and math.isfinite(epoch_ms)
        and epoch_ms
    ):
        if now_ms > (epoch_ms + ttl):
            return True
    expires_at = data.get("expiresAt")
    if expires_at is not None:
        exp_ms = _parse_iso_timestamp_ms(expires_at)
        if exp_ms is not None and exp_ms != 0 and now_ms > exp_ms:
            return True
    return False


def _is_suppressed_envelope(data: dict, now_ms: float) -> bool:
    if not isinstance(data, dict):
        return True
    if data.get("read") is True:
        return True
    metadata = data.get("metadata")
    if isinstance(metadata, dict) and metadata.get("read") is True:
        return True
    status = data.get("status")
    if isinstance(status, str) and status.strip().upper() in TERMINAL_ENVELOPE_STATUSES:
        return True
    if _is_envelope_expired(data, now_ms):
        return True
    return False


def _extract_message_text(data: dict) -> str:
    if not isinstance(data, dict):
        return ""
    payload = data.get("payload")
    if isinstance(payload, str):
        if payload:
            return payload
    elif isinstance(payload, dict):
        for key in ("message", "content", "reason"):
            val = payload.get(key)
            if isinstance(val, str):
                if val:
                    return val
            elif val is not None:
                return str(val)
    for key in ("message", "content", "reason"):
        val = data.get(key)
        if isinstance(val, str):
            if val:
                return val
        elif val is not None:
            return str(val)
    return ""


def check_inbox(
    agent_name="antigravity",
    lock_timeout_ms=DEFAULT_LOCK_TIMEOUT_MS,
    lock_ttl_ms=DEFAULT_WITH_LOCK_TTL_MS,
):
    unread = []
    suppressed_ids = set()
    candidates = []
    now_ms = time.time() * 1000.0
    mesh_dir = get_mesh_dir()
    validated_agent = validate_agent_name(agent_name)
    legacy_agent = validated_agent.lower()

    # Load active (non-expired) acknowledgement tombstones
    tombstones = _read_ack_tombstones(mesh_dir, validated_agent)

    # 1. Discrete Inboxes (Configured/Global Mesh & Local Workspace)
    cwd = Path.cwd()
    candidate_inboxes = [
        (mesh_dir / "inbox" / validated_agent, mesh_dir),
        (cwd / ".agents" / "mesh" / "inbox" / validated_agent, cwd),
    ]
    if not os.environ.get("INTERCOM_MESH_DIR", "").strip():
        home_dir = os.environ.get("USERPROFILE") or os.environ.get("HOME")
        if home_dir:
            home_mesh_dir = Path(home_dir) / ".intercom-global" / "mesh"
            candidate_inboxes.append((home_mesh_dir / "inbox" / validated_agent, home_mesh_dir))
            if home_mesh_dir.resolve() != mesh_dir.resolve():
                tombstones |= _read_ack_tombstones(home_mesh_dir, validated_agent)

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
                suppressed_ids.add(file_msg_id)
                continue
            try:
                data = _safe_read_json(json_file, root_anchor)
                if not isinstance(data, dict):
                    continue
                msg_id = data.get("id") or data.get("messageId") or json_file.stem
                msg_id_str = str(msg_id)
                if msg_id_str in tombstones or (file_msg_id and file_msg_id in tombstones):
                    suppressed_ids.add(msg_id_str)
                    if file_msg_id:
                        suppressed_ids.add(file_msg_id)
                    continue
                if _is_suppressed_envelope(data, now_ms):
                    suppressed_ids.add(msg_id_str)
                    if file_msg_id:
                        suppressed_ids.add(file_msg_id)
                    continue
                candidates.append((msg_id_str, file_msg_id, msg_id, data, json_file))
            except Exception:
                # ignore malformed or unsafe files
                continue

    unread_ids = set()
    for msg_id_str, file_msg_id, msg_id, data, json_file in candidates:
        if (
            msg_id_str in suppressed_ids
            or (file_msg_id and file_msg_id in suppressed_ids)
            or msg_id_str in tombstones
            or (file_msg_id and file_msg_id in tombstones)
        ):
            continue
        if msg_id_str in unread_ids or (file_msg_id and file_msg_id in unread_ids):
            continue
        unread_ids.add(msg_id_str)
        if file_msg_id:
            unread_ids.add(file_msg_id)

        sender = data.get("sender") or data.get("from") or "unknown"
        payload = data.get("payload")
        body = _extract_message_text(data)

        unread.append({
            "id": msg_id,
            "from": sender,
            "sender": sender,
            "message": body,
            "payload": payload,
            "type": data.get("type", "task_dispatch"),
            "priority": data.get("priority", "NORMAL"),
            "timestamp": data.get("timestamp"),
            "file": str(json_file),
        })

    seen_ids = suppressed_ids | unread_ids

    # 2. Legacy Monolithic Fallback (mesh/<agent_name>.json)
    legacy_file = mesh_dir / f"{legacy_agent}.json"
    if legacy_file.exists() and _is_contained_path(legacy_file, mesh_dir):
        try:
            with with_lock(
                get_legacy_inbox_lock_key(legacy_agent),
                ttl_ms=lock_ttl_ms,
                timeout_ms=lock_timeout_ms,
                mesh_dir=mesh_dir,
            ):
                if legacy_file.exists() and _is_contained_path(legacy_file, mesh_dir):
                    data = _safe_read_json(legacy_file, mesh_dir)
                    if isinstance(data, list):
                        modified = False
                        legacy_unread = []
                        legacy_seen = set()
                        for m in data:
                            if not isinstance(m, dict):
                                continue
                            m_id = m.get("id")
                            if m_id is None or m_id == "":
                                m_id = m.get("messageId")
                            m_id_str = str(m_id) if m_id is not None and str(m_id) != "" else None
                            if _is_suppressed_envelope(m, now_ms):
                                if m_id_str:
                                    legacy_seen.add(m_id_str)
                                continue
                            if m_id_str and m_id_str in tombstones:
                                m["read"] = True
                                modified = True
                                continue
                            if not m_id_str or (m_id_str not in seen_ids and m_id_str not in legacy_seen):
                                legacy_unread.append(m)
                                if m_id_str:
                                    legacy_seen.add(m_id_str)
                            m["read"] = True
                            modified = True
                        if modified:
                            tmp_fd, tmp_path = tempfile.mkstemp(
                                prefix=f".{legacy_file.name}.",
                                suffix=".tmp",
                                dir=str(legacy_file.parent),
                            )
                            try:
                                with os.fdopen(tmp_fd, "w", encoding="utf-8") as tf:
                                    json.dump(data, tf, indent=2)
                                if not _is_contained_path(legacy_file, mesh_dir):
                                    raise SecurityError(
                                        f"Unsafe legacy_file target rejected: {legacy_file}"
                                    )
                                os.replace(tmp_path, legacy_file)
                            finally:
                                if os.path.exists(tmp_path):
                                    try:
                                        os.unlink(tmp_path)
                                    except OSError:
                                        pass
                        unread.extend(legacy_unread)
                        seen_ids.update(legacy_seen)
        except Exception:
            pass

    return unread


def main():
    mesh_dir = _ensure_mesh_dir(get_mesh_dir())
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
