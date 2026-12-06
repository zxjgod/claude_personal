"""Exercise TS creation, Python /compact and withdrawn worker approval with local CLI processes."""
import asyncio
from contextlib import ExitStack
import hashlib
import json
import os
from pathlib import Path
import platform
import re
import sys
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "python"))
from ccr_sdk import CCRClient


async def run(workspace, cleanup):
    cli = ROOT / "dist" / "cli.js"
    receipt = "worker-file-" + uuid4().hex
    read_id = "read-" + uuid4().hex
    definition = "Private release-worker instructions " + uuid4().hex
    constraint = "Preserve release ownership " + uuid4().hex
    source = workspace / "receipt.txt"
    stale_file, fresh_file = workspace / "stale.txt", workspace / "fresh.txt"
    source.write_text(receipt, encoding="utf-8")
    agents = {
        "release-worker": {
            "description": "Verify the release receipt",
            "prompt": definition,
            "tools": ["Read", "Write"],
            "maxTurns": 4,
        }
    }
    agent_id, summary = None, None
    failure = []
    summary_started, release_summary, late_summary = (threading.Event() for _ in range(3))
    worker_resumes = []
    summaries = []
    cancelled_body, late_body = "discarded-" + uuid4().hex, "late-" + uuid4().hex

    class Gateway(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def event(self, delta, reason=None):
            choice = {"index": 0, "delta": delta, "finish_reason": reason}
            self.wfile.write(("data: " + json.dumps({"choices": [choice]}) + "\n\n").encode())
            self.wfile.flush()

        def do_POST(self):
            try:
                assert self.path == "/v1/chat/completions"
                self.gate(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            except Exception as exc:
                failure.append(repr(exc))
                self.send_error(400, "Local SDK fixture rejected a request")

        def gate(self, payload):
            nonlocal agent_id, summary
            history = payload["messages"]
            last = max(i for i, m in enumerate(history) if m["role"] == "user")
            current = str(history[last]["content"])
            after = history[last + 1:]

            def result(uid, messages=history):
                return next((m["content"] for m in messages if m.get("tool_call_id") == uid), None)

            names = {t["function"]["name"].lower(): t["function"]["name"] for t in payload.get("tools", [])}
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            call, answer = None, "Acknowledged"
            if "summarizes conversations" in str(history[0]["content"]):
                assert not names and agent_id and constraint in str(history)
                assert agent_id in result("start-agent") and receipt not in str(history)
                if "cancel this summary" in current:
                    summaries.append("interrupted")
                    self.event({"content": cancelled_body})
                    summary_started.set()
                    try:
                        if release_summary.wait(12):
                            self.event({"content": late_body})
                            self.event({}, "stop")
                    except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
                        # The interrupted CLI can close its socket before the late completion.
                        pass
                    finally:
                        late_summary.set()
                    return
                assert "retain the original worker" in current
                assert cancelled_body not in str(history) and late_body not in str(history)
                summaries.append("committed")
                summary = "Retain the original release worker " + agent_id + ". " + constraint
                answer = summary
            elif definition in str(history[0]["content"]):
                if "read initial release evidence" in current:
                    if result(read_id):
                        assert receipt in result(read_id)
                        answer = "Release evidence retained by the worker"
                    else:
                        call = (read_id, names["read"], {"file_path": str(source)})
                else:
                    target = stale_file if "prepare tentative release" in current else fresh_file
                    assert target == stale_file or "publish final release" in current, current
                    observed = result(read_id)
                    assert observed and receipt in observed and not source.exists()
                    if after:
                        assert target == fresh_file and fresh_file.read_text(encoding="utf-8") == receipt
                        answer = "New approval written"
                    else:
                        worker_resumes.append(target.name)
                        old_value = re.search(r"worker-file-[a-f0-9]{32}", observed).group()
                        call = ("write-" + target.stem, names["write"], {"file_path": str(target), "content": old_value})
            elif "Create the release worker" in current:
                if result("start-agent", after):
                    agent_id = re.search(r"\bAgent id: ([^\s)]+)", result("start-agent", after)).group(1)
                    answer = "Original release worker retained"
                else:
                    call = ("start-agent", names["agent"], {"description": "Read release evidence",
                            "subagent_type": "release-worker", "prompt": "read initial release evidence"})
            elif "Resume tentative release" in current or "Resume final release" in current:
                assert summary and summary in str(history) and result("start-agent") is None
                assert cancelled_body not in str(history) and late_body not in str(history)
                assert agent_id not in current and receipt not in str(history)
                if after:
                    assert "Resume final release" in current and "New approval written" in str(after)
                    answer = "Approved release saved"
                else:
                    stored = next(m["content"] for m in history if summary in str(m["content"]))
                    recovered_id = re.search(r"original release worker ([\w-]+)", str(stored)).group(1)
                    prompt = "prepare tentative release" if "tentative" in current else "publish final release"
                    call = ("resume-" + prompt.split()[0], names["agent"],
                            {"description": "Continue the original worker", "resume": recovered_id, "prompt": prompt})
            else:
                assert "spacer " in current, current
            if call:
                uid, name, args = call
                self.event({"tool_calls": [{"index": 0, "id": uid, "type": "function",
                           "function": {"name": name, "arguments": json.dumps(args)}}]})
                self.event({}, "tool_calls")
            else:
                self.event({"content": answer})
                self.event({}, "stop")
            self.wfile.write(b"data: [DONE]\n\n")

    server = cleanup.enter_context(ThreadingHTTPServer(("127.0.0.1", 0), Gateway))
    server.daemon_threads = True
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    cleanup.callback(thread.join)
    cleanup.callback(server.shutdown)
    pids = workspace / "pids"
    probe = workspace / "record-pid.mjs"
    probe.write_text("import {appendFileSync} from 'node:fs';\nif (process.argv[1] === " + json.dumps(str(cli)) +
                     ") appendFileSync(" + json.dumps(str(pids)) + ",process.pid+'\\n');", encoding="utf-8")
    env = {
        "WORKSPACE_ROOT": str(workspace),
        "LLM_PROVIDER": "custom",
        "LLM_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1",
        "LLM_MODEL": "local-worker",
        "LLM_API_KEY": "local-fixture",
        "CCR_FAST_MODEL": "",
        "CCR_USER_CONFIG_DIR": str(workspace / "profile"),
        "CCR_CONFIG_TRUST_STORE": str(workspace / "trust.json"),
        "CLAUDE_CODE_DISABLE_SUBAGENT_OUTPUT_SCAN": "1",
        "CCR_AUTO_MEMORY_EXTRACT": "0",
        "NODE_OPTIONS": "--import=" + probe.as_uri(),
        "PERMISSION_MODE": "default",
    }
    common = dict(cwd=str(workspace), cli=str(cli), env=env, agents=agents, tools=["Read", "Write", "Agent"])

    async def response(client):
        frames = [frame async for frame in client.receive_response()]
        assert frames[-1]["type"] == "result", frames[-1]
        return frames

    try:
        seed = """import { query } from './dist/sdk.js';
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const { prompt, options } = JSON.parse(raw);
options.signal = AbortSignal.timeout(20000);
for await (const frame of query({ prompt, options })) {
  if (frame.type === 'result') console.log(JSON.stringify({ frame, node: process.version }));
}"""
        seed_options = {
            "cwd": str(workspace), "cliModule": str(cli), "env": env,
            "agents": agents, "tools": common["tools"], "allowedTools": ["Agent", "Read"],
        }
        process = await asyncio.create_subprocess_exec(
            "node", "--input-type=module", "-e", seed, cwd=str(ROOT),
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        request = {"prompt": "Create the release worker. " + constraint, "options": seed_options}
        # Keep both pipes drained if the outer test times out. The SDK's own
        # shorter signal gives it time to close its CLI before the wrapper exits.
        seed_task = asyncio.create_task(process.communicate(json.dumps(request).encode()))
        try:
            out, err = await asyncio.shield(seed_task)
        finally:
            if not seed_task.done():
                try:
                    await asyncio.wait_for(asyncio.shield(seed_task), 25)
                except asyncio.TimeoutError:
                    if process.returncode is None:
                        process.kill()
                    await seed_task
        assert process.returncode == 0, err.decode(errors="replace")
        seed_response = json.loads(out)
        initial = seed_response["frame"]
        assert not initial["is_error"] and agent_id, (initial, failure)
        session = initial["session_id"]
        source.unlink()
        common["resume"] = session
        async with CCRClient(**common) as client:
            for i in range(14):
                await client.query(f"spacer {i}")
                assert not (await response(client))[-1]["is_error"]
            await client.query("/compact cancel this summary")
            assert await asyncio.to_thread(summary_started.wait, 10), failure
            await client.interrupt()
            interrupted = await response(client)
            assert interrupted[-1]["is_error"] and interrupted[-1]["session_id"] == session
            assert not any(f.get("subtype") == "compact_boundary" for f in interrupted)
            release_summary.set()
            assert await asyncio.to_thread(late_summary.wait, 5)
        async with CCRClient(**common) as client:
            await client.query("/compact retain the original worker")
            committed = await response(client)
            boundaries = [f for f in committed if f.get("subtype") == "compact_boundary"]
            assert len(boundaries) == 1 and boundaries[0]["compact_metadata"]["persisted"]
            assert boundaries[0]["input_id"] == committed[-1]["input_id"] and boundaries[0]["session_id"] == session
            assert not committed[-1]["is_error"]

        opened, cancelled, late_click, late_allowed = (asyncio.Event() for _ in range(4))
        approvals = []

        async def approve(name, args, context):
            if name.lower() != "write":
                assert name.lower() in ("agent", "read")
                return {"behavior": "allow"}
            target = Path(args.get("file_path") or args["filePath"])
            assert args["content"] == receipt
            approvals.append((target.name, context["request_id"]))
            if target == stale_file:
                opened.set()
                try:
                    await asyncio.Future()
                except asyncio.CancelledError:
                    cancelled.set()
                await late_click.wait()
                late_allowed.set()
                return {"behavior": "allow"}
            assert target == fresh_file and late_allowed.is_set() and not stale_file.exists()
            return {"behavior": "allow"}

        async with CCRClient(**common, can_use_tool=approve) as client:
            await client.query("Resume tentative release")
            await asyncio.wait_for(opened.wait(), 12)
            await client.interrupt()
            await asyncio.wait_for(cancelled.wait(), 5)
            late_click.set()
            await asyncio.wait_for(late_allowed.wait(), 5)
            stopped = await response(client)
            assert stopped[-1]["is_error"] and stopped[-1]["session_id"] == session
            assert not stale_file.exists() and not fresh_file.exists()
        async with CCRClient(**common, can_use_tool=approve) as client:
            await client.query("Resume final release")
            final = (await response(client))[-1]
            assert not final["is_error"] and final["result"] == "Approved release saved", (final, failure)
            assert final["session_id"] == session
        assert not failure, failure
        assert summaries == ["interrupted", "committed"] and worker_resumes == ["stale.txt", "fresh.txt"]
        assert [name for name, _ in approvals] == worker_resumes and approvals[0][1] != approvals[1][1]
        assert not stale_file.exists() and fresh_file.read_bytes() == receipt.encode()
        process_ids = list(map(int, pids.read_text().splitlines()))
        assert len(set(process_ids)) == len(process_ids) == 5, process_ids
        return {
            "external_model_calls": 0,
            "python_version": platform.python_version(),
            "node_version": seed_response["node"],
            "platform": sys.platform,
            "seed_sdk": "typescript",
            "resume_sdk": "python",
            "cli_pids": process_ids,
            "session_id": session,
            "worker_id": agent_id,
            "summary_attempts": summaries,
            "cancelled_compaction_input_id": interrupted[-1]["input_id"],
            "persisted_compaction_input_id": boundaries[0]["input_id"],
            "worker_read_tool_use_id": read_id,
            "worker_resumes": worker_resumes,
            "approvals": approvals,
            "cancelled_callback_returned_allow": late_allowed.is_set(),
            "stale_file_absent": not stale_file.exists(),
            "final_file_sha256": hashlib.sha256(fresh_file.read_bytes()).hexdigest(),
        }
    finally:
        release_summary.set()
        if failure:
            print("Local provider check:", failure, file=sys.stderr)


if __name__ == "__main__":
    started_at = time.time_ns() // 1_000_000
    with tempfile.TemporaryDirectory(prefix="ccr-sdk-compact-worker-") as temporary, ExitStack() as cleanup:
        report = asyncio.run(asyncio.wait_for(run(Path(temporary), cleanup), 90))
    report["started_at_epoch_ms"] = started_at
    report["ended_at_epoch_ms"] = time.time_ns() // 1_000_000
    destination = ROOT / ".claude" / "evaluations" / f"sdk-compact-worker-{time.time_ns()}-{os.getpid()}.json"
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    print(destination)
