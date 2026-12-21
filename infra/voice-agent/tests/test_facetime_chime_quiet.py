"""Test the chime gate with decoded PCM, without LiveKit network or providers."""

import asyncio
import math
import wave
from array import array
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from livekit import rtc
from livekit.agents import stt

import main as m


RATE = 16_000
FRAME = 320  # 20 ms
QUIET_FRAMES = 150  # 3 s
SILENCE = array("h", [0] * FRAME)
# A steady dual-frequency ring; it can be non-speech to VAD but is not quiet.
RING = array("h", (round(900 * (math.sin(2 * math.pi * 440 * i / RATE)
                              + math.sin(2 * math.pi * 480 * i / RATE))) for i in range(FRAME)))
PICKUP = array("h", [0] * 140 + [2500, -2500] * 20 + [0] * 140)


def pcm_frame(samples):
    return rtc.AudioFrame(data=samples.tobytes(), sample_rate=RATE, num_channels=1, samples_per_channel=len(samples))


def quiet_hello():
    # eSpeak NG "hello", mono/resampled to 16 kHz and attenuated to 4%; no caller data.
    with wave.open(str(Path(__file__).parent / "fixtures" / "quiet-hello.wav")) as source:
        while block := source.readframes(FRAME):
            samples = array("h")
            samples.frombytes(block)
            yield pcm_frame(samples)


class Audio:
    def __init__(self):
        self.incoming = asyncio.Queue()
        self.consumed = asyncio.Event()
        self.closed = False

    async def __aiter__(self):
        while True:
            yield rtc.AudioFrameEvent(await self.incoming.get())
            if self.incoming.empty():
                self.consumed.set()

    async def aclose(self):
        self.closed = True

    async def send(self, frames):
        self.consumed.clear()
        for frame in frames:
            self.incoming.put_nowait(frame)
        await asyncio.wait_for(self.consumed.wait(), 0.5)


@pytest.mark.parametrize("signal", ["ring", "pickup", "quiet-hello", "silence", "frame-gap"])
def test_only_three_continuous_seconds_of_received_quiet_open_a_chime_call(monkeypatch, signal):
    async def run():
        audio = Audio()
        bridge = Mock()
        stream = Mock(return_value=audio)
        monkeypatch.setattr(m.rtc.AudioStream, "from_participant", stream)
        gate = m._FaceTimeGreeting({"facetime": {"listen_timeout_s": 1}})
        gate.use_chime_quiet(bridge)
        quiet = pcm_frame(SILENCE)
        loop = asyncio.get_running_loop()
        now = loop.time()
        if signal == "frame-gap":
            monkeypatch.setattr(gate, "_loop", SimpleNamespace(time=lambda: now, call_at=loop.call_at))
        async with gate.timeout:
            call = asyncio.create_task(gate.wait())
            try:
                # Almost enough quiet must not survive a loud frame or a media gap.
                if signal in {"ring", "pickup", "frame-gap"}:
                    await audio.send([quiet] * (QUIET_FRAMES - 1))
                if signal == "frame-gap":
                    now += 0.3
                if signal == "ring":
                    await audio.send([pcm_frame(RING)] * (QUIET_FRAMES * 2))
                elif signal == "pickup":
                    await audio.send([pcm_frame(PICKUP)])
                elif signal == "quiet-hello":
                    await audio.send(list(quiet_hello()))
                assert not call.done()
                # No STT events needed. The hello fixture includes trailing silence;
                # follow it with enough quiet audio without requiring a second sound.
                if signal != "quiet-hello":
                    await audio.send([quiet] * (QUIET_FRAMES - 1))
                    assert not call.done()
                for _ in range(QUIET_FRAMES if signal == "quiet-hello" else 1):
                    audio.incoming.put_nowait(quiet)
                assert await asyncio.wait_for(call, 0.5)
                stream.assert_called_once_with(
                    participant=bridge, track_source=rtc.TrackSource.SOURCE_MICROPHONE,
                    sample_rate=RATE, num_channels=1, frame_size_ms=20,
                )
                assert audio.closed
                if signal == "quiet-hello":
                    # A late transcription of that hello must not become another reply.
                    gate.opener_queued = True
                    assert not gate.forward(stt.SpeechEvent(
                        type=stt.SpeechEventType.FINAL_TRANSCRIPT,
                        alternatives=[stt.SpeechData(language="en", text="Hello")],
                    ))
                    gate.forward(stt.SpeechEvent(type=stt.SpeechEventType.END_OF_SPEECH))
                    assert gate.forward(stt.SpeechEvent(
                        type=stt.SpeechEventType.FINAL_TRANSCRIPT,
                        alternatives=[stt.SpeechData(language="en", text="My next question")],
                    ))
            finally:
                if not call.done():
                    call.cancel()
                    await asyncio.gather(call, return_exceptions=True)

    asyncio.run(run())


@pytest.mark.parametrize("mode", ["unavailable", "eof", "word-before-cap", "word-after-cap"])
def test_chime_falls_back_to_words(monkeypatch, mode):
    async def run():
        audio = Audio()
        exhausted = asyncio.Event()
        monkeypatch.setattr(m, "_FACETIME_CHIME_WORD_FALLBACK_S", 0.08)

        class EndedAudio(Audio):
            async def __aiter__(self):
                exhausted.set()
                return
                yield  # async iterator with no frames

        def open_audio(**_):
            if mode == "unavailable":
                exhausted.set()
                raise RuntimeError("fixture stream unavailable")
            return EndedAudio() if mode == "eof" else audio

        monkeypatch.setattr(m.rtc.AudioStream, "from_participant", open_audio)
        gate = m._FaceTimeGreeting({"facetime": {"listen_timeout_s": 1}})
        gate.use_chime_quiet(Mock())
        word = stt.SpeechEvent(
            type=stt.SpeechEventType.FINAL_TRANSCRIPT,
            alternatives=[stt.SpeechData(language="en", text="Hello there")],
        )
        async with gate.timeout:
            call = asyncio.create_task(gate.wait())
            try:
                if mode in {"unavailable", "eof"}:
                    await asyncio.wait_for(exhausted.wait(), 0.5)
                else:
                    await audio.send([pcm_frame(RING)] * (QUIET_FRAMES * 2))
                    if mode == "word-after-cap":
                        await asyncio.sleep(0.1)
                assert not call.done()  # An unavailable/noisy line alone isn't speech.
                assert not gate.forward(word)  # The word which opens is still drained.
                if mode == "word-before-cap":
                    assert gate.timeout.when() is not None
                assert await asyncio.wait_for(call, 0.5)
                assert gate.timeout.when() is None
            finally:
                if not call.done():
                    call.cancel()
                    await asyncio.gather(call, return_exceptions=True)

    asyncio.run(run())
