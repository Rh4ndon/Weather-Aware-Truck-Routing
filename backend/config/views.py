import json
import logging
import math
import requests
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt

logger = logging.getLogger(__name__)

SEVERITY_RANK = {
    "Low": 1,
    "Moderate": 2,
    "High": 3,
    "Severe": 4,
    "No Travel": 5,
}
WEATHER_LOCATIONS_PER_REQUEST = 50

class ForecastDataError(ValueError):
    """Raised when a checkpoint has no usable forecast for its ETA."""

def haversine_miles(lat1, lon1, lat2, lon2):
    """Calculates distance in miles between two [lat, lng] coordinates."""
    R = 3958.8  # Earth radius in miles
    phi1, phi2 = math.radians(lat1), math.radians(lat2)
    dphi = math.radians(lat2 - lat1)
    dlambda = math.radians(lon2 - lon1)
    a = math.sin(dphi / 2)**2 + math.cos(phi1) * math.cos(phi2) * math.sin(dlambda / 2)**2
    return 2 * R * math.atan2(math.sqrt(a), math.sqrt(1 - a))

def estimate_elapsed_seconds(time_profile, distance_miles, total_miles, total_duration_sec):
    """Interpolate arrival time from router step durations when available."""
    if not isinstance(time_profile, list) or len(time_profile) < 2:
        return (distance_miles / total_miles) * total_duration_sec if total_miles else 0.0

    previous = time_profile[0]
    for current in time_profile[1:]:
        previous_distance = float(previous.get("distance_miles", 0))
        current_distance = float(current.get("distance_miles", 0))
        if distance_miles <= current_distance and current_distance > previous_distance:
            fraction = (distance_miles - previous_distance) / (current_distance - previous_distance)
            previous_time = float(previous.get("elapsed_sec", 0))
            current_time = float(current.get("elapsed_sec", 0))
            return previous_time + fraction * (current_time - previous_time)
        previous = current

    return min(float(time_profile[-1].get("elapsed_sec", total_duration_sec)), total_duration_sec)


def build_checkpoints(coords, total_duration_sec, interval_miles=25, time_profile=None):
    """
    Slices route coordinates into checkpoints every 10, 25, or 50 miles.
    Returns list of dicts with lat, lng, segment_miles, and ETA offset.
    """
    if not coords:
        return []

    # Calculate total distance first
    total_miles = sum(
        haversine_miles(coords[i][0], coords[i][1], coords[i+1][0], coords[i+1][1])
        for i in range(len(coords) - 1)
    )
    if total_miles == 0:
        return [{"lat": coords[0][0], "lng": coords[0][1], "segment_miles": 0, "elapsed_sec": 0}]

    checkpoints = []
    accumulated_miles = 0.0
    since_last_cp = 0.0

    # Always include Origin
    checkpoints.append({
        "lat": coords[0][0],
        "lng": coords[0][1],
        "segment_miles": 0.0,
        "elapsed_sec": 0.0,
    })

    for i in range(len(coords) - 1):
        lat1, lng1 = coords[i]
        lat2, lng2 = coords[i + 1]
        step_miles = haversine_miles(lat1, lng1, lat2, lng2)
        accumulated_miles += step_miles
        since_last_cp += step_miles

        if since_last_cp >= interval_miles:
            elapsed = estimate_elapsed_seconds(
                time_profile, accumulated_miles, total_miles, total_duration_sec
            )
            checkpoints.append({
                "lat": lat2,
                "lng": lng2,
                "segment_miles": round(since_last_cp, 2),
                "elapsed_sec": elapsed,
            })
            since_last_cp = 0.0

    # Always include Destination with remaining miles
    if since_last_cp > 0 or len(checkpoints) == 1:
        checkpoints.append({
            "lat": coords[-1][0],
            "lng": coords[-1][1],
            "segment_miles": round(since_last_cp, 2),
            "elapsed_sec": total_duration_sec,
        })

    return checkpoints

def evaluate_risk(wind_mph, rain_in, snow_in, load_lbs, weather_code=None):
    """Apply the weather thresholds and load overrides from the safety rules."""
    # Wind Risk
    if wind_mph >= 55:
        wind_risk = "No Travel"
    elif wind_mph >= 45:
        wind_risk = "No Travel" if load_lbs > 30000 else "Severe"
    elif wind_mph >= 35:
        wind_risk = "Severe" if load_lbs > 40000 else "High"
    elif wind_mph >= 25:
        wind_risk = "Moderate"
    else:
        wind_risk = "Low"

    # Rain Risk
    if rain_in > 1.00:
        rain_risk = "No Travel"
    elif rain_in >= 0.50:
        rain_risk = "Severe"
    elif rain_in >= 0.25:
        rain_risk = "High"
    elif rain_in >= 0.10:
        rain_risk = "Moderate"
    else:
        rain_risk = "Low"

    # Snow Risk
    if snow_in > 3.0:
        snow_risk = "No Travel"
    elif snow_in >= 2.0:
        snow_risk = "Severe"
    elif snow_in >= 1.0:
        snow_risk = "High"
    elif snow_in >= 0.5:
        snow_risk = "Moderate"
    else:
        snow_risk = "Low"

    # Freezing drizzle/rain can glaze roads even when hourly liquid totals are
    # small, so precipitation amount alone is not a safe measure for these codes.
    if weather_code in (56, 57, 66, 67):
        rain_risk = "No Travel"

    return max([wind_risk, rain_risk, snow_risk], key=lambda r: SEVERITY_RANK[r])

def fetch_batch_48h_weather(checkpoints, departure_dt):
    """Fetch one UTC-aligned, 48-hour forecast window for all checkpoints."""
    lats = ",".join(str(round(cp["lat"], 4)) for cp in checkpoints)
    lngs = ",".join(str(round(cp["lng"], 4)) for cp in checkpoints)

    base_url = "https://api.open-meteo.com/v1/forecast"
    start_hour = departure_dt.astimezone(timezone.utc).replace(
        minute=0, second=0, microsecond=0
    )
    end_time = (departure_dt + timedelta(hours=48)).astimezone(timezone.utc)
    end_hour = end_time.replace(minute=0, second=0, microsecond=0)
    if end_time != end_hour:
        end_hour += timedelta(hours=1)
    params = {
        "latitude": lats,
        "longitude": lngs,
        "hourly": "wind_speed_10m,rain,showers,snowfall,weather_code",
        "wind_speed_unit": "mph",
        "precipitation_unit": "inch",
        "start_hour": start_hour.strftime("%Y-%m-%dT%H:%M"),
        "end_hour": end_hour.strftime("%Y-%m-%dT%H:%M"),
        "timezone": "UTC",
        "timeformat": "unixtime",
    }

    res = requests.get(base_url, params=params, timeout=10)
    res.raise_for_status()

    if not res.text.strip():
        raise ValueError(f"Empty response from Open-Meteo (status {res.status_code})")

    data = res.json()
    return data if isinstance(data, list) else [data]


def forecast_value(hourly, variable, index):
    values = hourly.get(variable)
    if not isinstance(values, list) or index >= len(values) or values[index] is None:
        raise ForecastDataError(f"Missing {variable} forecast at a route checkpoint.")
    value = float(values[index])
    if not math.isfinite(value):
        raise ForecastDataError(f"Invalid {variable} forecast at a route checkpoint.")
    return value


def forecast_location_key(checkpoint):
    """Use the same coordinate precision sent to Open-Meteo for deduplication."""
    return round(float(checkpoint["lat"]), 4), round(float(checkpoint["lng"]), 4)



def _analyze_corridor(request):
    if request.method != "POST":
        return JsonResponse({"error": "POST required"}, status=400)

    data = json.loads(request.body)
    departure_dt = datetime.fromisoformat(data["departure_time"].replace("Z", "+00:00"))
    if departure_dt.tzinfo is None:
        return JsonResponse(
            {"error": "Departure time must include its local timezone."},
            status=400,
        )
    departure_dt = departure_dt.astimezone(timezone.utc)
    load_lbs = float(data.get("load_weight_lbs", 0))
    interval_miles = int(data.get("sample_interval_miles", 25))  # 10, 25, or 50
    routes = data.get("routes", [])  # 3 routes: [{"coordinates": [[lat,lng],...], "duration_sec": 7200}]

    analyzed_routes = []
    # Store 48h heatmap points keyed by forecast hour offset (0 to 47)
    heatmap_48h = {h: [] for h in range(48)}
    prepared_routes = []

    for r_idx, route in enumerate(routes):
        coords = route["coordinates"]
        duration_sec = float(route["duration_sec"])
        if duration_sec > 48 * 60 * 60:
            return JsonResponse(
                {"error": "A route exceeds the 48-hour weather forecast window."},
                status=422,
            )
        checkpoints = build_checkpoints(
            coords,
            duration_sec,
            interval_miles,
            route.get("time_profile"),
        )
        prepared_routes.append({
            "route_index": r_idx,
            "duration_sec": duration_sec,
            "checkpoints": checkpoints,
        })

    # Routes often share checkpoints. Fetch each unique location once and batch
    # locations into bounded requests, avoiding one serial network round trip per
    # route while keeping query URLs and response payloads manageable.
    unique_locations = {}
    for route_data in prepared_routes:
        for checkpoint in route_data["checkpoints"]:
            key = forecast_location_key(checkpoint)
            unique_locations.setdefault(key, {"lat": key[0], "lng": key[1]})
    locations = list(unique_locations.values())
    location_batches = [
        locations[offset:offset + WEATHER_LOCATIONS_PER_REQUEST]
        for offset in range(0, len(locations), WEATHER_LOCATIONS_PER_REQUEST)
    ]

    weather_by_location = {}
    if location_batches:
        try:
            with ThreadPoolExecutor(max_workers=min(3, len(location_batches))) as pool:
                weather_futures = [
                    pool.submit(fetch_batch_48h_weather, batch, departure_dt)
                    for batch in location_batches
                ]
                for batch, future in zip(location_batches, weather_futures):
                    batch_weather = future.result()
                    if len(batch_weather) != len(batch):
                        raise ForecastDataError(
                            "Weather service returned incomplete checkpoint data."
                        )
                    for checkpoint, forecast in zip(batch, batch_weather):
                        weather_by_location[forecast_location_key(checkpoint)] = forecast
        except requests.RequestException as exc:
            response = getattr(exc, "response", None)
            status_code = response.status_code if response is not None else None
            detail = response.text[:300].strip() if response is not None else ""
            logger.warning(
                "Open-Meteo request failed (status=%s, type=%s).",
                status_code or "connection error",
                type(exc).__name__,
            )
            if status_code:
                message = f"Weather provider returned HTTP {status_code}."
                if detail:
                    message += f" {detail}"
            elif isinstance(exc, requests.Timeout):
                message = "Weather provider timed out. Please retry the analysis."
            else:
                message = "Could not connect to the weather provider. Please retry the analysis."
            return JsonResponse({"error": message}, status=502)

    heatmap_seen = {hour: set() for hour in range(48)}
    for route_data in prepared_routes:
        r_idx = route_data["route_index"]
        duration_sec = route_data["duration_sec"]
        checkpoints = route_data["checkpoints"]

        severe_miles = 0.0
        high_miles = 0.0
        moderate_miles = 0.0
        weighted_risk_sum = 0.0
        total_miles = 0.0
        has_no_travel = False
        worst_risk = "Low"
        checkpoint_results = []

        for cp in checkpoints:
            location_key = forecast_location_key(cp)
            w_data = weather_by_location.get(location_key)
            if w_data is None:
                raise ForecastDataError("Weather service returned incomplete route checkpoint data.")
            hourly = w_data.get("hourly", {})
            times = hourly.get("time", [])

            # Heatmap hours are relative to the requested departure hour.
            for h in range(min(48, len(times))):
                w_mph = forecast_value(hourly, "wind_speed_10m", h)
                # Open-Meteo separates stratiform rain from convective showers.
                # Add both liquid precipitation amounts before applying thresholds.
                r_in = forecast_value(hourly, "rain", h) + forecast_value(hourly, "showers", h)
                s_in = forecast_value(hourly, "snowfall", h)
                weather_code = int(forecast_value(hourly, "weather_code", h))
                risk_h = evaluate_risk(w_mph, r_in, s_in, load_lbs, weather_code)
                if location_key not in heatmap_seen[h]:
                    heatmap_48h[h].append({
                        "lat": cp["lat"],
                        "lng": cp["lng"],
                        "risk_score": SEVERITY_RANK[risk_h],  # 1 to 5 intensity for Leaflet.heat
                    })
                    heatmap_seen[h].add(location_key)

            # Match estimated arrival to the same UTC hourly timeline for every
            # checkpoint, even when the route crosses time zones.
            eta_dt = departure_dt + timedelta(seconds=cp["elapsed_sec"])
            eta_timestamp = eta_dt.timestamp()
            # Rain and snowfall are preceding-hour accumulations. Use the next
            # hourly sample for a fractional-hour ETA so the checkpoint's
            # arrival period is represented instead of the previous hour.
            target_timestamp = int(math.ceil(eta_timestamp / 3600) * 3600)
            forecast_indexes = {int(timestamp): i for i, timestamp in enumerate(times)}
            idx = forecast_indexes.get(target_timestamp)
            if idx is None:
                raise ForecastDataError(
                    "Weather forecast does not cover a checkpoint ETA. Choose a departure time within the available 48-hour forecast."
                )
            wind = forecast_value(hourly, "wind_speed_10m", idx)
            rain = forecast_value(hourly, "rain", idx) + forecast_value(hourly, "showers", idx)
            snow = forecast_value(hourly, "snowfall", idx)
            weather_code = int(forecast_value(hourly, "weather_code", idx))

            risk = evaluate_risk(wind, rain, snow, load_lbs, weather_code)
            seg_miles = cp["segment_miles"]
            if SEVERITY_RANK[risk] > SEVERITY_RANK[worst_risk]:
                worst_risk = risk

            if risk == "No Travel":
                has_no_travel = True
            elif risk == "Severe":
                severe_miles += seg_miles
            elif risk == "High":
                high_miles += seg_miles
            elif risk == "Moderate":
                moderate_miles += seg_miles

            total_miles += seg_miles
            weighted_risk_sum += SEVERITY_RANK[risk] * seg_miles

            checkpoint_results.append({
                "lat": cp["lat"],
                "lng": cp["lng"],
                "eta": eta_dt.isoformat(),
                "segment_miles": seg_miles,
                "risk": risk,
                "wind_mph": round(wind, 1),
                "rain_in": round(rain, 2),
                "snow_in": round(snow, 2),
                "weather_code": weather_code,
                "weather_condition": (
                    "Freezing precipitation"
                    if weather_code in (56, 57, 66, 67)
                    else None
                ),
            })

        avg_risk = round(weighted_risk_sum / total_miles, 2) if total_miles > 0 else 1.0

        analyzed_routes.append({
            "route_index": r_idx,
            "is_drivable": not has_no_travel,
            "has_severe": worst_risk == "Severe",
            "worst_risk": worst_risk,
            "severe_miles": round(severe_miles, 1),
            "high_miles": round(high_miles, 1),
            "moderate_miles": round(moderate_miles, 1),
            "avg_risk_score": avg_risk,
            "total_miles": round(total_miles, 1),
            "duration_sec": duration_sec,
            "checkpoints": checkpoint_results,
        })


    # Follow the recommendation guide: minimize severe exposure first, then
    # high-risk exposure, then overall average risk. Use time only as the final
    # tiebreaker. Routes with any No Travel checkpoint are never recommended.
    drivable_routes = [r for r in analyzed_routes if r["is_drivable"]]
    drivable_routes.sort(
        key=lambda r: (
            r["severe_miles"],
            r["high_miles"],
            r["avg_risk_score"],
            r["duration_sec"],
        )
    )

    recommended_index = drivable_routes[0]["route_index"] if drivable_routes else None

    return JsonResponse({
        "recommended_route_index": recommended_index,
        "routes": analyzed_routes,
        "heatmap_48h": heatmap_48h,  # Keys "0" through "47" for React's 0-48h slider
    })


@csrf_exempt
def analyze_corridor(request):
    try:
        return _analyze_corridor(request)
    except ForecastDataError as exc:
        return JsonResponse({"error": str(exc)}, status=422)
    except (KeyError, TypeError, ValueError, json.JSONDecodeError) as exc:
        return JsonResponse({"error": f"Invalid route analysis input: {exc}"}, status=400)
