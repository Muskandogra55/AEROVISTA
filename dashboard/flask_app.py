from pathlib import Path
import os
import sqlite3
from functools import lru_cache
from datetime import timedelta
import json
import time
from datetime import datetime, timezone
from urllib.request import Request, urlopen
from urllib.parse import urlencode

from dotenv import dotenv_values

import duckdb
import joblib
import pandas as pd

from flask import Flask, jsonify, request, render_template

# ============================================================
# AEROVISTA — FLASK BACKEND
# ============================================================

APP_DIR = Path(__file__).resolve().parent
ROOT_DIR = APP_DIR.parent
LIVE_HISTORY_DB = APP_DIR / "live_air_quality.db"
LIVE_STATION_MAPPING_FILE = APP_DIR / "live_station_mapping_candidates.json"

DATA_FILE = ROOT_DIR / "pm25_features_dataset.parquet"
COORD_FILE = ROOT_DIR / "final_station_coordinates.csv"

MODEL_FILE = (
    ROOT_DIR / "rebuild_v2" / "models" /
    "hist_gradient_boosting_v4_fulltrain.joblib"
)

CADENCE_FILE = (
    ROOT_DIR / "rebuild_v2" / "config" /
    "station_cadence_lookup.json"
)

METRICS_FILE = (
    ROOT_DIR / "rebuild_v2" / "reports" /
    "step96_complete_metrics.csv"
)

REPORT_FILE = (
    ROOT_DIR / "rebuild_v2" / "reports" /
    "step96_final_project_report.json"
)

FEATURES = [
    "PM2_5_Current",
    "Lag_1",
    "Lag_2",
    "Lag_3",
    "Cadence_Minutes",
    "Hour",
    "DayOfWeek",
    "Month",
]

app = Flask(__name__)
app.config["JSON_SORT_KEYS"] = False


# ============================================================
# CPCB LIVE DATA CACHE ? SEPARATE FROM HISTORICAL DATA
# ============================================================

CPCB_RESOURCE_ID = "3b01bcb8-0b14-4abf-b6f2-c1bfd384ba69"
CPCB_CACHE_SECONDS = 600
CPCB_CACHE = {
    "fetched_at_epoch": 0,
    "payload": None,
}


def fetch_cpcb_pm25():
    """Fetch and cache official CPCB PM2.5 station readings."""

    now = time.time()
    cached_payload = CPCB_CACHE["payload"]

    if (
        cached_payload is not None
        and now - CPCB_CACHE["fetched_at_epoch"] < CPCB_CACHE_SECONDS
    ):
        return cached_payload

    api_key = os.getenv("DATA_GOV_IN_API_KEY")
    if not api_key:
        env_values = dotenv_values(APP_DIR / ".env")
        api_key = env_values.get("DATA_GOV_IN_API_KEY")

    if not api_key:
        raise RuntimeError("CPCB API credentials are not configured.")

    base_url = (
        f"https://api.data.gov.in/resource/{CPCB_RESOURCE_ID}"
    )

    all_records = []
    total_records = None
    page_size = 1000

    for offset in range(0, 10000, page_size):
        params = urlencode({
            "api-key": api_key,
            "format": "json",
            "limit": page_size,
            "offset": offset,
        })

        req = Request(
            f"{base_url}?{params}",
            headers={
                "User-Agent": "AEROVISTA-AirQualityDashboard/1.0"
            },
        )

        with urlopen(req, timeout=45) as response:
            page = json.loads(response.read().decode("utf-8"))

        if total_records is None:
            total_records = int(page.get("total", 0))

        page_records = page.get("records", [])
        all_records.extend(page_records)

        if not page_records or len(all_records) >= total_records:
            break

    if total_records is None or len(all_records) < total_records:
        raise RuntimeError("CPCB data pagination was incomplete.")

    # Keep only PM2.5 pollutant records.
    pm25_records = []

    for record in all_records:
        pollutant = str(
            record.get("pollutant_id", "")
        ).strip().upper().replace("_", "").replace(".", "")

        if pollutant != "PM25":
            continue

        try:
            average = float(record.get("avg_value"))
        except (TypeError, ValueError):
            continue

        item = {
            "state": str(record.get("state") or "").strip(),
            "city": str(record.get("city") or "").strip(),
            "station": str(record.get("station") or "").strip(),
            "pollutant": "PM2.5",
            "avg_value": average,
            "min_value": record.get("min_value"),
            "max_value": record.get("max_value"),
            "last_update": record.get("last_update"),
            "latitude": record.get("latitude"),
            "longitude": record.get("longitude"),
        }

        if not item["station"]:
            continue

        pm25_records.append(item)

    # Keep the newest available record for each station identity.
    latest_by_station = {}

    def update_sort_key(value):
        try:
            return datetime.strptime(
                str(value), "%d-%m-%Y %H:%M:%S"
            )
        except (TypeError, ValueError):
            return datetime.min

    for item in pm25_records:
        station_key = (
            item["state"].casefold(),
            item["city"].casefold(),
            item["station"].casefold(),
        )

        previous = latest_by_station.get(station_key)

        if (
            previous is None
            or update_sort_key(item["last_update"])
            >= update_sort_key(previous["last_update"])
        ):
            latest_by_station[station_key] = item

    latest_records = sorted(
        latest_by_station.values(),
        key=lambda item: (
            item["state"].casefold(),
            item["city"].casefold(),
            item["station"].casefold(),
        ),
    )

    fetched_at = datetime.now(timezone.utc).isoformat(
        timespec="seconds"
    )

    update_times = [
        update_sort_key(item["last_update"])
        for item in latest_records
    ]
    valid_update_times = [
        value for value in update_times if value != datetime.min
    ]

    latest_source_update = (
        max(valid_update_times).strftime("%d-%m-%Y %H:%M:%S")
        if valid_update_times else None
    )

    payload = {
        "status": "ok",
        "source": "data.gov.in – CPCB",
        "data_type": "CPCB pollutant-level PM2.5 readings",
        "unit": "µg/m³",
        "api_total_records": total_records,
        "pm25_records_received": len(pm25_records),
        "station_count": len(latest_records),
        "fetched_at": fetched_at,
        "latest_source_update": latest_source_update,
        "cache_seconds": CPCB_CACHE_SECONDS,
        "records": latest_records,
    }

    CPCB_CACHE["fetched_at_epoch"] = now
    CPCB_CACHE["payload"] = payload

    return payload


# ============================================================
# FILE VALIDATION
# ============================================================

REQUIRED_FILES = [
    DATA_FILE,
    COORD_FILE,
    MODEL_FILE,
    CADENCE_FILE,
    METRICS_FILE,
    REPORT_FILE,
]

for file in REQUIRED_FILES:
    if not file.is_file():
        raise FileNotFoundError(
            f"Required AEROVISTA file is missing: {file}"
        )


def sql_path(path):
    """Return a safely quoted path for DuckDB SQL."""
    return str(path).replace("\\", "/").replace("'", "''")


DATA_SQL = f"read_parquet('{sql_path(DATA_FILE)}')"
COORD_SQL = f"read_csv_auto('{sql_path(COORD_FILE)}')"


# ============================================================
# DATABASE CONNECTION
# ============================================================

def connect_db():
    return duckdb.connect(database=":memory:")


# ============================================================
# MODEL AND CADENCE LOADING
# ============================================================

@lru_cache(maxsize=1)
def get_model():
    model = joblib.load(MODEL_FILE)

    if isinstance(model, dict):
        model = model.get("model")

    if model is None:
        raise RuntimeError("Model object was not found.")

    actual_features = list(
        getattr(model, "feature_names_in_", [])
    )

    if actual_features != FEATURES:
        raise RuntimeError(
            "Model feature mismatch. "
            f"Expected {FEATURES}, received {actual_features}"
        )

    return model


@lru_cache(maxsize=1)
def get_cadence():
    with open(CADENCE_FILE, "r", encoding="utf-8") as file:
        artifact = json.load(file)

    if artifact.get("station_count") != 464:
        raise RuntimeError("Unexpected station cadence count.")

    if artifact.get("conflict_count") != 0:
        raise RuntimeError("Cadence conflicts detected.")

    mapping = artifact.get("mapping", {})

    if len(mapping) != 464:
        raise RuntimeError("Cadence mapping validation failed.")

    return {
        str(station).strip().upper(): int(minutes)
        for station, minutes in mapping.items()
    }


# ============================================================
# COMMON HELPERS
# ============================================================

def clean_records(frame):
    """Convert pandas records into JSON-safe values."""
    return json.loads(
        frame.to_json(orient="records", date_format="iso")
    )


def error_response(message, status=400):
    return jsonify({"error": message}), status


def station_metadata():
    """Load the small station metadata file."""
    frame = pd.read_csv(COORD_FILE)

    frame["Station_ID"] = (
        frame["Station_ID"].astype(str).str.strip().str.upper()
    )

    return frame.drop_duplicates("Station_ID")


# ============================================================
# HOME PAGE
# ============================================================

@app.route("/")
def home():
    return render_template("index.html")


@app.route("/stations")
def stations_page():
    return render_template("stations.html")


@app.route("/compare")
def compare_page():
    return render_template("compare.html")


@app.route("/forecast")
def forecast_page():
    return render_template("forecast.html")


@app.route("/performance")
def performance_page():
    return render_template("performance.html")


@app.route("/health")
def health():
    return jsonify({
        "status": "ok",
        "application": "AEROVISTA",
        "backend": "Flask",
        "dataset_available": DATA_FILE.is_file(),
        "model_available": MODEL_FILE.is_file(),
    })


@app.route("/api/live-air-quality")
def api_live_air_quality():
    """Independent CPCB PM2.5 feed; historical APIs remain unchanged."""

    try:
        return jsonify(fetch_cpcb_pm25())
    except Exception:
        # Do not expose credentials or request URLs in browser responses.
        return jsonify({
            "status": "error",
            "message": (
                "The CPCB feed is temporarily unavailable. "
                "Historical AEROVISTA data is unaffected."
            ),
        }), 502



# ============================================================


@app.route("/api/live-history")
def api_live_history():
    """Return chronological CPCB history for one live station."""

    state = request.args.get("state", "").strip()
    city = request.args.get("city", "").strip()
    station = request.args.get("station", "").strip()

    if not state or not city or not station:
        return jsonify({
            "status": "error",
            "message": "State, city and station are required."
        }), 400

    try:
        limit = int(request.args.get("limit", "168"))
    except ValueError:
        return jsonify({
            "status": "error",
            "message": "Limit must be an integer."
        }), 400

    limit = max(1, min(limit, 500))

    con = sqlite3.connect(LIVE_HISTORY_DB)
    con.row_factory = sqlite3.Row

    try:
        rows = con.execute("""
            SELECT state, city, station, source_time,
                   avg_value, min_value, max_value,
                   latitude, longitude
            FROM live_pm25_history
            WHERE state_key = ?
              AND city_key = ?
              AND station_key = ?
            ORDER BY source_time DESC
            LIMIT ?
        """, (
            state.casefold(),
            city.casefold(),
            station.casefold(),
            limit
        )).fetchall()

        records = [dict(row) for row in reversed(rows)]

        if not records:
            return jsonify({
                "status": "not_found",
                "message": "No stored history found for this station.",
                "records": []
            }), 404

        return jsonify({
            "status": "ok",
            "source": "CPCB data.gov.in",
            "data_type": "Stored CPCB PM2.5 observations",
            "unit": "µg/m³",
            "station": {
                "state": state,
                "city": city,
                "name": station
            },
            "records_returned": len(records),
            "records": records
        })

    finally:
        con.close()



@app.route("/api/station-live-history/<station_id>")
def api_station_live_history(station_id):
    """Return CPCB history using a historical station's candidate mapping."""

    try:
        mapping_data = json.loads(
            LIVE_STATION_MAPPING_FILE.read_text(encoding="utf-8")
        )
    except Exception:
        return jsonify({
            "status": "error",
            "message": "Station mapping data is unavailable."
        }), 503

    matches = [
        item for item in mapping_data.get("records", [])
        if str(item.get("historical_station_id", "")).casefold()
        == station_id.strip().casefold()
    ]

    if not matches:
        return jsonify({
            "status": "not_found",
            "message": "No CPCB candidate mapping exists for this station."
        }), 404

    if len(matches) != 1:
        return jsonify({
            "status": "ambiguous",
            "message": "More than one candidate mapping exists."
        }), 409

    candidate = matches[0]

    con = sqlite3.connect(LIVE_HISTORY_DB)
    con.row_factory = sqlite3.Row

    try:
        rows = con.execute("""
            SELECT state, city, station, source_time,
                   avg_value, min_value, max_value,
                   latitude, longitude
            FROM live_pm25_history
            WHERE state_key = ?
              AND city_key = ?
              AND station_key = ?
            ORDER BY source_time DESC
            LIMIT 168
        """, (
            str(candidate["state"]).casefold(),
            str(candidate["city"]).casefold(),
            str(candidate["live_station"]).casefold()
        )).fetchall()

        records = [dict(row) for row in reversed(rows)]

        return jsonify({
            "status": "ok" if records else "not_found",
            "source": "CPCB data.gov.in",
            "data_type": "Stored CPCB PM2.5 observations",
            "unit": "µg/m³",
            "historical_station_id": station_id,
            "candidate_station": candidate["live_station"],
            "identity_status": candidate.get(
                "identity_status",
                "candidate_not_independently_verified"
            ),
            "match_method": candidate.get("match_method"),
            "records_returned": len(records),
            "records": records
        })

    finally:
        con.close()



# NATIONAL OVERVIEW API
# ============================================================

@app.route("/api/overview")
def api_overview():
    con = connect_db()

    try:
        stats = con.execute(f"""
            SELECT
                COUNT(*) AS records,
                COUNT(DISTINCT Station_ID) AS stations,
                COUNT(DISTINCT State) AS states,
                ROUND(AVG(PM2_5_Current), 2) AS mean_pm25,
                MIN(Timestamp) AS first_timestamp,
                MAX(Timestamp) AS latest_timestamp
            FROM {DATA_SQL}
            WHERE PM2_5_Current IS NOT NULL
        """).fetchdf()

        map_data = con.execute(f"""
            WITH station_air AS (
                SELECT
                    UPPER(TRIM(Station_ID)) AS station_id,
                    ROUND(AVG(PM2_5_Current), 2) AS mean_pm25,
                    MAX(Timestamp) AS latest_timestamp
                FROM {DATA_SQL}
                GROUP BY 1
            )
            SELECT
                a.station_id AS station_id,
                c.City AS city,
                c.Correct_State AS state,
                c.Latitude AS latitude,
                c.Longitude AS longitude,
                a.mean_pm25 AS pm25,
                a.latest_timestamp AS latest_timestamp
            FROM station_air a
            INNER JOIN {COORD_SQL} c
                ON a.station_id = UPPER(TRIM(c.Station_ID))
            WHERE
                c.Latitude IS NOT NULL
                AND c.Longitude IS NOT NULL
                AND c.Latitude BETWEEN -90 AND 90
                AND c.Longitude BETWEEN -180 AND 180
        """).fetchdf()

        return jsonify({
            "summary": clean_records(stats)[0],
            "map_stations": clean_records(map_data),
            "map_station_count": len(map_data),
            "data_type": "Historical dataset measurements",
        })

    finally:
        con.close()


# ============================================================
# STATION DIRECTORY API
# ============================================================

@app.route("/api/stations")
def api_stations():
    con = connect_db()

    try:
        result = con.execute(f"""
            WITH latest AS (
                SELECT
                    UPPER(TRIM(Station_ID)) AS station_id,
                    MAX(Timestamp) AS latest_timestamp
                FROM {DATA_SQL}
                GROUP BY 1
            )
            SELECT
                l.station_id,
                c.City AS city,
                c.Correct_State AS state,
                c.Latitude AS latitude,
                c.Longitude AS longitude,
                l.latest_timestamp
            FROM latest l
            LEFT JOIN {COORD_SQL} c
                ON l.station_id = UPPER(TRIM(c.Station_ID))
            ORDER BY state, city, station_id
        """).fetchdf()

        return jsonify({
            "stations": clean_records(result),
            "count": len(result),
        })

    finally:
        con.close()


# ============================================================
# INDIVIDUAL STATION HISTORY API
# ============================================================

@app.route("/api/station/<station_id>")
def api_station(station_id):
    station_id = station_id.strip().upper()

    if not station_id:
        return error_response("Station ID is required.")

    con = connect_db()

    try:
        result = con.execute(f"""
            SELECT
                Timestamp,
                Station_ID,
                State,
                PM2_5_Current,
                Lag_1,
                Lag_2,
                Lag_3
            FROM {DATA_SQL}
            WHERE UPPER(TRIM(Station_ID)) = ?
            ORDER BY Timestamp DESC
            LIMIT 500
        """, [station_id]).fetchdf()

        if result.empty:
            return error_response("Station not found.", 404)

        result = result.sort_values("Timestamp")

        summary = {
            "station_id": station_id,
            "records_returned": len(result),
            "mean_pm25": round(
                float(result["PM2_5_Current"].mean()), 2
            ),
            "maximum_pm25": round(
                float(result["PM2_5_Current"].max()), 2
            ),
        }

        return jsonify({
            "summary": summary,
            "history": clean_records(result),
        })

    finally:
        con.close()


# ============================================================
# CITY AND STATE COMPARISON API
# ============================================================

@app.route("/api/compare")
def api_compare():
    level = request.args.get("level", "city").lower()

    if level not in ("city", "state"):
        return error_response(
            "Level must be either city or state."
        )

    limit = request.args.get("limit", default=15, type=int)
    limit = max(1, min(limit or 15, 50))

    con = connect_db()

    try:
        if level == "city":
            grouping = "c.City"
            label = "city"
        else:
            grouping = "c.Correct_State"
            label = "state"

        query = f"""
            SELECT
                {grouping} AS name,
                ROUND(AVG(d.PM2_5_Current), 2) AS mean_pm25,
                COUNT(*) AS records,
                COUNT(DISTINCT d.Station_ID) AS stations
            FROM {DATA_SQL} d
            INNER JOIN {COORD_SQL} c
                ON UPPER(TRIM(d.Station_ID)) =
                   UPPER(TRIM(c.Station_ID))
            WHERE
                d.PM2_5_Current IS NOT NULL
                AND {grouping} IS NOT NULL
            GROUP BY 1
            ORDER BY mean_pm25 DESC
            LIMIT ?
        """

        result = con.execute(query, [limit]).fetchdf()

        return jsonify({
            "level": label,
            "results": clean_records(result),
        })

    finally:
        con.close()


# ============================================================
# ONE-HOUR MODEL PREDICTION API
# ============================================================

@app.route("/api/forecast/<station_id>")
def api_forecast(station_id):
    station_id = station_id.strip().upper()

    con = connect_db()

    try:
        latest = con.execute(f"""
            SELECT
                Timestamp,
                Station_ID,
                PM2_5_Current,
                Lag_1,
                Lag_2,
                Lag_3,
                Hour,
                DayOfWeek,
                Month
            FROM {DATA_SQL}
            WHERE UPPER(TRIM(Station_ID)) = ?
            ORDER BY Timestamp DESC
            LIMIT 1
        """, [station_id]).fetchdf()

        if latest.empty:
            return error_response("Station not found.", 404)

        row = latest.iloc[0]
        cadence_map = get_cadence()

        if station_id not in cadence_map:
            return error_response(
                "No verified cadence mapping for this station.",
                422,
            )

        cadence = cadence_map[station_id]

        if cadence not in (15, 60):
            return error_response(
                "Unsupported station sampling cadence.",
                422,
            )

        feature_values = {
            "PM2_5_Current": float(row["PM2_5_Current"]),
            "Lag_1": float(row["Lag_1"]),
            "Lag_2": float(row["Lag_2"]),
            "Lag_3": float(row["Lag_3"]),
            "Cadence_Minutes": int(cadence),
            "Hour": int(row["Hour"]),
            "DayOfWeek": int(row["DayOfWeek"]),
            "Month": int(row["Month"]),
        }

        features = pd.DataFrame(
            [[feature_values[name] for name in FEATURES]],
            columns=FEATURES,
        )

        if features.isna().any().any():
            return error_response(
                "Latest station record has missing model features.",
                422,
            )

        if not all(
            pd.api.types.is_numeric_dtype(features[column])
            for column in FEATURES
        ):
            return error_response(
                "Model features contain non-numeric values.",
                422,
            )

        model = get_model()
        prediction = float(model.predict(features)[0])

        if not pd.notna(prediction):
            return error_response(
                "Model returned an invalid prediction.", 500
            )

        latest_time = pd.Timestamp(row["Timestamp"])
        target_time = latest_time + timedelta(hours=1)

        return jsonify({
            "station_id": station_id,
            "prediction": round(prediction, 2),
            "unit": "µg/m³",
            "latest_observation": latest_time.isoformat(),
            "prediction_target_time": target_time.isoformat(),
            "forecast_horizon": "One hour",
            "cadence_minutes": cadence,
            "input_features": feature_values,
            "model": "HistGradientBoostingRegressor V4",
            "data_type": "Model prediction, not live sensor data",
            "negative_prediction_warning": prediction < 0,
        })

    finally:
        con.close()


# ============================================================

# ============================================================
# EXPERIMENTAL CPCB LIVE V4 FORECAST API
# ============================================================

@app.route("/api/live-experimental-forecast/<station_id>")
def api_live_experimental_forecast(station_id):
    station_id = station_id.strip().upper()

    # Load the conservative live-to-historical candidate mapping.
    try:
        with open(LIVE_STATION_MAPPING_FILE, "r", encoding="utf-8") as file:
            mapping_data = json.load(file)
    except Exception:
        return error_response("Live station mapping is unavailable.", 503)

    matches = [
        item for item in mapping_data.get("records", [])
        if str(item.get("historical_station_id", "")).strip().upper()
        == station_id
    ]

    if len(matches) == 0:
        return error_response("No live CPCB candidate mapping for this station.", 404)

    if len(matches) != 1:
        return error_response("Ambiguous live station mapping.", 409)

    candidate = matches[0]

    # Only hourly stations are supported by this experimental endpoint.
    try:
        cadence_map = get_cadence()
        cadence = cadence_map.get(station_id)
    except Exception:
        return error_response("Station cadence lookup is unavailable.", 503)

    if cadence != 60:
        return error_response("Experimental endpoint requires a verified 60-minute cadence.", 422)

    # Read actual CPCB observations. Historical Parquet is not used here.
    con = sqlite3.connect(LIVE_HISTORY_DB)
    con.row_factory = sqlite3.Row

    try:
        rows = con.execute("""
            SELECT source_time, avg_value
            FROM live_pm25_history
            WHERE LOWER(TRIM(state)) = LOWER(TRIM(?))
              AND LOWER(TRIM(city)) = LOWER(TRIM(?))
              AND LOWER(TRIM(station)) = LOWER(TRIM(?))
            ORDER BY source_time
        """, (
            candidate["state"],
            candidate["city"],
            candidate["live_station"],
        )).fetchall()
    except Exception:
        return error_response("Could not read CPCB station history.", 500)
    finally:
        con.close()

    def parse_source_time(value):
        for fmt in ("%Y-%m-%d %H:%M:%S", "%d-%m-%Y %H:%M:%S"):
            try:
                return datetime.strptime(value, fmt)
            except ValueError:
                continue
        return None

    readings = []

    for row in rows:
        timestamp = parse_source_time(row["source_time"])
        value = row["avg_value"]

        if timestamp is None or value is None:
            continue

        try:
            value = float(value)
        except (TypeError, ValueError):
            continue

        if pd.notna(value):
            readings.append((timestamp, value))

    readings.sort(key=lambda item: item[0])

    # Do not fabricate missing observations or fill gaps.
    if len(readings) < 4:
        return jsonify({
            "status": "insufficient_history",
            "station_id": station_id,
            "candidate_station": candidate["live_station"],
            "readings_available": len(readings),
            "readings_required": 4,
            "message": "Four actual hourly CPCB observations are required.",
            "identity_status": candidate.get(
                "identity_status", "candidate_not_independently_verified"
            ),
            "experimental": True,
        }), 409

    latest_four = readings[-4:]

    gaps = [
        (latest_four[i][0] - latest_four[i - 1][0]).total_seconds() / 60
        for i in range(1, 4)
    ]

    if gaps != [60, 60, 60]:
        gap_details = []

        for i, actual_gap in enumerate(gaps):
            if actual_gap != 60:
                previous_time = latest_four[i][0]
                next_time = latest_four[i + 1][0]

                gap_details.append({
                    "previous_observation": previous_time.isoformat(),
                    "next_observation": next_time.isoformat(),
                    "expected_gap_minutes": 60,
                    "actual_gap_minutes": actual_gap,
                    "missing_timestamp": (
                        previous_time + timedelta(hours=1)
                    ).isoformat() if actual_gap > 60 else None,
                })

        return jsonify({
            "status": "insufficient_history",
            "experimental": True,
            "prediction_generated": False,
            "station_id": station_id,
            "candidate_station": candidate["live_station"],
            "readings_available": len(readings),
            "readings_required": 4,
            "required_gaps_minutes": [60, 60, 60],
            "actual_gaps_minutes": gaps,
            "gap_details": gap_details,
            "message": (
                "Latest four observations are not consecutive hourly "
                "readings. No prediction was generated."
            ),
        }), 409

    current_time, current_value = latest_four[3]
    lag_1 = latest_four[2][1]
    lag_2 = latest_four[1][1]
    lag_3 = latest_four[0][1]

    feature_values = {
        "PM2_5_Current": current_value,
        "Lag_1": lag_1,
        "Lag_2": lag_2,
        "Lag_3": lag_3,
        "Cadence_Minutes": int(cadence),
        "Hour": current_time.hour,
        "DayOfWeek": current_time.weekday(),
        "Month": current_time.month,
    }

    try:
        features = pd.DataFrame(
            [[feature_values[name] for name in FEATURES]],
            columns=FEATURES,
        )

        model = get_model()
        prediction = float(model.predict(features)[0])

        if not pd.notna(prediction):
            return error_response("Model returned an invalid prediction.", 500)

    except Exception:
        return error_response("Experimental V4 prediction could not be generated.", 500)

    target_time = current_time + timedelta(hours=1)

    return jsonify({
        "status": "experimental_prediction",
        "experimental": True,
        "station_id": station_id,
        "candidate_station": candidate["live_station"],
        "identity_status": candidate.get(
            "identity_status", "candidate_not_independently_verified"
        ),
        "identity_warning": "Live and historical station identity has not been independently verified.",
        "prediction": round(prediction, 2),
        "unit": "µg/m³",
        "latest_live_observation": current_time.isoformat(),
        "prediction_target_time": target_time.isoformat(),
        "forecast_horizon": "One hour",
        "cadence_minutes": cadence,
        "input_features": feature_values,
        "model": "HistGradientBoostingRegressor V4",
        "data_source": "CPCB live SQLite observations",
        "validation_status": "Not independently validated on live data",
        "negative_prediction_warning": prediction < 0,
    })


# MODEL PERFORMANCE API
# ============================================================

@app.route("/api/performance")
def api_performance():
    metrics = pd.read_csv(METRICS_FILE)

    with open(REPORT_FILE, "r", encoding="utf-8") as file:
        report = json.load(file)

    return jsonify({
        "metrics": clean_records(metrics),
        "report": report,
    })


# ============================================================
# ERROR HANDLERS
# ============================================================

@app.errorhandler(404)
def not_found(error):
    return jsonify({"error": "Page or resource not found."}), 404


@app.errorhandler(500)
def internal_error(error):
    return jsonify({"error": "An internal server error occurred."}), 500


# ============================================================
# START SERVER
# ============================================================

if __name__ == "__main__":
    print("=" * 65)
    print("AEROVISTA — INDIA AIR QUALITY PLATFORM")
    print("=" * 65)
    print("Dataset:", DATA_FILE)
    print("Model:", MODEL_FILE)
    print("Starting Flask development server...")
    print("Address: http://127.0.0.1:5000")
    print("=" * 65)

    app.run(
        host="127.0.0.1",
        port=5000,
        debug=False,
        threaded=True,
    )
