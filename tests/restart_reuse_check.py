"""Restart-reuse check: episode ids restart at 1 but stacks must not mix.

Run against a FRESHLY RESTARTED server (its episode ring is empty):

    python -I tests/restart_reuse_check.py --base http://127.0.0.1:8101 \
        --old-service-id 144833e288964e16bce83d183241bb77

It creates the new incarnation's episode #1, fetches that episode's stacks,
and drives the real browser StackStore to prove a body cached under the old
incarnation's episode #1 is discarded while the new one loads its own stack.
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.request

STATIC_STORE = os.path.abspath(
    os.path.join(os.path.dirname(__file__), "..", "static", "stack_store.js")
)


def http(base: str, path: str):
    with urllib.request.urlopen(base + path, timeout=15) as resp:
        return resp.status, json.loads(resp.read().decode())


def post(base: str, path: str, body: dict) -> dict:
    req = urllib.request.Request(
        base + path, method="POST",
        data=json.dumps(body).encode(),
        headers={"Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode())


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base", default="http://127.0.0.1:8101")
    ap.add_argument("--old-service-id", required=True)
    ap.add_argument("--node", default="node")
    args = ap.parse_args()
    base = args.base.rstrip("/")
    failures: list[str] = []

    def check(name: str, ok: bool, detail: str = "") -> None:
        print(f"[{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail else ""))
        if not ok:
            failures.append(name)

    deadline = time.monotonic() + 15
    status = None
    while time.monotonic() < deadline:
        _, status = http(base, "/api/status")
        if status.get("worker"):
            break
        time.sleep(0.2)
    new_service_id = status["service_id"]
    check("重启后 service_id 重新生成且与旧实例不同",
          new_service_id != args.old_service_id and len(new_service_id) == 32,
          f"{args.old_service_id[:8]} → {new_service_id[:8]}")
    check("重启后事件历史为空，事件号将从 1 重用", status["episodes"] == [])

    pid = status["worker"]["pid"]
    post(base, "/api/sample/mode", {"mode": "hang"})
    deadline = time.monotonic() + 12
    episode = None
    while time.monotonic() < deadline:
        _, data = http(base, "/api/status")
        if data["episodes"]:
            episode = data["episodes"][0]
            break
        time.sleep(0.1)
    check("新实例的第一条事件复用 id=1", episode is not None and episode["id"] == 1,
          f"id={episode['id'] if episode else None}")
    check("轮询里该事件没有栈正文", all(s.get("text") is None for s in episode["stacks"]))

    terminal = {"kept", "restarted", "restart_failed", "superseded"}
    deadline = time.monotonic() + 12
    while time.monotonic() < deadline:
        _, data = http(base, "/api/status")
        episode = next((e for e in data["episodes"] if e["id"] == 1), None)
        if episode and episode["disposition"] in terminal:
            break
        time.sleep(0.2)
    post(base, "/api/sample/mode", {"mode": "ok"})

    code, detail = http(base, "/api/episodes/1/stacks")
    check("新实例事件 #1 取到的是新进程自己的栈",
          code == 200 and detail["service_id"] == new_service_id
          and detail["stacks"][0]["pid"] == pid
          and f"Process {pid}:" in (detail["stacks"][0]["text"] or ""),
          f"pid={pid}")

    # Drive the production browser module: old incarnation had cached a body
    # for episode 1; after the restart the same id must show the new body.
    node_probe = subprocess.run(
        [
            args.node, "--input-type=module", "-e",
            f"""
import {{ pathToFileURL }} from 'node:url';
const {{ StackStore }} = await import(pathToFileURL({json.dumps(STATIC_STORE)}).href);
const OLD = {json.dumps(args.old_service_id)};
const NEW = {json.dumps(new_service_id)};
const freshDetail = {json.dumps(detail)};
const s = new StackStore();
// Old incarnation: operator had episode 1 expanded with its body cached.
s.syncStatus({{service_id: OLD, episodes: [{{id: 1, stacks: [{{text: null, text_available: true}}]}}]}});
const oldReq = s.expand(1);
s.receiveDetail(1, oldReq.token, {{service_id: OLD, episode_id: 1, stack_count: 1,
  stacks: [{{index: 0, text: "OLD-INCARNATION-BODY", pid: 1}}]}});
// Restart: same episode id, new service_id.
s.syncStatus({{service_id: NEW, episodes: [{{id: 1, stacks: [{{text: null, text_available: true}}]}}]}});
const reset = s.viewEntries({{id: 1, stacks: [{{}}]}});
const req = s.expand(1);
s.receiveDetail(1, req.token, freshDetail);
const now = s.viewEntries({{id: 1, stacks: [{{}}]}})[0];
const out = {{
  oldCacheEvicted: reset.length === 1 && reset[0].pending === true && reset[0].text === undefined,
  refetchedFromZero: req.since === 0,
  newBodyShown: typeof now.text === 'string' && now.text.includes("Process {pid}:"),
  oldBodyGone: now.text !== "OLD-INCARNATION-BODY",
}};
console.log(JSON.stringify(out));
if (!Object.values(out).every(Boolean)) process.exit(2);
""",
        ],
        capture_output=True, text=True,
    )
    check("前端在 service_id 变化后清空缓存并加载新事件自己的栈",
          node_probe.returncode == 0, node_probe.stdout.strip() or node_probe.stderr.strip())

    print()
    if failures:
        print(f"FAILED: {failures}")
        return 1
    print("全部检查通过")
    return 0


if __name__ == "__main__":
    sys.exit(main())
