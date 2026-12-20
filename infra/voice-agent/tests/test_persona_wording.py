import re
from pathlib import Path


VOICE_DIR = Path(__file__).resolve().parents[1]
VOICE_TEXT_SUFFIXES = {".py", ".sh", ".yaml", ".md", ".txt"}
# Keep the spellings split so a source audit won't match its own matcher.
OFF_PERSONA = re.compile(r"gob" r"lin|grem" r"lin", re.IGNORECASE)


def test_voice_agent_persona_and_openers_use_rat_wording():
    voice_text = [path for path in VOICE_DIR.iterdir() if path.is_file() and path.suffix in VOICE_TEXT_SUFFIXES]
    voice_text.extend((VOICE_DIR / "guest-topics").glob("*.md"))
    hits = [
        f"{path.relative_to(VOICE_DIR)}:{line_number}"
        for path in sorted(voice_text)
        for line_number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1)
        if OFF_PERSONA.search(line)
    ]
    assert not hits, "Off-persona wording: " + ", ".join(hits)
