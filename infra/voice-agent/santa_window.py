"""Worker-local Santa admission. The CLI never takes a phone number in argv."""

import argparse
import fcntl
import getpass
import json
import logging
import math
import os
import re
import socket
import subprocess
import sys
import tempfile
import time
import warnings
from contextlib import contextmanager
from pathlib import Path
from typing import Literal

Channel = Literal["facetime", "sip"]
DEFAULT_MINUTES = 30
MAX_MINUTES = 120
CHANNELS = ("facetime", "sip")
STATE_DIR = Path.home() / ".local" / "state" / "switchboard-voice" / "santa"
WORKER_CHECK = "Local service only. The desk must verify that this is the only dispatch worker."
logger = logging.getLogger("joelclaw-voice.santa")
logger.setLevel(logging.INFO)


def canonical_phone(raw: str) -> str:
    """Require an actual dialable number, not digits scraped from other attributes."""
    number = raw.translate(str.maketrans("", "", " ().-"))
    if re.fullmatch(r"[0-9]{10}", number):
        return "+1" + number
    if re.fullmatch(r"1[0-9]{10}", number):
        return "+" + number
    return number if re.fullmatch(r"\+[1-9][0-9]{9,14}", number) else ""


class SantaWindow:
    def __init__(self, directory: Path = STATE_DIR) -> None:
        self.directory = directory
        self.state_path = directory / "window.json"

    @contextmanager
    def _locked(self, *, create: bool = False):
        if create:
            self.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
        if not self.directory.exists():
            yield False
            return
        fd = os.open(self.directory / "lock", os.O_RDWR | os.O_CREAT, 0o600)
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
        if not isinstance(state, dict) or not set(state) <= set(CHANNELS):
            raise ValueError("invalid Santa window state")
        for channel, window in state.items():
            keys = {"armed", "expires"} | ({"phone"} if channel == "sip" else set())
            if not isinstance(window, dict) or set(window) != keys:
                raise ValueError("invalid Santa window entry")
            armed, expires = window["armed"], window["expires"]
            if (type(armed) not in (int, float) or type(expires) not in (int, float)
                    or not math.isfinite(armed) or not math.isfinite(expires)
                    or not 0 < expires - armed <= MAX_MINUTES * 60):
                raise ValueError("invalid Santa window expiry")
            if channel == "sip":
                phone = window["phone"]
                if not isinstance(phone, str) or not phone or phone != canonical_phone(phone):
                    raise ValueError("invalid Santa reservation")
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

    def _read_active(self, now: float) -> dict:
        state = self._read()
        expired = [channel for channel, window in state.items() if now >= window["expires"]]
        if expired:
            for channel in expired:
                del state[channel]
            self._write(state)
            for channel in expired:
                logger.info("Santa window event=expired channel=%s", channel)
        return state

    def arm(self, channel: Channel, *, phone: str = "", minutes: int = DEFAULT_MINUTES,
            now: float | None = None) -> float:
        if channel not in CHANNELS or type(minutes) is not int or not 1 <= minutes <= MAX_MINUTES:
            raise ValueError("window must be between 1 and 120 minutes")
        number = canonical_phone(phone) if channel == "sip" else ""
        if channel == "sip" and not number:
            raise ValueError("SIP requires a valid phone number")
        with self._locked(create=True):
            now = time.time() if now is None else now
            state = self._read_active(now)
            if channel in state:
                raise ValueError("window already armed; disarm before replacing")
            expires = now + minutes * 60
            state[channel] = {"armed": now, "expires": expires}
            if number:
                state[channel]["phone"] = number
            self._write(state)
            logger.info("Santa window event=armed channel=%s", channel)
        return expires

    def admit(self, channel: Channel, *, phone: str = "", now: float | None = None) -> bool:
        with self._locked() as present:
            if not present:
                return False
            now = time.time() if now is None else now
            state = self._read_active(now)
            window = state.get(channel)
            if not window or not window["armed"] <= now < window["expires"]:
                return False
            if channel == "sip":
                if window["phone"] != canonical_phone(phone):
                    return False
                del state[channel]
                self._write(state)
                logger.info("Santa window event=consumed channel=sip")
            return True

    def disarm(self, channel: Channel, *, now: float | None = None) -> None:
        with self._locked() as present:
            if present:
                state = self._read_active(time.time() if now is None else now)
                if state.pop(channel, None) is not None:
                    self._write(state)
                    logger.info("Santa window event=disarmed channel=%s", channel)

    def status(self) -> dict[str, float]:
        with self._locked() as present:
            if not present:
                return {}
            return {channel: window["expires"] for channel, window in self._read_active(time.time()).items()}


def local_service_active() -> bool:
    try:
        return subprocess.run(
            ["systemctl", "is-active", "--quiet", "voice-agent.service"],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
            timeout=3, check=False,
        ).returncode == 0
    except (OSError, subprocess.TimeoutExpired):
        return False


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    arm = commands.add_parser("arm")
    arm.add_argument("channel", choices=CHANNELS)
    arm.add_argument("--minutes", type=int, default=DEFAULT_MINUTES)
    disarm = commands.add_parser("disarm")
    disarm.add_argument("channel", choices=CHANNELS)
    commands.add_parser("status")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO, format="%(message)s")
    # A local process is not an inventory of LiveKit's dispatch pool.
    service = {"worker_host": socket.gethostname().split(".", 1)[0] or "unknown",
               "local_voice_service_active": local_service_active(), "note": WORKER_CHECK}
    if args.command in ("arm", "status") and not service["local_voice_service_active"]:
        print(json.dumps(service))
        parser.exit(2, "Santa window unavailable: local voice-agent.service is not confirmed active.\n")
    window = SantaWindow()
    try:
        if args.command == "arm":
            phone = ""
            if args.channel == "sip":
                if not sys.stdin.isatty():
                    parser.error("arm sip requires an interactive terminal for private phone input")
                # getpass can warn and fall back to echoing stdin. Never allow that.
                with warnings.catch_warnings():
                    warnings.simplefilter("error", getpass.GetPassWarning)
                    phone = getpass.getpass("Caller number (hidden): ")
            window.arm(args.channel, phone=phone, minutes=args.minutes)
        elif args.command == "disarm":
            window.disarm(args.channel)
        print(json.dumps({**service, "expires_unix": window.status()}))
    except (OSError, ValueError, EOFError, getpass.GetPassWarning):
        parser.exit(2, "Santa window command failed; check local state or arguments. No phone was printed.\n")


if __name__ == "__main__":
    main()
