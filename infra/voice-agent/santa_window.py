"""Worker-local Santa window for verified inbound FaceTime guests only."""

import argparse
import fcntl
import json
import os
import pwd
import re
import socket
import subprocess
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path

DEFAULT_MINUTES = 30
MAX_MINUTES = 120
CLOCK_SKEW_S = 60
UNIT = "voice-agent.service"
STATE_DIRECTORY = "voice-agent/santa"
STATE_DIR = Path("/var/lib") / STATE_DIRECTORY
WORKER_CHECK = "Local service only. The desk must verify that this is the only dispatch worker."


def bridge_room(name: str) -> bool:
    return re.fullmatch(r"facetime-[0-9]{10}", name) is not None


def log(message: str, *, level: str = "INFO") -> None:
    # LiveKit's parent process adds a room and job ID to child LogRecords.
    # Write only these fixed, content-free messages directly to the service journal.
    print(json.dumps({"level": level, "message": message}), flush=True)


class SantaWindow:
    def __init__(self, directory: Path = STATE_DIR) -> None:
        self.directory = directory
        self.state_path = directory / "window.json"

    @contextmanager
    def _locked(self):
        try:
            fd = os.open(self.directory / "lock", os.O_RDWR | os.O_CREAT, 0o600)
        except FileNotFoundError:
            yield False
            return
        try:
            fcntl.flock(fd, fcntl.LOCK_EX)
            yield True
        finally:
            os.close(fd)

    def _read(self) -> dict:
        try:
            with self.state_path.open(encoding="utf-8") as file:
                state = json.load(file)
        except FileNotFoundError:
            return {}
        if state == {}:
            return state
        if not isinstance(state, dict) or state.keys() != {"armed", "expires"}:
            raise ValueError("invalid Santa window state")
        armed, expires = state["armed"], state["expires"]
        if (type(armed) not in (int, float) or type(expires) not in (int, float)
                or not 0 <= armed < expires <= 253402300799
                or expires - armed > MAX_MINUTES * 60):
            raise ValueError("invalid Santa window expiry")
        return state

    def _write(self, state: dict) -> None:
        fd, temp = tempfile.mkstemp(dir=self.directory, prefix=".window-")
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as file:
                json.dump(state, file)
                file.flush()
                os.fsync(file.fileno())
            os.replace(temp, self.state_path)
            parent = os.open(self.directory, os.O_RDONLY)
            try:
                os.fsync(parent)
            finally:
                os.close(parent)
        finally:
            Path(temp).unlink(missing_ok=True)

    def _active(self, now: float) -> dict:
        state = self._read()
        if not state:
            return state
        if state["armed"] > now + CLOCK_SKEW_S:
            raise ValueError("Santa window clock is too far in the future")
        if now >= state["expires"]:
            self._write({})
            log("Santa window event=expired")
            return {}
        return state

    def arm(self, *, minutes: int = DEFAULT_MINUTES, now: float | None = None) -> float:
        if type(minutes) is not int or not 1 <= minutes <= MAX_MINUTES:
            raise ValueError("window must be between 1 and 120 minutes")
        with self._locked() as present:
            if not present:
                raise OSError("Santa state directory was not provisioned")
            now = time.time() if now is None else now
            if self._active(now):
                raise ValueError("window already armed; disarm before replacing")
            expires = now + minutes * 60
            self._write({"armed": now, "expires": expires})
            log("Santa window event=armed")
            return expires

    def admit(self, *, now: float | None = None) -> bool:
        with self._locked() as present:
            return present and bool(self._active(time.time() if now is None else now))

    def disarm(self) -> None:
        with self._locked() as present:
            if present and self._read():
                self._write({})
                log("Santa window event=disarmed")

    def status(self) -> float | None:
        with self._locked() as present:
            return self._active(time.time()).get("expires") if present else None


def local_service() -> dict[str, str]:
    try:
        result = subprocess.run(
            ["systemctl", "show", UNIT, "--property=ActiveState,User,StateDirectory"],
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            timeout=3, check=True, text=True,
        )
        return dict(line.split("=", 1) for line in result.stdout.splitlines() if "=" in line)
    except (OSError, subprocess.SubprocessError):
        return {}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    arm = commands.add_parser("arm")
    arm.add_argument("--minutes", type=int, default=DEFAULT_MINUTES)
    commands.add_parser("disarm")
    commands.add_parser("status")
    args = parser.parse_args()

    unit = local_service()
    active = unit.get("ActiveState") == "active"
    service = {"worker_host": socket.gethostname().split(".", 1)[0] or "unknown",
               "local_voice_service_active": active, "note": WORKER_CHECK}
    if args.command != "disarm" and not active:
        print(json.dumps(service))
        parser.exit(2, "Santa window unavailable: local voice-agent.service is not confirmed active.\n")
    try:
        uid = pwd.getpwnam(unit.get("User", "")).pw_uid
        state = STATE_DIR.stat()
        if (uid != os.geteuid() or uid != state.st_uid or state.st_mode & 0o777 != 0o700
                or not STATE_DIR.is_dir() or STATE_DIRECTORY not in unit.get("StateDirectory", "").split()):
            raise ValueError("wrong user, directory or permissions")
    except (KeyError, OSError, ValueError):
        print(json.dumps(service))
        parser.exit(2, "Santa window unavailable: run as the service user with its private StateDirectory configured.\n")

    window = SantaWindow(STATE_DIR)
    try:
        if args.command == "arm":
            window.arm(minutes=args.minutes)
        elif args.command == "disarm":
            window.disarm()
        print(json.dumps({**service, "expires_unix": window.status()}))
    except (OSError, ValueError):
        parser.exit(2, "Santa window command failed; check local state or arguments.\n")


if __name__ == "__main__":
    main()
