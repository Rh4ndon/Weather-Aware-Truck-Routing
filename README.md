# Weather-Aware Truck Routing

A React and Django app for comparing driving routes using forecast weather, truck load, checkpoint risk, and estimated travel time. The app requests road routes from Valhalla, requests hourly forecasts from Open-Meteo, and displays the analysis on a Leaflet map.

**Live app:** [weather-aware-truck-routing-lovat-two.vercel.app](https://weather-aware-truck-routing-lovat-two.vercel.app/)

## Features

- Search for origin and destination by place name, or set either point by clicking or dragging a map marker.
- Request up to three distinct driving routes. The app keeps only routes that differ meaningfully; short trips may show one route, and duplicate routes are not added to fill the list.
- Enter a local departure date/time and truck load weight.
- Check weather risk at the origin, route checkpoints, and destination. Checkpoints can be spaced every 10, 25, or 50 miles.
- Recommend a route using weather exposure before travel time.
- View route weather and risk markers, plus a 48-hour corridor heatmap.

## Map legends

### Route lines

| Color | Meaning |
| --- | --- |
| Green | Recommended route with Low risk |
| Blue | Low risk, not recommended |
| Yellow | Moderate risk |
| Orange | High or Severe risk, including when that route is recommended |
| Red | Route has a No Travel checkpoint |

Routes with a No Travel checkpoint are not recommended. If all available routes have a No Travel checkpoint, the app displays that no route is recommended.

### Checkpoint markers

Click a checkpoint marker to see its estimated arrival time, risk level, and forecast wind, rain, and snow.

| Marker color | Risk |
| --- | --- |
| Green | Low |
| Yellow | Moderate |
| Orange | High |
| Red | Severe |
| Dark red | No Travel |

### 48-hour heatmap

Use the **Corridor Heatmap** slider to select a forecast hour from `+0h` to `+47h`. Circle colors follow the same risk scale as checkpoint markers. Circle radius scales with the displayed route spread, with a 900-meter minimum and 18-kilometer maximum.

## Weather and load risk rules

The backend classifies wind, rain, and snow separately at each checkpoint, then uses the most severe of the three classifications as that checkpoint's risk. Forecast wind is in mph; rain and snowfall are hourly accumulations in inches.

| Condition | Low | Moderate | High | Severe | No Travel |
| --- | --- | --- | --- | --- | --- |
| Wind | `<25 mph` | `25–<35 mph` | `35–<45 mph` | `45–<55 mph` | `≥55 mph` |
| Rain | `<0.10 in/hr` | `0.10–<0.25 in/hr` | `0.25–<0.50 in/hr` | `0.50–1.00 in/hr` | `>1.00 in/hr` |
| Snow | `<0.5 in/hr` | `0.5–<1.0 in/hr` | `1.0–<2.0 in/hr` | `2.0–3.0 in/hr` | `>3.0 in/hr` |

Wind risk also uses the load rules from the project guide:

- At `45–<55 mph`, a load over 30,000 lb raises the classification to No Travel; at 30,000 lb or less, it is Severe.
- At `35–<45 mph`, a load over 40,000 lb raises the classification to Severe; at 40,000 lb or less, it is High.
- At `55 mph` or higher, the classification is No Travel for any load.

Freezing drizzle and freezing rain forecast codes are treated as No Travel because low precipitation totals can still create icy roads.

### Route recommendation

The backend excludes routes with any No Travel checkpoint when choosing a recommendation. It ranks the remaining routes in this order:

1. Fewest Severe miles.
2. Fewest High-risk miles.
3. Lowest distance-weighted average risk score.
4. Shortest estimated travel time.

If every route has No Travel risk, no route is recommended. Travel time is only used after the weather measures above.

## How the frontend and backend work together

```mermaid
sequenceDiagram
    actor Driver
    participant React as React / Leaflet frontend
    participant Valhalla as Valhalla routing API
    participant Django as Django backend
    participant Weather as Open-Meteo forecast API

    Driver->>React: Origin, destination, departure time, load, checkpoint spacing
    React->>Valhalla: Request driving routes and route steps
    Valhalla-->>React: Route geometry, distance, duration, step durations
    React->>Django: POST /analyze/ with route coordinates and time profiles
    Django->>Django: Build route checkpoints and estimate checkpoint ETAs
    Django->>Weather: Request hourly wind, rain, showers, snow, and weather codes
    Weather-->>Django: Forecast data for checkpoint locations
    Django->>Django: Apply risk/load rules and rank routes
    Django-->>React: Route risks, checkpoint details, recommendation, heatmap hours
    React-->>Driver: Draw route colors, markers, cards, and heatmap slider
```

### Django request and response

The React app posts this data to `/analyze/` (the coordinate list is shortened here):

```json
{
  "departure_time": "2026-12-12T02:00:00.000Z",
  "load_weight_lbs": 35000,
  "sample_interval_miles": 25,
  "routes": [
    {
      "coordinates": [[40.71, -74.00], [40.50, -74.50], [39.95, -75.16]],
      "duration_sec": 7200,
      "time_profile": [
        { "distance_miles": 0, "elapsed_sec": 0 },
        { "distance_miles": 25, "elapsed_sec": 1800 },
        { "distance_miles": 50, "elapsed_sec": 3600 }
      ]
    }
  ]
}
```

Django responds with a `recommended_route_index`, one analysis object per submitted route, and `heatmap_48h` with hour keys `"0"` through `"47"`. Each route analysis includes its drivable status, risk-mile totals, average risk score, and checkpoint objects. Each checkpoint includes its coordinates, ETA, risk label, and wind/rain/snow values. React uses those response fields to color the route, create markers and summary cards, and populate the heatmap slider.

### Frontend responsibilities

The frontend is in `frontend/src/App.jsx`.

1. It accepts city and postal-code searches through the Open-Meteo Geocoding API, and also supports map clicks and draggable markers for precise locations.
2. It requests route alternatives from Valhalla. Route alternatives are filtered so nearly identical paths are not presented as separate choices. Trips of 25 miles or less skip extra fallback routing requests; the app can show fewer than three routes when that is all the road network provides.
3. It sends the selected route geometries, step-based time profiles, departure time, truck load, and checkpoint interval to Django at `POST /analyze/`.
4. It renders the backend response as route lines, risk-colored checkpoint markers, summary cards, and the 48-hour heatmap.

The route service returns GeoJSON coordinates in `[longitude, latitude]` order. The frontend converts them to `[latitude, longitude]` for Leaflet and for the Django request.

### Backend responsibilities

The Django endpoint is `backend/config/views.py`, exposed at `/analyze/` by `backend/config/urls.py`.

1. It validates the departure time and route duration. Routes longer than 48 hours are rejected because the corridor weather analysis only covers 48 hours.
2. It builds checkpoints at the requested interval and always includes the origin and destination.
3. It estimates each checkpoint's arrival time by interpolating Valhalla's per-step distance and duration profile. If a route has no usable time profile, it falls back to proportional distance along the total route duration.
4. It requests hourly `wind_speed_10m`, `rain`, `showers`, `snowfall`, and `weather_code` from Open-Meteo in UTC. Shared checkpoint locations are fetched once, in concurrent batches of up to 50 locations. The backend adds rain and showers before applying the rain thresholds.
5. It classifies each checkpoint using the worst wind, rain, or snow risk, builds route exposure totals, and ranks drivable routes using the recommendation rules above.
6. It returns route summaries and checkpoint details, plus forecast risk points for each hour in the 48-hour heatmap.

The forecast API is Open-Meteo; its model values can differ from MSN Weather or observed conditions. The app evaluates the forecast for each checkpoint's estimated arrival time, rather than using only current weather at the origin.

## Run locally

Start the Django backend in one terminal:

```bash
cd backend
python3 -m venv .venv
source .venv/bin/activate
python -m pip install -r requirements.txt
python manage.py runserver 127.0.0.1:8000
```

Start the Vite frontend in a second terminal:

```bash
cd frontend
npm install
npm run dev
```

Open the local URL printed by Vite (normally `http://localhost:5173`). Vite proxies `/analyze/` requests to the Django server on port 8000. Both servers need internet access to use the routing, geocoding, map tile, and forecast services.

### Deploy on Vercel

The root `vercel.json` builds the frontend and Django backend as separate Vercel Services. The `/analyze/` rewrite sends weather-analysis requests to Django; other paths go to the frontend. The backend entrypoint is Django's `config.wsgi:application`; Vercel installs packages from `backend/requirements.txt` and reads Django settings through `backend/manage.py`.

Set `DJANGO_SECRET_KEY` in the Vercel project environment variables before deploying. `DJANGO_DEBUG` defaults to `false`. `DJANGO_ALLOWED_HOSTS` defaults to `.vercel.app,localhost,127.0.0.1`; add your custom domain there if you use one. Pinning `backend/.python-version` keeps the backend on Python 3.12.

For local development through the Vercel Services router, run `vercel dev` from the repository root and open the top-level URL it prints (normally `http://localhost:3000`). Vite's direct URL is an internal frontend server; use the top-level Vercel URL so `/analyze/` is routed to Django. The Vite proxy to port 8000 is enabled only for the separate `npm run dev` workflow.

## External services

- [**Valhalla**](https://valhalla1.openstreetmap.de/route) — driving route geometry, alternatives, and step durations.
- [**Open-Meteo Geocoding API**](https://open-meteo.com/en/docs/geocoding-api) — city and postal-code search using GeoNames location data.
- [**OpenStreetMap**](https://www.openstreetmap.org/copyright) — map tiles and underlying geographic data.
- [**Open-Meteo**](https://open-meteo.com/en/docs) — hourly forecast data for corridor checkpoints.

## Notes

- Forecast coverage is limited to 48 hours. A route whose estimated duration exceeds that limit cannot be weather-analyzed.
- Route alternatives depend on available roads and the routing service. The app shows the distinct routes it finds and does not duplicate a route just to reach three.
- Name search is for cities, towns, and postal codes; use the map or drag a marker to select a street-level point.
- Weather values are forecasts, not road-condition observations. Confirm changing conditions with current local sources before dispatch.
