"""Fixed speech shared by the two sides of the own-number guest call canary."""

import re

CANARY_GUEST_OPENER = "Hi, this is ShitRat's guest call canary checking the line."
CANARY_CALLER_REPLY = "I can hear you clearly, thanks for checking the line."


def _words(line: str) -> list[str]:
    normalized = line.casefold().replace("'", "").replace("’", "")
    normalized = re.sub(r"\bshitrats\b", "shit rats", normalized)
    return re.findall(r"[^\W_]+", normalized)


class CanaryLine:
    """Match exact words across consecutive finals, retaining only the prefix length."""

    def __init__(self, expected: str) -> None:
        self._expected = _words(expected)
        self.reset()

    def reset(self) -> None:
        self._matched = 0

    def add_final(self, transcript: str) -> bool:
        words = _words(transcript)
        if not words:
            return False
        # A mismatching final breaks continuity. It can still start a new match.
        for start in (self._matched, 0):
            end = start + len(words)
            if words == self._expected[start:end]:
                self._matched = end
                return end == len(self._expected)
        self.reset()
        return False
