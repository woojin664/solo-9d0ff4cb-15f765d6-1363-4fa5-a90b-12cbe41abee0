"""Flask ops page for the log-compression sample.

Run locally:   python app.py
In container:  gunicorn --workers 1 --threads 8 app:app
"""

from __future__ import annotations

import atexit
import os

from flask import Flask, jsonify, render_template, request

from ops_controller import Config, OpsController, OpsError

APP_DIR = os.path.dirname(os.path.abspath(__file__))
app = Flask(__name__)

config = Config.from_env(os.environ.get("WORKER_SCRIPT", os.path.join(APP_DIR, "sample_worker.py")))
controller = OpsController(config)


@app.before_request
def _start_controller() -> None:
    # Starting lazily keeps `flask run` / gunicorn imports side-effect free.
    if app.config.get("START_OPS", True):
        controller.start()


@app.get("/")
def index():
    return render_template("index.html")


@app.get("/api/status")
def api_status():
    # The page polls once a second for dispositions and probe records.  By
    # default the response omits stack bodies (text_available stays true so the
    # UI knows a fetch is worthwhile); ?full=1 preserves the original payload
    # with complete stack texts.
    full = request.args.get("full", "").lower() in ("1", "true", "yes")
    response = jsonify(controller.status(include_stack_text=full))
    response.headers["Cache-Control"] = "no-store"
    return response


@app.get("/api/episodes/<int:episode_id>/stacks")
def api_episode_stacks(episode_id: int):
    raw_since = request.args.get("since", "0")
    try:
        since = int(raw_since)
        if since < 0:
            raise ValueError
    except ValueError:
        return jsonify({"ok": False, "error": "since 必须是非负整数"}), 400
    payload = controller.episode_stacks(episode_id, since=since)
    if payload is None:
        # The episode rolled out of the in-memory ring buffer; the page treats
        # this as "do not show anything" rather than an error.
        return jsonify({"ok": False, "error": "事件不存在或已滚出列表"}), 404
    response = jsonify({"ok": True, **payload})
    response.headers["Cache-Control"] = "no-store"
    return response


@app.post("/api/sample/mode")
def api_sample_mode():
    payload = request.get_json(silent=True) or {}
    try:
        result = controller.set_sample_mode(str(payload.get("mode", "")))
    except OpsError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 409
    return jsonify({"ok": True, "sample": result})


@app.post("/api/report-delay")
def api_report_delay():
    payload = request.get_json(silent=True) or {}
    try:
        seconds = float(payload.get("seconds", 0))
    except (TypeError, ValueError):
        return jsonify({"ok": False, "error": "seconds 必须是数字"}), 400
    try:
        value = controller.set_report_delay(seconds)
    except OpsError as exc:
        return jsonify({"ok": False, "error": str(exc)}), 400
    return jsonify({"ok": True, "report_delay": value})


@app.get("/healthz")
def healthz():
    return jsonify({"ok": True})


def _stop_controller() -> None:
    # The sample also exits on stdin EOF when this process dies, but a clean
    # shutdown should terminate it promptly.  atexit (not a SIGTERM handler)
    # keeps gunicorn's own graceful-shutdown handling intact.
    controller.stop()


atexit.register(_stop_controller)


if __name__ == "__main__":
    # The Flask reloader would fork a second controller and a second worker;
    # keep it off for this ops page.
    app.run(host="0.0.0.0", port=int(os.environ.get("PORT", "8000")), debug=False)
