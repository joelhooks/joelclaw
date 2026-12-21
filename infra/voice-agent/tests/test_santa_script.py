import santa_script as santa


def test_two_kids_can_take_turns_and_the_speech_provider_never_gets_their_words():
    script = santa.SantaScript()
    spoken = [santa.OPENING]
    for heard in ("What?", "Go ahead, tell him your name", "[crosstalk]", "Quillivet", "What?",
                  "A moonboat and a planetarium", "Junibell", "A giant playhouse"):
        if line := script.on_turn(santa.turn_signal(heard)):
            spoken.append(line)
    assert spoken == [santa.OPENING, santa.ASK_NAME, santa.ASK_NAME, santa.ASK_NAME, santa.ASK_WISH,
                      santa.REPEAT_WISH, santa.NEXT_KID, santa.ASK_WISH, santa.NEXT_KID]
    assert set(spoken) <= santa.LINES
    for private_word in ("quillivet", "junibell", "moonboat", "planetarium", "playhouse"):
        assert private_word not in " ".join(spoken).casefold()


def test_each_child_gets_a_fresh_quiet_nudge():
    script = santa.SantaScript()
    assert script.on_silence() == santa.ASK_NAME
    assert script.on_turn("answer") == santa.ASK_WISH
    assert script.on_silence() == santa.REPEAT_WISH
    assert script.on_turn("answer") == santa.NEXT_KID
    assert script.on_turn("repeat") == santa.ASK_NAME
    assert script.quiet_seconds == 15
    assert script.on_silence() == santa.ASK_NAME
    assert script.on_turn("answer") == santa.ASK_WISH
    assert script.on_silence() == santa.REPEAT_WISH
    assert script.on_silence() == santa.GOODBYE


def test_silence_repeats_once_and_then_ends_without_advancing():
    script = santa.SantaScript()
    assert script.quiet_seconds == 15
    assert script.on_silence() == santa.ASK_NAME
    assert script.on_turn(santa.turn_signal("um")) is None
    assert script.on_turn(santa.turn_signal("Junibell")) == santa.ASK_WISH
    assert script.on_silence() == santa.REPEAT_WISH
    assert script.on_silence() == santa.GOODBYE
    assert script.on_silence() is None


def test_parent_prompt_then_answer_in_one_sdk_turn():
    script = santa.SantaScript()
    assert script.on_turn("repeat answer") == santa.ASK_WISH
    assert script.on_turn("answer repeat") == santa.REPEAT_WISH


def test_quiet_after_handoff_gets_one_goodbye_and_no_more_replies():
    script = santa.SantaScript()
    assert script.on_turn("answer") == santa.ASK_WISH
    assert script.on_turn("answer") == santa.NEXT_KID
    assert script.quiet_seconds == 30
    assert script.on_silence() == santa.GOODBYE
    assert santa.GOODBYE in santa.LINES
    assert script.on_silence() is None
    assert script.on_turn("answer") is None
