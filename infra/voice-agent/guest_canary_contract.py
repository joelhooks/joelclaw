"""Fixed speech shared by the two sides of the own-number guest call canary."""

import re

CANARY_GUEST_OPENER = "Hi, this is ShitRat's guest call canary checking the line."
CANARY_CALLER_REPLY = "I can hear you clearly, thanks for checking the line."


def matches_canary_line(transcript: str, expected: str) -> bool:
    """Exact words modulo recognizer casing, punctuation and spacing."""
    def words(line: str) -> list[str]:
        normalized = line.casefold().replace("'", "").replace("’", "")
        normalized = re.sub(r"\bshit\s+rats\b", "shitrats", normalized)
        return re.findall(r"[^\W_]+", normalized)

    return words(transcript) == words(expected)
