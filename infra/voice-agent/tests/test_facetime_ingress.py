import importlib, sys, types

def _main():
    sys.path.insert(0, ".")
    return importlib.import_module("main")

def test_facetime_caller_requires_room_bridge_and_attribute():
    m = _main()
    ok = m.facetime_caller("facetime-abc", "facetime-bridge-mini", {"facetime.caller": "+15555550100"}, True)
    assert ok == "+15555550100"
    assert m.facetime_caller("voice-_5555550100_x", "facetime-bridge-mini", {"facetime.caller": "+1555"}, True) is None
    assert m.facetime_caller("facetime-abc", "someone", {"facetime.caller": "+1555"}, True) is None
    assert m.facetime_caller("facetime-abc", "facetime-bridge-mini", {}, True) is None
    assert m.facetime_caller("facetime-abc", "facetime-bridge-mini", {"facetime.caller": "+1555"}, False) is None

def test_facetime_room_is_never_outbound_trusted():
    m = _main()
    assert m.call_is_outbound("facetime-abc", {"facetime.caller": "+15555550100"}, False) is False
