import json
import os
import sys
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import santa_window as santa


@pytest.fixture
def window(tmp_path):
    directory = tmp_path / "santa"
    directory.mkdir(mode=0o700)
    return santa.SantaWindow(directory)


def test_window_is_nonconsuming_and_expiry_is_logged_once(window, capsys):
    assert not window.admit(now=100)
    window.arm(now=100)
    assert window.admit(now=101)
    assert window.admit(now=102)
    assert not window.admit(now=1900)
    assert not window.admit(now=1901)
    assert [json.loads(line)["message"] for line in capsys.readouterr().out.splitlines()] == [
        "Santa window event=armed", "Santa window event=expired",
    ]
    assert window.state_path.stat().st_mode & 0o777 == 0o600


def test_future_clock_skew_has_bounded_tolerance(window):
    window.arm(now=100)
    assert window.admit(now=40)
    with pytest.raises(ValueError, match="future"):
        window.admit(now=39)
    assert window.admit(now=100)  # Not deleted by a bad clock.


def test_expiry_cap_and_explicit_disarm(window):
    for minutes in (0, 121):
        with pytest.raises(ValueError):
            window.arm(minutes=minutes, now=100)
    window.arm(minutes=120, now=100)
    assert window.admit(now=7299)
    assert not window.admit(now=7300)
    window.arm(now=7300)
    window.disarm()
    assert not window.admit(now=7302)


def test_bad_state_raises_instead_of_disarming_a_live_window(window):
    window.arm(now=100)
    window.state_path.write_text('{"armed":100,"expires":"broken"}')
    with pytest.raises(ValueError):
        window.admit(now=101)
    assert "broken" in window.state_path.read_text()


def test_default_worker_directory_is_systemd_state_directory_regardless_of_home(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    assert santa.SantaWindow().directory == Path("/var/lib/voice-agent/santa")


@pytest.fixture
def invoke(monkeypatch, window, capsys):
    monkeypatch.setattr(santa, "STATE_DIR", window.directory)
    monkeypatch.setattr(santa.socket, "gethostname", lambda: "voice-test.example")
    monkeypatch.setattr(santa.pwd, "getpwnam", lambda name: SimpleNamespace(pw_uid=os.getuid()) if name == "voiceworker" else None)
    check = Mock()
    monkeypatch.setattr(santa.subprocess, "run", check)

    def cli(*args, active=True, state_dir=santa.STATE_DIRECTORY):
        monkeypatch.setattr(sys, "argv", ["santa_window.py", *args])
        check.reset_mock()
        check.return_value.stdout = f"ActiveState={'active' if active else 'inactive'}\nUser=voiceworker\nStateDirectory={state_dir}\n"
        try:
            santa.main()
        finally:
            if check.called:
                assert check.call_args.args[0] == [
                    "systemctl", "show", "voice-agent.service", "--property=ActiveState,User,StateDirectory",
                ]
        result = capsys.readouterr()
        assert not result.err and len(result.out.splitlines()) == 1
        return json.loads(result.out)

    return cli


def test_cli_arm_status_disarm(invoke, window):
    armed = invoke("arm")
    assert armed["worker_host"] == "voice-test"
    assert armed["local_voice_service_active"] is True
    assert "desk" in armed["note"] and "only dispatch worker" in armed["note"]
    assert window.admit()
    assert armed == invoke("status")
    window.state_path.write_text("{corrupt and unreadable json")
    disarmed = invoke("disarm", active=False)
    assert disarmed["local_voice_service_active"] is False
    assert disarmed["expires_unix"] is None
    assert not window.admit()


@pytest.mark.parametrize("command", ["arm", "status"])
@pytest.mark.parametrize("failure", ["inactive", "wrong_user", "wrong_directory", "public_directory"])
def test_cli_refuses_without_verified_service_user_and_state_directory(invoke, window, capsys, command, failure, monkeypatch):
    if failure == "wrong_user":
        monkeypatch.setattr(santa.pwd, "getpwnam", lambda _: SimpleNamespace(pw_uid=os.getuid() + 1))
    if failure == "public_directory":
        window.directory.chmod(0o755)
    with pytest.raises(SystemExit, match="2"):
        invoke(command, active=failure != "inactive",
               state_dir="something-else" if failure == "wrong_directory" else santa.STATE_DIRECTORY)
    output = capsys.readouterr()
    assert not output.err
    report = json.loads(output.out)
    assert report["result"] == "error"
    assert report["reason"] == ("service_not_active" if failure == "inactive" else "state_directory_or_service_user")
    assert report["worker_host"] == "voice-test"
    assert report["local_voice_service_active"] is (failure != "inactive")
    assert not window.state_path.exists()


def test_sip_arm_is_not_a_cli_command(invoke, capsys):
    with pytest.raises(SystemExit, match="2"):
        invoke("arm", "sip")
    assert "unrecognized arguments" in capsys.readouterr().err
