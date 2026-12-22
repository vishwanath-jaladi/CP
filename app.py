"""Environmental Time Capsule - Flask + SQLite backend."""
import csv
import io
import os
import sqlite3
from contextlib import closing

from flask import Flask, Response, jsonify, render_template, request
from flask_cors import CORS

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DB_PATH = os.path.join(BASE_DIR, "capsule.db")
MAX_POINTS = 200
ONLINE_WINDOW_SECONDS = 10
RANGES = {"1h": "-1 hour", "24h": "-24 hours", "all": None}

app = Flask(__name__, static_folder="static", template_folder="templates")
CORS(app)


def connect():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with closing(connect()) as conn, conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS readings (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
                temperature REAL,
                humidity REAL,
                light INTEGER,
                sound INTEGER
            );
            CREATE TABLE IF NOT EXISTS capsules (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                label TEXT,
                note TEXT,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                temperature REAL,
                humidity REAL,
                light INTEGER,
                sound INTEGER
            );
            CREATE INDEX IF NOT EXISTS idx_readings_timestamp ON readings (timestamp);
            """
        )


def iso_utc(value):
    """SQLite CURRENT_TIMESTAMP is UTC 'YYYY-MM-DD HH:MM:SS'; make it ISO 8601."""
    return value.replace(" ", "T") + "Z" if value else None


def serialize(row, time_key):
    data = dict(row)
    data[time_key] = iso_utc(data.get(time_key))
    return data


def parse_reading(payload):
    """Validate and coerce an ESP32 payload; raises ValueError on bad input."""
    if not isinstance(payload, dict):
        raise ValueError("JSON object required")
    try:
        return (
            float(payload["temperature"]),
            float(payload["humidity"]),
            int(payload["light"]),
            int(payload["sound"]),
        )
    except KeyError as exc:
        raise ValueError(f"Missing field: {exc.args[0]}") from exc
    except (TypeError, ValueError) as exc:
        raise ValueError("Fields must be numeric") from exc


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/api/readings", methods=["POST"])
def add_reading():
    try:
        values = parse_reading(request.get_json(silent=True))
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    with closing(connect()) as conn, conn:
        cur = conn.execute(
            "INSERT INTO readings (temperature, humidity, light, sound) VALUES (?, ?, ?, ?)",
            values,
        )
    return jsonify({"id": cur.lastrowid, "status": "ok"}), 201


@app.route("/api/latest")
def latest():
    with closing(connect()) as conn:
        row = conn.execute(
            """SELECT *, (strftime('%s','now') - strftime('%s', timestamp)) AS age_seconds
               FROM readings ORDER BY id DESC LIMIT 1"""
        ).fetchone()
    if row is None:
        return jsonify(
            {"id": None, "timestamp": None, "temperature": None, "humidity": None,
             "light": None, "sound": None, "esp32_online": False}
        )
    data = serialize(row, "timestamp")
    data["esp32_online"] = data.pop("age_seconds") < ONLINE_WINDOW_SECONDS
    return jsonify(data)


@app.route("/api/history")
def history():
    rng = request.args.get("range", "1h")
    if rng not in RANGES:
        return jsonify({"error": "range must be 1h, 24h or all"}), 400
    query, params = "SELECT * FROM readings", ()
    if RANGES[rng]:
        query += " WHERE timestamp >= datetime('now', ?)"
        params = (RANGES[rng],)
    query += " ORDER BY id ASC"
    with closing(connect()) as conn:
        rows = conn.execute(query, params).fetchall()
    if len(rows) > MAX_POINTS:  # evenly downsample, always keep the newest point
        step = len(rows) / MAX_POINTS
        rows = [rows[int(i * step)] for i in range(MAX_POINTS - 1)] + [rows[-1]]
    return jsonify([serialize(r, "timestamp") for r in rows])


@app.route("/api/capsules", methods=["POST"])
def create_capsule():
    payload = request.get_json(silent=True) or {}
    label = str(payload.get("label") or "").strip()
    note = str(payload.get("note") or "").strip()
    if not label:
        return jsonify({"error": "A label is required"}), 400
    with closing(connect()) as conn, conn:
        current = conn.execute(
            "SELECT temperature, humidity, light, sound FROM readings ORDER BY id DESC LIMIT 1"
        ).fetchone()
        if current is None:
            return jsonify({"error": "No live readings yet - nothing to seal"}), 409
        cur = conn.execute(
            """INSERT INTO capsules (label, note, temperature, humidity, light, sound)
               VALUES (?, ?, ?, ?, ?, ?)""",
            (label, note, current["temperature"], current["humidity"],
             current["light"], current["sound"]),
        )
        row = conn.execute("SELECT * FROM capsules WHERE id = ?", (cur.lastrowid,)).fetchone()
    return jsonify(serialize(row, "created_at")), 201


@app.route("/api/capsules")
def list_capsules():
    with closing(connect()) as conn:
        rows = conn.execute("SELECT * FROM capsules ORDER BY id DESC").fetchall()
    return jsonify([serialize(r, "created_at") for r in rows])


@app.route("/api/export")
def export_csv():
    def generate():
        buf = io.StringIO()
        writer = csv.writer(buf)
        writer.writerow(["id", "timestamp", "temperature", "humidity", "light", "sound"])
        yield buf.getvalue()
        with closing(connect()) as conn:
            for r in conn.execute(
                "SELECT id, timestamp, temperature, humidity, light, sound FROM readings ORDER BY id"
            ):
                buf.seek(0)
                buf.truncate(0)
                writer.writerow(tuple(r))
                yield buf.getvalue()

    return Response(
        generate(),
        mimetype="text/csv",
        headers={"Content-Disposition": "attachment; filename=environment_log.csv"},
    )


init_db()

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000, debug=False)