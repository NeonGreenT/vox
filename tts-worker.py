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
        last_err = None
        winner = None
        for t in done:
            if not t.cancelled() and not t.exception():
                winner = t
                break
            if not t.cancelled():
                last_err = t.exception()
        if winner is None:
            tasks = set(pending)
            backup_stream, backup = await open_stream(req)
            streams.append(backup_stream)
            tasks.add(backup)
            while tasks and winner is None:
                done, tasks = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
                for t in done:
                    if not t.cancelled() and not t.exception():
                        winner = t
                        break
                    if not t.cancelled():
                        last_err = t.exception()
            for t in tasks:
                t.cancel()
        if winner is None:
            raise last_err or RuntimeError("tts failed")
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
    except asyncio.CancelledError:
        return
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
    running = {}
    while True:
        line = await loop.run_in_executor(None, sys.stdin.readline)
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if "cancel" in msg:
            t = running.pop(msg["cancel"], None)
            if t:
                t.cancel()
            continue
        rid = msg.get("id")
        t = asyncio.create_task(synth(msg))
        tasks.add(t)
        if rid is not None:
            running[rid] = t
        def _done(task, key=rid):
            tasks.discard(task)
            if key is not None and running.get(key) is task:
                running.pop(key, None)
        t.add_done_callback(_done)
    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)

asyncio.run(main())
