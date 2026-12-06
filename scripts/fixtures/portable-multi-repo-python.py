"""Run one phase of the two-repository fixture through the public Python client."""

import asyncio
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))
from ccr_sdk import CCRClient


async def run_turn(options):
    cwd = Path(options["cwd"]).resolve()
    phase = options.get("phase")
    compacting = phase in {"spacers", "compact"}
    grant = not compacting and options["grantExtra"]
    directories = [Path(options["extraRoot"]).resolve()] if grant else []
    roots = [cwd, *directories]
    allowed_files = set() if compacting else {Path(filename).resolve() for filename in options["allowFiles"]}
    prompts = options["prompts"] if phase == "spacers" else [options["prompt"]]
    if not isinstance(prompts, list) or not prompts or not all(isinstance(p, str) and p for p in prompts):
        raise ValueError("Supply nonempty prompts for this phase.")
    if compacting and not options.get("resume"):
        raise ValueError("Compaction phases must resume the existing session.")
    approvals = []
    interrupting = phase == "interrupt"
    opened = asyncio.Event()
    cancelled_or_ended = asyncio.Event()
    release = asyncio.Event()
    returned = asyncio.Event()
    interrupt = {
        "request_id": None,
        "acknowledged": False,
        "callback_cancelled": False,
        "late_allow_returned": False,
    }

    async def approve(tool, inputs, context):
        filename = inputs.get("file_path") or inputs.get("filePath")
        path = (cwd / filename).resolve() if filename else None
        allowed = (
            tool.lower() in {"read", "edit", "write"}
            and path in allowed_files
            and any(path.is_relative_to(root) for root in roots)
        )
        request_id = context["request_id"]
        if interrupting and allowed and tool.lower() == "write":
            if opened.is_set():
                allowed = False
            else:
                interrupt["request_id"] = request_id
                opened.set()
                try:
                    await release.wait()
                except asyncio.CancelledError:
                    # Simulate a UI that still returns the user's old decision.
                    interrupt["callback_cancelled"] = True
                    cancelled_or_ended.set()
                    await release.wait()
                allowed = interrupt["acknowledged"]
                interrupt["late_allow_returned"] = allowed
                returned.set()
        decision = "allow" if allowed else "deny"
        approvals.append({"tool": tool, "file_path": str(path) if path else None,
                          "decision": decision, "request_id": request_id})
        return {"behavior": decision, **({"updatedInput": inputs} if allowed else {})}

    async def interrupt_pending(client):
        await asyncio.wait_for(opened.wait(), timeout=25)
        await asyncio.wait_for(client.interrupt(), timeout=15)
        interrupt["acknowledged"] = True
        try:
            await asyncio.wait_for(cancelled_or_ended.wait(), timeout=3)
        except asyncio.TimeoutError:
            # The CLI may acknowledge without withdrawing the prompt.
            pass
        release.set()
        await asyncio.wait_for(returned.wait(), timeout=5)

    async with CCRClient(
        cwd=str(cwd),
        env=options["env"],
        model=options.get("model"),
        max_turns=options.get("maxTurns", 12),
        tools=[] if compacting else ["Read", "Edit", "Write"],
        additional_directories=[str(directory) for directory in directories] or None,
        resume=options.get("resume"),
        can_use_tool=None if compacting else approve,
        **({"cli_executable": options["cliExecutable"]} if options.get("cliExecutable") else {}),
    ) as client:
        # The SDK owns this CLI process. The bridge PID is a different process.
        pid = client._process.pid
        spawned_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
        frames = []
        if compacting:
            # A native CLI can coalesce queued user inputs. Wait for each
            # spacer result before sending the next one in this process.
            for prompt in prompts:
                await client.query(prompt)
                async for frame in client.receive_response():
                    frames.append(frame)
        else:
            await client.query(prompts[0])
        if interrupting:
            async def collect_result():
                async for frame in client.receive_response():
                    frames.append(frame)
                    if frame["type"] == "result":
                        cancelled_or_ended.set()

            tasks = [asyncio.create_task(collect_result()), asyncio.create_task(interrupt_pending(client))]
            try:
                await asyncio.gather(*tasks)
            finally:
                release.set()
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        await client.finish()
        frames.extend([frame async for frame in client.receive_messages()])
    closed_at = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    results = [frame for frame in frames if frame["type"] == "result"]
    abnormal = next((frame for frame in frames if frame.get("subtype") == "abnormal_exit"), None)
    exit_code = client._process.returncode
    if len(results) != len(prompts) or (not interrupting and (abnormal or exit_code != 0)):
        raise RuntimeError("The Python client's CLI did not finish the requested turns.")
    if compacting:
        if any(f.get("session_id") != options["resume"] or f.get("is_error") is not False for f in results):
            raise RuntimeError("The compaction phase must finish each turn in the original session.")
        boundaries = [f for f in frames if f.get("type") == "system" and f.get("subtype") == "compact_boundary"]
        if phase == "compact":
            if (len(boundaries) != 1 or boundaries[0].get("session_id") != options["resume"]
                    or boundaries[0].get("compact_metadata", {}).get("trigger") != "manual"
                    or boundaries[0].get("compact_metadata", {}).get("persisted") is False):
                raise RuntimeError("Expected a manual compaction boundary in the original session.")
        elif boundaries:
            raise RuntimeError("Unexpected compaction while adding spacer turns.")
    result = results[-1]
    turn = {"session_id": result["session_id"], "pid": pid, "exit_code": exit_code,
            "process_spawned_at": spawned_at, "process_closed_at": closed_at,
            "frames": frames, "approvals": approvals}
    if interrupting:
        interrupt.update(exit_code=exit_code, result_subtype=result.get("subtype"),
                         result_is_error=result.get("is_error"), result_errors=result.get("errors"),
                         result_text=result.get("result"),
                         abnormal_exit=abnormal.get("message") if abnormal else None)
        turn["interrupt"] = interrupt
    return turn


if __name__ == "__main__":
    options = json.load(sys.stdin)
    timeout_ms = options.get("timeoutMs", 60000)
    if type(timeout_ms) not in (int, float) or not math.isfinite(timeout_ms) or timeout_ms <= 0:
        raise ValueError("timeoutMs must be a positive duration.")
    result = asyncio.run(asyncio.wait_for(run_turn(options), timeout=min(60, timeout_ms / 1000)))
    print(json.dumps(result))
