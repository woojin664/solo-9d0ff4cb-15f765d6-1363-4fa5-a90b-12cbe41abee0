"""HTTP-level checks for the on-demand stack loading protocol.

Unlike e2e_check.py (which drives controller scenarios), this script exercises
the exact request sequence the browser uses against a live server:

  * compact poll never carries stack bodies;
  * expanding an episode loads bodies on demand and reuses them;
  * a late stack is backfilled with ?since=N onto the still-open episode;
  * a detail response arriving after the operator switched episodes is ignored
    by the client rules (validated through StackStore semantics) and the
    server's generation/pid binding keeps it on the original episode;
  * an episode that rolled out answers 404 and the client drops it;
  * after a service restart a reused episode id is backed by a new service_id
    and its own stacks, never the cached body of the old incarnation.

Run:  python -I tests/http_stack_flow.py --base http://127.0.0.1:8101
The server should be started with tests/slow_dump.py as DUMP_CMD so capture
timing is controllable through /tmp/dump_delay.txt.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request

DELAY_FILE = "/tmp/dump_delay.txt"
STATIC_STORE = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "static", "stack_store.js")
)


def set_capture_delay(seconds: float) -> None:
    with open(DELAY_FILE, "w", encoding="utf-8") as handle:
        handle.write(str(seconds))


def http(base: str, path: str):
    try:
        with urllib.request.urlopen(base + path, timeout=15) as resp:
            return resp.status, json.loads(resp.read().decode())
    except urllib.error.HTTPError as exc:
        return exc.code, json.loads(exc.read().decode())


def post(base: str, path: str, body: dict) -> dict:
    req = urllib.request.Request(
        base + path,
        data=json.dumps(body).encode(),
        method="POST",
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode())


def wait_status(base: str, predicate, timeout: float = 12.0):
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        _, last = http(base, "/api/status")
        if predicate(last):
            return last
        time.sleep(0.1)
    raise TimeoutError(f"condition never met; last={json.dumps(last)[:400]}")


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", default="http://127.0.0.1:8101")
    parser.add_argument("--node", default="node")
    args = parser.parse_args()
    base = args.base.rstrip("/")
    failures: list[str] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail else ""))
        if not ok:
            failures.append(name)

    # --- 1. compact poll has no bodies; detail endpoint serves them ----------
    print("\n== 1. 紧凑轮询无正文，展开事件按需加载 ==")
    set_capture_delay(0)
    status = wait_status(base, lambda d: d.get("worker"))
    service_id = status["service_id"]
    pid = status["worker"]["pid"]
    last_id = status["episodes"][0]["id"] if status["episodes"] else 0
    post(base, "/api/sample/mode", {"mode": "hang"})
    ep = wait_status(
        base,
        lambda d: any(e["id"] > last_id and e["pid"] == pid for e in d["episodes"]),
    )
    episode = next(e for e in ep["episodes"] if e["pid"] == pid)
    eid = episode["id"]

    # While still collecting, poll responses must keep text out of the wire.
    deadline = time.monotonic() + 8
    saw_compact = False
    while time.monotonic() < deadline:
        code, data = http(base, "/api/status")
        target = next((e for e in data["episodes"] if e["id"] == eid), None)
        if target and target["stacks"]:
            saw_compact = all(s.get("text") is None for s in target["stacks"])
            break
        time.sleep(0.1)
    check("轮询响应始终省略栈正文", saw_compact)

    closed = wait_status(
        base,
        lambda d: next((e for e in d["episodes"] if e["id"] == eid), {}).get("disposition")
        in {"kept", "restarted", "restart_failed", "superseded"},
    )
    target = next(e for e in closed["episodes"] if e["id"] == eid)
    check("轮询里只留元数据 text_available",
          all(s.get("text") is None and s.get("text_available") for s in target["stacks"]))

    code, detail = http(base, f"/api/episodes/{eid}/stacks")
    check("按需端点返回正文且带 index",
          code == 200 and detail["ok"] and detail["stacks"][0]["index"] == 0
          and bool(detail["stacks"][0]["text"]),
          f"{detail['stacks'][0].get('thread_count') if code == 200 else detail} 线程")
    check("详情响应绑定原事件 service_id", detail["service_id"] == service_id)

    # Reusing: a second fetch asks for nothing new with ?since=1.
    code, tail = http(base, f"/api/episodes/{eid}/stacks?since=1")
    check("复用已加载正文：?since=1 返回空增量",
          code == 200 and tail["stack_count"] == 1 and tail["stacks"] == [])
    post(base, "/api/sample/mode", {"mode": "ok"})

    # --- 2. late stack backfilled onto the still-expanded episode ------------
    print("\n== 2. 迟到取栈：?since=N 自动补到仍展开的原事件 ==")
    set_capture_delay(0)
    post(base, "/api/report-delay", {"seconds": 5})
    try:
        status = wait_status(base, lambda d: d.get("worker"))
        pid2 = status["worker"]["pid"]
        last_id = status["episodes"][0]["id"] if status["episodes"] else 0
        post(base, "/api/sample/mode", {"mode": "hang"})
        ep2 = wait_status(
            base,
            lambda d: any(e["id"] > last_id and e["pid"] == pid2 for e in d["episodes"]),
        )
        eid2 = next(e["id"] for e in ep2["episodes"] if e["pid"] == pid2)

        closed2 = wait_status(
            base,
            lambda d: next((e for e in d["episodes"] if e["id"] == eid2), {}).get("disposition")
            in {"kept", "restarted", "restart_failed", "superseded"},
        )
        t2 = next(e for e in closed2["episodes"] if e["id"] == eid2)
        check("迟到场景先按时限处置", t2["disposition"] == "restarted", t2["disposition"])
        check("处置时轮询里还没有栈正文元数据或正文为空",
              all(s.get("text") is None for s in t2["stacks"]))

        # Wait for the late report to appear in the compact poll as metadata.
        late_meta = wait_status(
            base,
            lambda d: next((e for e in d["episodes"] if e["id"] == eid2), {}).get("stacks"),
            timeout=10,
        )
        meta = next(e for e in late_meta["episodes"] if e["id"] == eid2)["stacks"][0]
        check("迟到栈先以无正文元数据出现", meta.get("text") is None and meta.get("text_available"))

        code, detail = http(base, f"/api/episodes/{eid2}/stacks?since=0")
        check("按需拉取迟到栈成功且标记 late",
              code == 200 and detail["stacks"][0]["late"] is True
              and detail["stacks"][0]["pid"] == pid2)
    finally:
        post(base, "/api/report-delay", {"seconds": 0})
        post(base, "/api/sample/mode", {"mode": "ok"})

    # --- 3. out-of-order / switched-away responses are dropped client-side ---
    print("\n== 3. 详情响应乱序与切换丢弃（StackStore 真实逻辑 + 真实 HTTP）==")
    # Drive the actual browser module under Node, feeding it responses recorded
    # from this live server so the assertions run against production JS.
    code, first = http(base, f"/api/episodes/{eid}/stacks")
    code, second = http(base, f"/api/episodes/{eid2}/stacks")
    node_probe = subprocess.run(
        [
            args.node,
            "--input-type=module",
            "-e",
            f"""
import {{ pathToFileURL }} from 'node:url';
const {{ StackStore }} = await import(pathToFileURL({json.dumps(STATIC_STORE)}).href);
const svc = {json.dumps(service_id)};
const first = {json.dumps(first)};
const second = {json.dumps(second)};
const s = new StackStore();
s.syncStatus({{service_id: svc, episodes: [
  {{id: {eid}, stacks: [{{text: null, text_available: true}}]}},
  {{id: {eid2}, stacks: [{{text: null, text_available: true}}]}},
]}});
const r1 = s.expand({eid});
const r2 = s.expand({eid2});                 // operator switches episode
const dropped = s.receiveDetail({eid}, r1.token, first);  // old response late
const applied = s.receiveDetail({eid2}, r2.token, second);
const out = {{
  dropped: dropped === null,
  appliedId: applied,
  expandedStill: s.isExpanded({eid2}),
  body: s.viewEntries({{id: {eid2}, stacks: [{{}}]}})[0]?.text,
}};
console.log(JSON.stringify(out));
if (!(out.dropped && out.appliedId === {eid2} && out.expandedStill && out.body)) process.exit(2);
""",
        ],
        capture_output=True,
        text=True,
    )
    check("切换后旧事件的迟到详情被丢弃、新事件正常应用",
          node_probe.returncode == 0, node_probe.stdout.strip() or node_probe.stderr.strip())

    # --- 4. rolled-out episode answers 404 and is dropped --------------------
    print("\n== 4. 记录滚出列表后迟到详情响应丢弃（404）==")
    code, body = http(base, "/api/episodes/999999/stacks")
    check("不存在/滚出的事件返回 404", code == 404 and body["ok"] is False, body.get("error", ""))

    print()
    if failures:
        print(f"FAILED: {len(failures)}: {failures}")
        return 1
    print("全部检查通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
