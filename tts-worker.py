import asyncio, base64, json, sys
import edge_tts

if hasattr(sys.stdin, "reconfigure"):
    sys.stdin.reconfigure(encoding="utf-8")
if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8")

# ponytail: persistent async stdin/stdout worker to avoid per-sentence Python cold start
async def synth(req):
    rid = req.get("id")
    try:
        comm = edge_tts.Communicate(req["text"], req["voice"], rate=req.get("rate", "+0%"))
        async for chunk in comm.stream():
            if chunk["type"] == "audio":
                out = {"id": rid, "chunk": base64.b64encode(chunk["data"]).decode("ascii")}
                sys.stdout.write(json.dumps(out) + "\n")
                sys.stdout.flush()
        out = {"id": rid, "done": True}
    except Exception as e:
        out = {"id": rid, "error": str(e)}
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
