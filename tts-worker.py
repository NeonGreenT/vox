import asyncio, base64, json, sys
import edge_tts

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

async def open_stream(req):
    comm = edge_tts.Communicate(
        req["text"],
        req["voice"],
        rate=req.get("rate", "+0%"),
        connect_timeout=3,
        receive_timeout=3,
        max_retries=0,
    )
    stream = comm.stream()

    async def first_audio():
        async for chunk in stream:
            if chunk["type"] == "audio":
                return chunk
        raise RuntimeError("tts stream ended before audio")

    return stream, asyncio.create_task(first_audio())

async def synth(req):
    rid = req.get("id")
    warm = bool(req.get("warm"))
    streams = []
    try:
        stream, primary = await open_stream(req)
        streams.append(stream)
        tasks = {primary}
        done, pending = await asyncio.wait(tasks, timeout=0.9)
        for task in done:
            if task.exception():
                done = set()
                pending = set()
                tasks = set()
        if not done:
            backup_stream, backup = await open_stream(req)
            streams.append(backup_stream)
            tasks.add(backup)
            done, pending = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        winner = next(iter(done))
        for task in pending:
            task.cancel()
        first = winner.result()
        owner = stream if winner is primary else backup_stream
        if not warm:
            out = {"id": rid, "chunk": base64.b64encode(first["data"]).decode("ascii")}
            sys.stdout.write(json.dumps(out) + "\n")
            sys.stdout.flush()
        async for chunk in owner:
            if chunk["type"] == "audio" and not warm:
                out = {"id": rid, "chunk": base64.b64encode(chunk["data"]).decode("ascii")}
                sys.stdout.write(json.dumps(out) + "\n")
                sys.stdout.flush()
        out = {"id": rid, "done": True}
    except Exception as e:
        out = {"id": rid, "error": str(e)}
    finally:
        for stream in streams:
            try:
                await stream.aclose()
            except Exception:
                pass
    if not warm:
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()

async def main():
    loop = asyncio.get_running_loop()
    tasks = set()
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        t = asyncio.create_task(synth(json.loads(line)))
        tasks.add(t)
        t.add_done_callback(tasks.discard)
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)

asyncio.run(main())
