"""Every sentence Santa can send to the speech provider. No string interpolation."""

import re
from enum import Enum, auto

OPENING = (
    "Ho, ho, ho! It's your rat mate in the Santa hat. I'm an AI. "
    "With your grown-up there, let's take turns. What's your first name?"
)
ASK_NAME = "One at a time so I can hear you, mate. What's your first name?"
ASK_WISH = "Nice to meet you! What's one thing you'd love for Christmas?"
REPEAT_WISH = "Take your time, mate. What's one thing you'd love for Christmas?"
NEXT_KID = (
    "Thanks for telling me! The grown-ups are in charge of presents. "
    "If someone else wants a go, pass them the phone. What's your first name?"
)
GOODBYE = "Merry Christmas from me and all the rats! Grown-ups, you can hang up now. Bye for now!"
LINES = frozenset({OPENING, ASK_NAME, ASK_WISH, REPEAT_WISH, NEXT_KID, GOODBYE})


class Turn(Enum):
    NAME = auto()
    WISH = auto()
    HANDOFF = auto()
    DONE = auto()


class SantaScript:
    """Name → wish → handoff to the next kid. Repairs stay on the same question."""

    def __init__(self) -> None:
        self._turn = Turn.NAME
        self._nudged = False

    @property
    def question(self) -> str:
        return REPEAT_WISH if self._turn is Turn.WISH else ASK_NAME

    @property
    def quiet_seconds(self) -> float:
        return 30.0 if self._turn is Turn.HANDOFF else 15.0

    def finish(self) -> str | None:
        if self._turn is Turn.DONE:
            return None
        self._turn = Turn.DONE
        return GOODBYE

    def on_silence(self) -> str | None:
        if self._turn in (Turn.HANDOFF, Turn.DONE) or self._nudged:
            return self.finish()
        self._nudged = True
        return self.question

    def on_turn(self, signals: str) -> str | None:
        # STT may emit several finals in one turn. A parent prompt followed by
        # an answer can advance; a repair after an answer asks again instead.
        tokens = signals.split()
        if self._turn is Turn.DONE or not tokens:
            return None
        self._nudged = False
        if tokens[-1] == "repeat":
            if self._turn is Turn.HANDOFF:
                # Someone took over but didn't answer yet. They get a full
                # first-name prompt and their own quiet nudge.
                self._turn = Turn.NAME
            return self.question
        if tokens[-1] != "answer":
            return None
        if self._turn is not Turn.WISH:
            self._turn = Turn.WISH
            return ASK_WISH
        self._turn = Turn.HANDOFF
        return NEXT_KID


def turn_signal(transcript: str) -> str:
    """Reduce each STT segment to a fixed token before it reaches conversation history."""
    normalized = transcript.casefold()
    if normalized.strip() in {"[crosstalk]", "[overlapping speech]", "(crosstalk)"}:
        return "repeat"
    clean = re.sub(r"\[[^\]]*\]|\([^)]*\)", " ", normalized)
    words = " ".join(re.findall(r"[^\W\d_]+", clean))
    if not words or words in {"uh", "um", "hmm", "mm"}:
        return ""
    if (words in {"what", "huh", "sorry", "pardon", "me me", "one at a time", "both of us", "i didn t hear"}
            or words.startswith(("can you repeat", "say that again", "go ahead", "tell him",
                                 "tell the rat", "tell santa", "hang on", "wait your turn", "what did you say"))):
        return "repeat"
    return "answer"
