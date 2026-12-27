#!/usr/bin/env python3
"""Limit-worker for dsh-dilabs.

This file is launched by Node with JSON on stdin. It never receives the cookie or
SSH password in argv, never prints those secrets, and writes one JSON object to
stdout. Optional third-party packages are only needed for the selected mode:
  execute_notebook -> requests, websocket-client
  run_vm_commands  -> paramiko (SSH直连，部分部署只返回内网地址)
  terminal_commands -> websocket-client（Dolphin 浏览器终端，经平台WebSocket网关执行真实 shell）
"""
from __future__ import annotations

import datetime
import json
import os
import shlex
import sys
import time
import traceback
import uuid
from http.cookies import SimpleCookie

MAX_CAPTURE = 120_000


class WorkerError(Exception):
    pass


def bounded(text: str, limit: int = MAX_CAPTURE) -> str:
    text = str(text or "")
    if len(text) <= limit:
        return text
    return text[:limit] + f"\n… [truncated {len(text) - limit} chars]"


def source_text(cell) -> str:
    source = cell.get("source", "")
    if isinstance(source, list):
        return "".join(str(x) for x in source)
    return str(source or "")


def execute_notebook(payload: dict) -> dict:
    try:
        import requests
        import websocket
    except ImportError as exc:
        raise WorkerError("缺少 Python 依赖 requests / websocket-client；请先 pip install requests websocket-client") from exc

    host = str(payload["host"]).rstrip("/")
    path = str(payload["path"])
    cookie = str(payload["cookie"])
    notebook = payload["notebook"]
    only = payload.get("onlyCells")
    only_set = {int(x) for x in only} if isinstance(only, list) else None
    timeout = max(5, int(payload.get("timeoutSec") or 120))
    ua = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/143 Safari/537.36 Edg/143"

    session = requests.Session()
    session.headers.update({"Cookie": cookie, "User-Agent": ua, "Accept": "application/json"})
    # Jupyter Server's cookie auth requires the double-submit token on POST.
    # A raw Cookie header does not populate requests' cookie jar, so read _xsrf explicitly.
    parsed_cookies = SimpleCookie()
    parsed_cookies.load(cookie)
    xsrf = parsed_cookies["_xsrf"].value if "_xsrf" in parsed_cookies else None
    if xsrf:
        session.headers.update({"X-XSRFToken": xsrf})
    try:
        resp = session.get(host + "/api/sessions", timeout=30)
    except requests.RequestException as exc:
        raise WorkerError(f"无法连接 Jupyter: {exc}") from exc
    if resp.status_code in (401, 403):
        raise WorkerError(f"Jupyter 会话认证失败 HTTP {resp.status_code}（Cookie 可能已过期）")
    if resp.status_code != 200:
        raise WorkerError(f"读取 Jupyter sessions 失败 HTTP {resp.status_code}: {bounded(resp.text, 200)}")
    try:
        sessions = resp.json()
        if isinstance(sessions, dict):
            sessions = sessions.get("data") or []
    except Exception as exc:
        raise WorkerError("Jupyter sessions 返回非 JSON") from exc

    match = next((x for x in sessions if x.get("path") == path and x.get("type") == "notebook"), None)
    if match is None:
        created = session.post(
            host + "/api/sessions",
            json={"path": path, "type": "notebook", "name": "", "kernel": {"name": "python3"}},
            timeout=30,
        )
        if created.status_code in (401, 403):
            raise WorkerError(f"新建 Jupyter 会话认证失败 HTTP {created.status_code}")
        if created.status_code not in (200, 201):
            raise WorkerError(f"新建 Jupyter 会话失败 HTTP {created.status_code}: {bounded(created.text, 200)}")
        match = created.json()
    session_id = match["id"]
    kernel_id = (match.get("kernel") or {}).get("id")
    if not kernel_id:
        raise WorkerError("Jupyter 会话没有 kernel id")
    scheme_host = host if host.startswith(("ws://", "wss://")) else host.replace("https://", "wss://").replace("http://", "ws://")
    ws_url = f"{scheme_host}/api/kernels/{kernel_id}/channels?session_id={session_id}"
    origin = host.replace("wss://", "https://").replace("ws://", "http://")

    ws = None
    for attempt in range(15):
        try:
            ws = websocket.create_connection(
                ws_url,
                header=[
                    "Cookie: " + cookie,
                    "Origin: " + origin,
                    "User-Agent: " + ua,
                ],
                suppress_origin=True,
                timeout=30,
            )
            break
        except Exception as exc:
            if attempt == 14:
                raise WorkerError(f"连接 Jupyter WebSocket 失败: {bounded(str(exc), 300)}") from exc
            time.sleep(1)

    def send(msg_type: str, content: dict) -> str:
        msg_id = uuid.uuid4().hex
        message = {
            "header": {
                "msg_id": msg_id,
                "username": "dsh-dilabs",
                "session": session_id,
                "date": datetime.datetime.now(datetime.timezone.utc).isoformat(),
                "msg_type": msg_type,
                "version": "5.3",
            },
            "parent_header": {},
            "metadata": {},
            "content": content,
            "channel": "shell",
            "buffers": [],
        }
        ws.send(json.dumps(message))
        return msg_id

    def recv():
        raw = ws.recv()
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", "replace")
        return json.loads(raw)

    try:
        # Confirm a live kernel rather than relying on a fixed sleep.
        info_id = send("kernel_info_request", {})
        ws.settimeout(30)
        deadline = time.monotonic() + 45
        got_reply = False
        while time.monotonic() < deadline and not got_reply:
            msg = recv()
            mtype = msg.get("msg_type") or (msg.get("header") or {}).get("msg_type")
            parent = (msg.get("parent_header") or {}).get("msg_id")
            if parent == info_id and mtype == "kernel_info_reply":
                got_reply = True
        if not got_reply:
            raise WorkerError("等待 Jupyter kernel 就绪超时")
        # Drain stale iopub status messages before the first execution.
        ws.settimeout(0.15)
        while True:
            try:
                recv()
            except Exception:
                break

        code_cells = []
        for index, cell in enumerate(notebook.get("cells", [])):
            if cell.get("cell_type") != "code" or cell.get("isSaq"):
                continue
            src = source_text(cell)
            if not src.strip():
                continue
            code_cells.append((index, src))

        executed = []
        for index, src in code_cells:
            if only_set is not None and index not in only_set:
                continue
            ws.settimeout(timeout + 10)
            mid = send(
                "execute_request",
                {
                    "code": src,
                    "silent": False,
                    "store_history": True,
                    "user_expressions": {},
                    "allow_stdin": False,
                    "stop_on_error": False,
                },
            )
            outputs = []
            count = None
            failed = False
            replied = False
            idle = False
            end = time.monotonic() + timeout + 5
            while not (replied and idle):
                if time.monotonic() > end:
                    try:
                        send("interrupt_request", {})
                    except Exception:
                        pass
                    raise WorkerError(f"执行第 {index} 个代码单元超时（{timeout}s）")
                msg = recv()
                mtype = msg.get("msg_type") or (msg.get("header") or {}).get("msg_type")
                parent = (msg.get("parent_header") or {}).get("msg_id")
                if parent != mid:
                    continue
                content = msg.get("content") or {}
                if mtype == "status":
                    if content.get("execution_state") == "idle":
                        idle = True
                    continue
                channel = msg.get("channel")
                if channel == "iopub" or mtype in ("stream", "execute_result", "display_data", "error"):
                    if mtype == "stream":
                        outputs.append({"output_type": "stream", "name": content.get("name", "stdout"), "text": bounded(content.get("text", ""), 40_000)})
                    elif mtype == "execute_result":
                        outputs.append({"output_type": "execute_result", "execution_count": content.get("execution_count"), "data": content.get("data", {}), "metadata": content.get("metadata", {})})
                    elif mtype == "display_data":
                        outputs.append({"output_type": "display_data", "data": content.get("data", {}), "metadata": content.get("metadata", {})})
                    elif mtype == "error":
                        outputs.append({"output_type": "error", "ename": content.get("ename"), "evalue": content.get("evalue"), "traceback": [bounded(x, 12_000) for x in content.get("traceback", [])]})
                        failed = True
                if mtype == "execute_reply":
                    count = content.get("execution_count", count)
                    if content.get("status") == "error":
                        failed = True
                    replied = True
            cell = notebook["cells"][index]
            cell["execution_count"] = count or 0
            cell["outputs"] = outputs
            executed.append({"index": index, "failed": failed, "executionCount": count or 0})

        ws.close()
        counts = notebook_counts(notebook)
        return {"ok": True, "notebook": notebook, "counts": counts, "executed": executed}
    finally:
        if ws is not None:
            try:
                ws.close()
            except Exception:
                pass


def notebook_counts(notebook: dict) -> dict:
    total = failed = unexecuted = 0
    for cell in notebook.get("cells", []):
        if cell.get("cell_type") != "code" or cell.get("isSaq"):
            continue
        if not source_text(cell).strip():
            continue
        total += 1
        outputs = cell.get("outputs") or []
        has_error = any(o.get("output_type") == "error" for o in outputs if isinstance(o, dict)) or any(o.get("ename") == "Error" for o in outputs if isinstance(o, dict))
        # Some kernels omit the explicit error object on early failures. execution_count=0
        # plus an error-ish traceback is also treated as failed.
        plain = ""
        for out in outputs:
            if isinstance(out, dict):
                if out.get("output_type") == "error":
                    has_error = True
                if out.get("output_type") == "stream":
                    plain += str(out.get("text", ""))
        if has_error or "Traceback (most recent call last)" in plain:
            failed += 1
        elif not cell.get("execution_count"):
            unexecuted += 1
    return {
        "total_count": total,
        "failed_count": failed,
        "unexecute_count": unexecuted,
        "success_count": total - failed - unexecuted,
        "have_practice": False,
    }


def run_terminal_commands(payload: dict) -> dict:
    """Execute real shell commands through Dolphin's authenticated browser terminal.

    The gateway forwards this WebSocket to the lab's interactive bash. We wrap
    each command with unique, split-literal markers so terminal echo cannot be
    mistaken for real stdout. The actual remote exit status is captured too.
    """
    try:
        import websocket
    except ImportError as exc:
        raise WorkerError("缺少 Python 依赖 websocket-client；请先 pip install websocket-client") from exc

    import re
    import shlex
    import ssl
    import uuid

    ws_url = str(payload.get("wsUrl") or "")
    cookie = str(payload.get("cookie") or "")
    commands = payload.get("commands") or []
    if not ws_url.startswith(("wss://", "ws://")) or not cookie or not commands:
        raise WorkerError("终端 WebSocket 地址、Cookie 或命令列表不完整")
    origin = "https://" + ws_url.split("://", 1)[1].split("/", 1)[0]
    try:
        ws = websocket.create_connection(
            ws_url,
            header=[f"Cookie: {cookie}", f"Origin: {origin}", "User-Agent: Mozilla/5.0"],
            timeout=20,
            sslopt={"cert_reqs": ssl.CERT_REQUIRED} if ws_url.startswith("wss://") else None,
        )
    except Exception as exc:
        raise WorkerError(f"浏览器终端 WebSocket 连接失败: {bounded(str(exc), 500)}") from exc
    ws.settimeout(0.25)
    results = []
    ansi_re = re.compile(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07]*(?:\x07|\x1b\\)|[@-Z\\-_])")

    def receive_into(buffer: bytearray, deadline: float, until: str = "") -> bytes:
        while time.monotonic() < deadline:
            if until and until.encode("utf-8") in buffer:
                break
            try:
                opcode, data = ws.recv_data()
            except websocket.WebSocketTimeoutException:
                continue
            except Exception as exc:
                raise WorkerError(f"浏览器终端连接中断: {bounded(str(exc), 300)}") from exc
            if opcode == websocket.ABNF.OPCODE_CLOSE:
                break
            if isinstance(data, bytes):
                buffer.extend(data)
            elif isinstance(data, str):
                buffer.extend(data.encode("utf-8"))
        return bytes(buffer)

    try:
        # Drain the banner/login prompt; it is not command stdout.
        receive_into(bytearray(), time.monotonic() + 0.6)
        for i, step in enumerate(commands):
            timeout = max(5, min(600, int(step.get("timeoutSec") or 60)))
            command = str(step.get("command") or "")
            tag = uuid.uuid4().hex[:12]
            begin = f"__DILABS_BEGIN_{tag}__"
            end_prefix = f"__DILABS_END_{tag}:"
            # The sent line contains these literals only as separate printf
            # arguments, so tty echo cannot contain the completed marker.
            begin_fmt = "%sBEGIN_" + tag + "__"
            end_fmt = "%sEND_" + tag + ":%s"
            wrapped = (
                f"printf '\\n{begin_fmt}\\n' '__DILABS_'; "
                f"timeout -k 5s {timeout}s bash -lc {shlex.quote(command)}; rc=$?; "
                f"printf '\\n{end_fmt}\\n' '__DILABS_' \"$rc\"\n"
            )
            started = time.monotonic()
            buf = bytearray()
            exit_status = -1
            timed_out = False
            stdout = ""
            stderr_text = ""
            try:
                ws.send_binary(wrapped.encode("utf-8"))
                deadline = started + timeout + 15
                receive_into(buf, deadline, begin)
                pos = bytes(buf).find(begin.encode("ascii"))
                if pos < 0:
                    raise WorkerError(f"终端未返回起始标记（{timeout}s 内）")
                output_at = pos + len(begin.encode("ascii"))
                # Keep reading after the executed BEGIN until the real END arrives.
                # (A single recv often contains output for fast commands; slow
                # commands such as `sleep` span many frames.)
                receive_into(buf, deadline, "\n" + end_prefix)
                text = ansi_re.sub("", bytes(buf)[output_at:].decode("utf-8", "replace"))
                marker_re = re.compile(re.escape("\n" + end_prefix) + r"(\d+)\r?\n")
                match = marker_re.search(text)
                if not match:
                    timed_out = time.monotonic() - started >= timeout
                    stderr_text = "未收到远程结束标记（可能连接提前关闭）"
                else:
                    stdout = text[:match.start()]
                    exit_status = int(match.group(1))
                    timed_out = exit_status == 124
                    # Drop the command echo up to its first newline. Real output begins after it.
                    if "\n" in stdout and not stdout.lstrip().startswith("\n"):
                        first, rest = stdout.split("\n", 1)
                        if "__DILABS_" in first or wrapped.strip().split(";")[0].strip() in first:
                            stdout = rest
                    stdout = stdout.replace("\r\n", "\n").replace("\r", "\n").strip("\n")
            except WorkerError as exc:
                stderr_text = str(exc)
            results.append({
                "index": i, "title": str(step.get("title") or f"步骤 {i + 1}"), "command": command,
                "exitStatus": exit_status, "stdout": bounded(stdout, 16000),
                "stderr": bounded(stderr_text, 4000), "seconds": round(time.monotonic() - started, 2),
                "timedOut": timed_out, "transport": "dolphin-terminal",
                # An interactive PTY receives both descriptors on one stream.
                "streamsMerged": True,
            })
    finally:
        try:
            ws.close()
        except Exception:
            pass
    return {"ok": True, "results": results}


def run_vm_commands(payload: dict) -> dict:
    try:
        import paramiko
    except ImportError as exc:
        raise WorkerError("缺少 Python 依赖 paramiko；请先 pip install paramiko") from exc

    host = str(payload["host"])
    port = int(payload.get("port") or 22)
    username = str(payload.get("username") or "")
    password = str(payload.get("password") or "")
    commands = payload.get("commands") or []
    if not host or not port or not username or not commands:
        raise WorkerError("SSH 连接信息或命令列表不完整")
    client = paramiko.SSHClient()
    client.set_missing_host_key_policy(paramiko.AutoAddPolicy())
    results = []
    try:
        client.connect(hostname=host, port=port, username=username, password=password, timeout=20, banner_timeout=20, auth_timeout=20, look_for_keys=False, allow_agent=False)
        transport = client.get_transport()
        if transport is not None:
            transport.set_keepalive(15)
        for i, step in enumerate(commands):
            timeout = max(5, min(600, int(step.get("timeoutSec") or 60)))
            command = str(step.get("command") or "")
            wrapped = f"timeout -k 5s {timeout}s bash -lc {shlex.quote(command)}"
            started = time.monotonic()
            try:
                stdin, stdout, stderr = client.exec_command(wrapped, timeout=timeout + 15, get_pty=False)
                out_chunks = []
                err_chunks = []
                # Read in bounded chunks while the remote timeout guards hangs.
                channel = stdout.channel
                out_chunks.append(stdout.read(MAX_CAPTURE))
                err_chunks.append(stderr.read(MAX_CAPTURE))
                exit_status = channel.recv_exit_status()
                out = b"".join(out_chunks).decode("utf-8", "replace")
                err = b"".join(err_chunks).decode("utf-8", "replace")
                results.append({
                    "index": i,
                    "title": str(step.get("title") or f"步骤 {i + 1}"),
                    "command": command,
                    "exitStatus": int(exit_status),
                    "stdout": bounded(out, 16_000),
                    "stderr": bounded(err, 16_000),
                    "seconds": round(time.monotonic() - started, 2),
                    "timedOut": int(exit_status) == 124,
                })
            except Exception as exc:
                results.append({
                    "index": i,
                    "title": str(step.get("title") or f"步骤 {i + 1}"),
                    "command": command,
                    "exitStatus": -1,
                    "stdout": "",
                    "stderr": bounded(str(exc), 2000),
                    "seconds": round(time.monotonic() - started, 2),
                    "timedOut": False,
                })
                # A transport failure means the remaining commands cannot run reliably.
                if client.get_transport() is None or not client.get_transport().is_active():
                    break
    except Exception as exc:
        raise WorkerError(f"SSH 执行失败: {bounded(str(exc), 500)}") from exc
    finally:
        try:
            client.close()
        except Exception:
            pass
    return {"ok": True, "results": results}


def self_test() -> dict:
    notebook = {"cells": [
        {"cell_type": "markdown", "source": ["hello"]},
        {"cell_type": "code", "source": ["print('ok')"], "outputs": [{"output_type": "stream", "name": "stdout", "text": "ok\n"}], "execution_count": 1},
        {"cell_type": "code", "source": ["1/0"], "outputs": [{"output_type": "error", "ename": "ZeroDivisionError", "evalue": "x", "traceback": []}], "execution_count": 2},
        {"cell_type": "code", "source": ["x = 1"], "outputs": [], "execution_count": None},
    ]}
    counts = notebook_counts(notebook)
    assert counts == {"total_count": 3, "failed_count": 1, "unexecute_count": 1, "success_count": 1, "have_practice": False}, counts
    return {"ok": True, "counts": counts}


def main() -> int:
    try:
        if sys.stdout.encoding and sys.stdout.encoding.lower() not in ("utf-8", "utf8"):
            sys.stdout.reconfigure(encoding="utf-8")
    except Exception:
        pass
    mode = sys.argv[1] if len(sys.argv) > 1 else ""
    try:
        if mode == "--self-test":
            result = self_test()
        else:
            payload = json.loads(sys.stdin.buffer.read().decode("utf-8-sig"))
            if mode == "execute_notebook":
                result = execute_notebook(payload)
            elif mode == "run_vm_commands":
                result = run_vm_commands(payload)
            elif mode == "terminal_commands":
                result = run_terminal_commands(payload)
            else:
                raise WorkerError(f"未知 worker 模式: {mode}")
        sys.stdout.write(json.dumps(result, ensure_ascii=False))
        sys.stdout.flush()
        return 0
    except WorkerError as exc:
        sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}, ensure_ascii=False))
        sys.stdout.flush()
        return 2
    except Exception as exc:
        sys.stderr.write(traceback.format_exc())
        sys.stdout.write(json.dumps({"ok": False, "error": bounded(str(exc), 1000)}, ensure_ascii=False))
        sys.stdout.flush()
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
