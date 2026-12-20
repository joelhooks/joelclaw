"""Exercise the pinned AgentSession's turn pipeline without RoomIO or providers."""

import asyncio
import time

import pytest
from livekit.agents import llm, stt, tts, vad
from livekit.agents.voice import io

import main as m


class _STTStream(stt.RecognizeStream):
    async def _run(self):
        await asyncio.Future()

    def send(self, kind, text=None):
        alternatives = [] if text is None else [stt.SpeechData(language="en", text=text)]
        self._event_ch.send_nowait(stt.SpeechEvent(type=kind, alternatives=alternatives))


class _STT(stt.STT):
    def __init__(self):
        super().__init__(capabilities=stt.STTCapabilities(streaming=True, interim_results=True))
        self.ready = asyncio.Event()

    async def _recognize_impl(self, *_args, **_kwargs):
        raise AssertionError("expected streaming recognition")

    def stream(self, *, conn_options):
        self.recognizer = _STTStream(stt=self, conn_options=conn_options)
        self.ready.set()
        return self.recognizer


class _VADStream(vad.VADStream):
    async def _main_task(self):
        await asyncio.Future()

    def send(self, kind):
        event = vad.VADEvent(
            type=kind, samples_index=0, timestamp=time.time(), speech_duration=0.2, silence_duration=0,
        )
        self._event_ch.send_nowait(event)


class _VAD(vad.VAD):
    def __init__(self):
        super().__init__(capabilities=vad.VADCapabilities(update_interval=0.032))

    def stream(self):
        self.detector = _VADStream(self)
        return self.detector


class _LLMStream(llm.LLMStream):
    async def _run(self):
        self._event_ch.send_nowait(llm.ChatChunk(id="test", delta=llm.ChoiceDelta(content="Hello there.")))


class _LLM(llm.LLM):
    def __init__(self):
        super().__init__()
        self.requests = []

    def chat(self, *, chat_ctx, tools, conn_options, **_):
        self.requests.append([
            item.text_content for item in chat_ctx.items if isinstance(item, llm.ChatMessage)
        ])
        return _LLMStream(self, chat_ctx=chat_ctx, tools=tools, conn_options=conn_options)


class _TTSChunk(tts.ChunkedStream):
    async def _run(self, emitter):
        emitter.initialize(request_id="test", sample_rate=16000, num_channels=1, mime_type="audio/pcm")
        emitter.push(bytes(640))


class _TTS(tts.TTS):
    def __init__(self):
        super().__init__(
            capabilities=tts.TTSCapabilities(streaming=False), sample_rate=16000, num_channels=1,
        )
        self.requests = []

    def synthesize(self, text, *, conn_options):
        self.requests.append(text)
        return _TTSChunk(tts=self, input_text=text, conn_options=conn_options)


class _SilentSink(io.AudioOutput):
    def __init__(self):
        super().__init__(label="test", capabilities=io.AudioOutputCapabilities(pause=False))
        self.duration = 0.0

    async def capture_frame(self, frame):
        await super().capture_frame(frame)
        self.duration += frame.duration

    def flush(self):
        super().flush()
        if self.duration:
            self.on_playback_finished(playback_position=self.duration, interrupted=False)
            self.duration = 0.0

    def clear_buffer(self):
        super().flush()
        if self.duration:
            self.on_playback_finished(playback_position=0, interrupted=True)
            self.duration = 0.0


@pytest.mark.parametrize("late_final", [False, True], ids=["short-hello", "no-stt-endpoint"])
def test_real_agent_session_greets_once_and_answers_next_turn(monkeypatch, late_final):
    async def run():
        # Exercise the SDK's VAD-driven turn scheduling without downloading the semantic model.
        monkeypatch.setattr(m, "EnglishModel", lambda: "vad")
        options = m._turn_handling_options({"audio": {"resume_false_interruption": False}})
        options["interruption"]["mode"] = "vad"
        min_delay = 0.02
        options["endpointing"] = {"min_delay": min_delay, "max_delay": min_delay}
        soft_cap = 0.1
        monkeypatch.setattr(m, "_FACETIME_OPENING_SOFT_CAP_S", soft_cap)
        recognizer, detector, model, voice = _STT(), _VAD(), _LLM(), _TTS()
        session = m.AgentSession(
            stt=recognizer, vad=detector, llm=model, tts=voice, turn_handling=options,
        )
        session.output.audio = _SilentSink()
        states = asyncio.Queue()
        replies = asyncio.Queue()

        @session.on("conversation_item_added")
        def on_message(event):
            if event.item.role == "assistant":
                replies.put_nowait(event.item.text_content)

        session.on("user_state_changed", lambda event: states.put_nowait(event.new_state))
        agent = m._FaceTimeGuestAgent(instructions="Be brief.")
        agent.greeting = gate = m._FaceTimeGreeting({"facetime": {"listen_timeout_s": 2}})
        session.on("close", gate.on_close)
        prompt = "Greet the caller in one short sentence."

        async def vad_event(kind, expected_state):
            detector.detector.send(kind)
            async with asyncio.timeout(0.5):
                while await states.get() != expected_state:
                    pass

        try:
            async with gate.timeout:
                await session.start(agent=agent, record=False)
                await asyncio.wait_for(recognizer.ready.wait(), 0.5)
                stream = recognizer.recognizer
                await vad_event(vad.VADEventType.START_OF_SPEECH, "speaking")
                stream.send(stt.SpeechEventType.FINAL_TRANSCRIPT, "?!")
                await vad_event(vad.VADEventType.END_OF_SPEECH, "listening")
                await asyncio.sleep(2 * min_delay)
                assert model.requests == voice.requests == []

                await vad_event(vad.VADEventType.START_OF_SPEECH, "speaking")
                stream.send(stt.SpeechEventType.INTERIM_TRANSCRIPT, "Hello?")
                assert await gate.wait()
                assert model.requests == voice.requests == []
                handle = session.generate_reply(user_input=prompt)
                gate.opener_queued = True
                if late_final:
                    await asyncio.sleep(soft_cap)
                stream.send(stt.SpeechEventType.FINAL_TRANSCRIPT, "Hello?")
                if not late_final:
                    stream.send(stt.SpeechEventType.END_OF_SPEECH)
                await vad_event(vad.VADEventType.END_OF_SPEECH, "listening")
                await asyncio.wait_for(handle.wait_for_playout(), 1)
                assert await asyncio.wait_for(replies.get(), 1) == "Hello there."
                await asyncio.sleep(2 * min_delay)
                assert replies.empty()
                assert len(model.requests) == 1 and prompt in model.requests[0]
                assert voice.requests == ["Hello there."]

                await vad_event(vad.VADEventType.START_OF_SPEECH, "speaking")
                question = "What is next?"
                stream.send(stt.SpeechEventType.FINAL_TRANSCRIPT, question)
                await vad_event(vad.VADEventType.END_OF_SPEECH, "listening")
                assert await asyncio.wait_for(replies.get(), 1) == "Hello there."
                assert len(model.requests) == 2 and question in model.requests[1]
                assert voice.requests == ["Hello there.", "Hello there."]
        finally:
            await session.aclose()

    asyncio.run(run())
