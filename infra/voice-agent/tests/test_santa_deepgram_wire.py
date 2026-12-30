"""Observe the pinned Deepgram client's WebSocket handshake on a local socket."""

import asyncio

import aiohttp
from aiohttp import web
from livekit import rtc

import main as m


def test_santa_sends_inference_only_opt_out_on_the_wire():
    async def run():
        handshakes = asyncio.Queue()
        audio = asyncio.Queue()

        async def listen(request):
            handshakes.put_nowait(request.query.getall("mip_opt_out", []))
            response = web.WebSocketResponse()
            await response.prepare(request)
            async for message in response:
                if message.type == aiohttp.WSMsgType.BINARY:
                    audio.put_nowait(message.data)
            return response

        app = web.Application()
        app.router.add_get("/v1/listen", listen)
        runner = web.AppRunner(app, access_log=None)
        await runner.setup()
        try:
            await web.TCPSite(runner, "127.0.0.1", 0).start()
            port = runner.addresses[0][1]
            async with aiohttp.ClientSession() as client:
                stt = m._santa_stt(api_key="test", http_session=client,
                                   base_url=f"http://127.0.0.1:{port}/v1/listen")
                async with stt.stream() as stream:
                    pcm = b"\x01\x00" * 1600
                    stream.push_frame(rtc.AudioFrame(pcm, sample_rate=16000, num_channels=1, samples_per_channel=1600))
                    stream.flush()
                    assert await asyncio.wait_for(handshakes.get(), 2) == ["true"]
                    assert await asyncio.wait_for(audio.get(), 2)
        finally:
            await runner.cleanup()

    asyncio.run(run())
