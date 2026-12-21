from concurrent.futures import ThreadPoolExecutor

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
