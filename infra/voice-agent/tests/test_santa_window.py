import json
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

import santa_window as santa


@pytest.fixture
def window(tmp_path):
    return santa.SantaWindow(tmp_path / "santa")


def test_face_time_is_a_window_not_a_reservation(window, caplog):
    assert not window.admit("facetime", now=100)
    window.arm("facetime", now=100)
    assert window.admit("facetime", now=101)
    assert window.admit("facetime", now=102)
    assert not window.admit("sip", phone="+15555550111", now=103)
    assert not window.admit("facetime", now=1900)
    assert not window.admit("facetime", now=1901)
    assert [r.getMessage() for r in caplog.records] == [
        "Santa window event=armed channel=facetime",
        "Santa window event=expired channel=facetime",
    ]


def test_sip_reservation_consumes_once_across_concurrent_jobs(window, caplog):
    phone = "+15555550111"
    window.arm("sip", phone=phone, now=100)
    assert not window.admit("sip", phone="+15555550112", now=101)
    with ThreadPoolExecutor(4) as pool:
        results = list(pool.map(lambda _: window.admit("sip", phone=phone, now=101), range(8)))
    assert sum(results) == 1
    assert phone not in caplog.text
    assert caplog.text.count("event=consumed channel=sip") == 1
    assert phone not in window.state_path.read_text()
    assert window.state_path.stat().st_mode & 0o777 == 0o600


def test_expiry_cap_and_explicit_disarm(window):
    for minutes in (0, 121):
        with pytest.raises(ValueError):
            window.arm("facetime", minutes=minutes, now=100)
    window.arm("facetime", minutes=120, now=100)
    assert window.admit("facetime", now=7299)
    assert not window.admit("facetime", now=7300)
    window.arm("facetime", now=7300)
    window.disarm("facetime", now=7301)
    assert not window.admit("facetime", now=7302)


def test_bad_state_raises_instead_of_disarming_a_live_window(window):
    window.arm("facetime", now=100)
    window.state_path.write_text('{"facetime":{"expires": "broken"}}')
    with pytest.raises(ValueError):
        window.admit("facetime", now=101)
    assert "broken" in window.state_path.read_text()


@pytest.fixture
def invoke(monkeypatch, window, capsys):
    monkeypatch.setattr(santa, "SantaWindow", lambda: window)
    monkeypatch.setattr(santa.socket, "gethostname", lambda: "voice-test.example")
    check = Mock(return_value=SimpleNamespace(returncode=0))
    monkeypatch.setattr(santa.subprocess, "run", check)

    def cli(*args):
        monkeypatch.setattr(santa.sys, "argv", ["santa_window.py", *args])
        try:
            santa.main()
        finally:
            assert check.call_args.args[0] == ["systemctl", "is-active", "--quiet", "voice-agent.service"]
        return json.loads(capsys.readouterr().out)

    return cli, check


def test_cli_arm_status_disarm(invoke, window, monkeypatch):
    cli, check = invoke
    phone = "+15555550111"
    monkeypatch.setattr(santa.sys, "stdin", SimpleNamespace(isatty=lambda: True))
    hidden = Mock(return_value=phone)
    monkeypatch.setattr(santa.getpass, "getpass", hidden)
    armed = cli("arm", "sip")
    hidden.assert_called_once()
    assert phone not in str(armed)
    assert armed["worker_host"] == "voice-test"
    assert armed["local_voice_service_active"] is True
    assert "desk" in armed["note"] and "only dispatch worker" in armed["note"]
    assert armed == cli("status")
    # Operators must still be able to clear an arm after the service stops.
    check.return_value.returncode = 3
    disarmed = cli("disarm", "sip")
    assert disarmed["local_voice_service_active"] is False
    assert disarmed["expires_unix"] == {}
    assert not window.admit("sip", phone=phone)


def test_cli_sip_arm_refuses_to_prompt_without_tty(invoke, window, monkeypatch, capsys):
    cli, _ = invoke
    monkeypatch.setattr(santa.sys, "stdin", SimpleNamespace(isatty=lambda: False))
    hidden = Mock(return_value="+15555550111")
    monkeypatch.setattr(santa.getpass, "getpass", hidden)
    with pytest.raises(SystemExit, match="2"):
        cli("arm", "sip")
    assert "requires an interactive terminal" in capsys.readouterr().err
    hidden.assert_not_called()
    assert not window.state_path.exists()


@pytest.mark.parametrize("args", [("arm", "facetime"), ("status",)])
def test_cli_arm_and_status_refuse_if_service_isnt_confirmed_active(invoke, window, capsys, args):
    cli, check = invoke
    check.side_effect = santa.subprocess.TimeoutExpired(check, 3)
    with pytest.raises(SystemExit, match="2"):
        cli(*args)
    output = capsys.readouterr()
    assert "not confirmed active" in output.err
    assert json.loads(output.out) == {"worker_host": "voice-test", "local_voice_service_active": False,
                                     "note": santa.WORKER_CHECK}
    assert not window.state_path.exists()
