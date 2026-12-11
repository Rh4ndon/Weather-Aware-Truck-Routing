import { useEffect, useState } from 'react';
import {
  MapContainer,
  TileLayer,
  Marker,
  Polyline,
  CircleMarker,
  Circle,
  Popup,
  useMap,
  useMapEvents,
} from 'react-leaflet';
import L from 'leaflet';
import './index.css';

// Fix default Leaflet marker icons in Vite builds
import markerIcon2x from 'leaflet/dist/images/marker-icon-2x.png';
import markerIcon from 'leaflet/dist/images/marker-icon.png';
import markerShadow from 'leaflet/dist/images/marker-shadow.png';

delete L.Icon.Default.prototype._getIconUrl;
L.Icon.Default.mergeOptions({
  iconRetinaUrl: markerIcon2x,
  iconUrl: markerIcon,
  shadowUrl: markerShadow,
});

const RISK_COLORS = {
  Low: '#22c55e',
  Moderate: '#eab308',
  High: '#f97316',
  Severe: '#ef4444',
  'No Travel': '#7f1d1d',
};
const MAX_WEATHER_FORECAST_SECONDS = 48 * 60 * 60;
const SHORT_TRIP_MILES = 25;
const WEATHER_RANGE_MESSAGE =
  'This trip is beyond the supported range. Weather forecasts are available for up to 48 hours, so we can’t assess a longer trip safely. Choose closer points or split the trip into shorter legs.';

const getRouteLineColor = (routeAnalysis, recommendedIndex) => {
  if (!routeAnalysis) return '#3b82f6'; // Default Blue before analysis
  if (!routeAnalysis.is_drivable) return '#ef4444'; // Red = No Travel
  if (routeAnalysis.worst_risk === 'Severe' || routeAnalysis.worst_risk === 'High') {
    return '#f97316'; // Keep significant weather visible, including on the recommended route
  }
  if (routeAnalysis.worst_risk === 'Moderate') return '#eab308';
  if (routeAnalysis.route_index === recommendedIndex) return '#22c55e'; // Green = Recommended
  return '#3b82f6'; // Blue = Safe / No Risk (not recommended)
};

function NativeHeatmapLayer({ points, visible }) {
  if (!visible || !points || points.length === 0) return null;

  const latitudes = points.map((point) => point.lat);
  const longitudes = points.map((point) => point.lng);
  const centerLatitude = (Math.min(...latitudes) + Math.max(...latitudes)) / 2;
  const northSouthMeters = (Math.max(...latitudes) - Math.min(...latitudes)) * 111320;
  const eastWestMeters =
    (Math.max(...longitudes) - Math.min(...longitudes)) *
    111320 *
    Math.cos((centerLatitude * Math.PI) / 180);
  const routeSpreadMeters = Math.hypot(northSouthMeters, eastWestMeters);
  const heatCircleRadius = Math.max(
    900,
    Math.min(18000, routeSpreadMeters * 0.12),
  );

  const heatColors = {
    1: '#22c55e', // Low
    2: '#eab308', // Moderate
    3: '#f97316', // High
    4: '#ef4444', // Severe
    5: '#7f1d1d', // No Travel
  };

  return (
    <>
      {points.map((p, idx) => (
        <Circle
          key={idx}
          center={[p.lat, p.lng]}
          radius={heatCircleRadius}
          pathOptions={{
            stroke: false,
            fillColor: heatColors[p.risk_score] || '#22c55e',
            fillOpacity: 0.25 + p.risk_score * 0.08,
          }}
        />
      ))}
    </>
  );
}

function LocationSearch({ id, label, value, onSelect }) {
  const [query, setQuery] = useState(value);
  const [results, setResults] = useState([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');

  useEffect(() => {
    setQuery(value);
  }, [value]);

  useEffect(() => {
    const searchTerm = query.trim();
    if (searchTerm.length < 3 || searchTerm === value) {
      setResults([]);
      setSearchError('');
      setSearching(false);
      return undefined;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(async () => {
      setSearching(true);
      setSearchError('');
      try {
        const params = new URLSearchParams({ q: searchTerm, limit: '5', lang: 'en' });
        const response = await fetch(`https://photon.komoot.io/api/?${params}`, {
          signal: controller.signal,
        });
        if (!response.ok) throw new Error(`Location search failed (${response.status}).`);
        const data = await response.json();
        setResults(data.features || []);
      } catch (error) {
        if (error.name !== 'AbortError') {
          setSearchError('Location search is unavailable. You can still select a point on the map.');
        }
      } finally {
        if (!controller.signal.aborted) setSearching(false);
      }
    }, 450);

    return () => {
      clearTimeout(timeoutId);
      controller.abort();
    };
  }, [query, value]);

  const selectResult = (feature) => {
    const properties = feature.properties || {};
    const primary = properties.name || properties.street || properties.city || 'Selected location';
    const details = [
      properties.street && properties.street !== primary ? properties.street : null,
      properties.city,
      properties.state,
      properties.country,
    ].filter((part, index, parts) => part && parts.indexOf(part) === index && part !== primary);
    const displayName = [primary, ...details].join(', ');
    const [lng, lat] = feature.geometry.coordinates;
    setQuery(displayName);
    setResults([]);
    onSelect([Number(lat), Number(lng)], displayName);
  };

  return (
    <div className="location-search">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setResults([]);
          setSearchError('');
        }}
        placeholder={`Search ${label.toLowerCase()} by name or address`}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={results.length > 0}
        aria-controls={`${id}-results`}
        onKeyDown={(event) => {
          if (event.key === 'Enter' && results[0]) {
            event.preventDefault();
            selectResult(results[0]);
          }
          if (event.key === 'Escape') setResults([]);
        }}
      />
      {searching && <span className="location-search-status">Searching locations…</span>}
      {searchError && <span className="location-search-status error">{searchError}</span>}
      {results.length > 0 && (
        <ul className="location-search-results" id={`${id}-results`} role="listbox">
          {results.map((feature) => {
            const properties = feature.properties || {};
            const resultLabel = [
              properties.name || properties.street || properties.city || 'Location',
              properties.city,
              properties.state,
              properties.country,
            ].filter((part, index, parts) => part && parts.indexOf(part) === index).join(', ');
            return (
              <li key={`${properties.osm_type}-${properties.osm_id}-${resultLabel}`}>
                <button
                  type="button"
                  role="option"
                  className="location-search-result"
                  onClick={() => selectResult(feature)}
                >
                  {resultLabel}
                </button>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function MapBounds({ origin, destination }) {
  const map = useMap();

  useEffect(() => {
    map.fitBounds(L.latLngBounds(origin, destination), {
      padding: [48, 48],
      maxZoom: 12,
    });
  }, [map, origin, destination]);

  return null;
}

function MapClickHandler({
  clickMode,
  setOrigin,
  setDestination,
  setOriginName,
  setDestinationName,
  setClickMode,
}) {
  useMapEvents({
    click(e) {
      const coords = [
        Number(e.latlng.lat.toFixed(4)),
        Number(e.latlng.lng.toFixed(4)),
      ];
      if (clickMode === 'origin') {
        setOrigin(coords);
        setOriginName(coords.join(', '));
        setClickMode('destination');
      } else {
        setDestination(coords);
        setDestinationName(coords.join(', '));
        setClickMode('origin');
      }
    },
  });
  return null;
}

function sampleRoute(route, sampleCount) {
  const coordinates = route.coordinates;
  if (coordinates.length < 2) return [];

  const segmentLengths = [];
  let totalLength = 0;
  for (let i = 1; i < coordinates.length; i += 1) {
    const [lat1, lng1] = coordinates[i - 1].map((value) => (value * Math.PI) / 180);
    const [lat2, lng2] = coordinates[i].map((value) => (value * Math.PI) / 180);
    const dLat = lat2 - lat1;
    const dLng = lng2 - lng1;
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
    const distanceKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
    segmentLengths.push(distanceKm);
    totalLength += distanceKm;
  }

  const samples = [];
  let segmentIndex = 0;
  let distanceBeforeSegment = 0;
  for (let i = 0; i < sampleCount; i += 1) {
    const targetDistance = (totalLength * i) / (sampleCount - 1);
    while (
      segmentIndex < segmentLengths.length - 1 &&
      distanceBeforeSegment + segmentLengths[segmentIndex] < targetDistance
    ) {
      distanceBeforeSegment += segmentLengths[segmentIndex];
      segmentIndex += 1;
    }
    const segmentLength = segmentLengths[segmentIndex] || 1;
    const fraction = (targetDistance - distanceBeforeSegment) / segmentLength;
    const start = coordinates[segmentIndex];
    const end = coordinates[segmentIndex + 1];
    samples.push([
      start[0] + (end[0] - start[0]) * fraction,
      start[1] + (end[1] - start[1]) * fraction,
    ]);
  }
  return samples;
}

function routesAreMeaningfullyDifferent(routeA, routeB) {
  const samplesA = sampleRoute(routeA, 41);
  const samplesB = sampleRoute(routeB, 101);
  if (samplesA.length !== 41 || samplesB.length !== 101) return false;

  const divergenceStats = (samples, comparisonSamples) => {
    let divergentSamples = 0;
    let longestDivergence = 0;
    let currentDivergence = 0;

    for (const [lat, lng] of samples) {
      const [lat1, lng1] = [lat, lng].map((value) => (value * Math.PI) / 180);
      let nearestDistanceKm = Infinity;
      for (const [otherLat, otherLng] of comparisonSamples) {
        const [lat2, lng2] = [otherLat, otherLng].map((value) => (value * Math.PI) / 180);
        const dLat = lat2 - lat1;
        const dLng = lng2 - lng1;
        const a =
          Math.sin(dLat / 2) ** 2 +
          Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
        const distanceKm = 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        nearestDistanceKm = Math.min(nearestDistanceKm, distanceKm);
      }

      // A 5 km gap rejected valid alternate roads in dense areas. Keep the
      // sustained-divergence requirement below so short detours still fail,
      // while allowing genuinely separate corridors about 2 km apart.
      if (nearestDistanceKm > 2) {
        divergentSamples += 1;
        currentDivergence += 1;
        longestDivergence = Math.max(longestDivergence, currentDivergence);
      } else {
        currentDivergence = 0;
      }
    }

    return { divergentSamples, longestDivergence };
  };

  const differenceA = divergenceStats(samplesA, samplesB);
  const differenceB = divergenceStats(samplesB, samplesA);
  return (
    differenceA.divergentSamples >= 12 &&
    differenceA.longestDivergence >= 8 &&
    differenceB.divergentSamples >= 30 &&
    differenceB.longestDivergence >= 20
  );
}

function App() {
  // Default: NYC to Philadelphia
  const [origin, setOrigin] = useState([40.7128, -74.006]);
  const [destination, setDestination] = useState([39.9526, -75.1652]);
  const [originName, setOriginName] = useState('New York, New York, USA');
  const [destinationName, setDestinationName] = useState('Philadelphia, Pennsylvania, USA');
  const [clickMode, setClickMode] = useState('origin');

  const [departureTime, setDepartureTime] = useState(() => {
    const now = new Date();
    now.setMinutes(0, 0, 0);
    return new Date(now.getTime() - now.getTimezoneOffset() * 60000)
      .toISOString()
      .slice(0, 16);
  });

  const [loadWeight, setLoadWeight] = useState(35000);
  const [intervalMiles, setIntervalMiles] = useState(25);

  const [rawRoutes, setRawRoutes] = useState([]);
  const [analysis, setAnalysis] = useState(null);
  const [selectedRouteIdx, setSelectedRouteIdx] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [routeNotice, setRouteNotice] = useState('');

  // Heatmap Slider State (0 to 47 hours)
  const [showHeatmap, setShowHeatmap] = useState(true);
  const [sliderHour, setSliderHour] = useState(0);

  const handleAnalyze = async () => {
    setLoading(true);
    setError('');
    setRouteNotice('');
    setAnalysis(null);
    setRawRoutes([]);

    try {
      const requestRoutes = async ({
        costing = 'auto',
        costingOptions,
        alternativeCount = 2,
      } = {}) => {
        const requestBody = {
          locations: [origin, destination].map(([lat, lon]) => ({ lat, lon })),
          costing,
          units: 'miles',
          alternates: alternativeCount,
          format: 'osrm',
          shape_format: 'geojson',
          directions_type: 'instructions',
        };
        if (costingOptions) requestBody.costing_options = costingOptions;

        const response = await fetch('https://valhalla1.openstreetmap.de/route', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(requestBody),
        });
        if (!response.ok) {
          const responseText = await response.text();
          let responseData;
          let reason = responseText;
          try {
            responseData = JSON.parse(responseText);
            reason = responseData.error || responseData.message || responseText;
          } catch {
            // Keep the response text when the service did not return JSON.
          }
          if (
            responseData?.code === 'DistanceExceeded' ||
            /path distance exceeds the max distance limit/i.test(reason)
          ) {
            throw new Error(WEATHER_RANGE_MESSAGE);
          }
          throw new Error(`Routing service error (${response.status}): ${reason}`);
        }
        const data = await response.json();
        if (!Array.isArray(data.routes)) return [];
        return data.routes.map((route) => {
          const steps = route.legs?.flatMap((leg) => leg.steps || []) || [];
          const timeProfile = [{ distance_miles: 0, elapsed_sec: 0 }];
          let stepDistanceMiles = 0;
          let stepDurationSec = 0;

          for (const step of steps) {
            stepDistanceMiles += Number(step.distance || 0) / 1609.344;
            stepDurationSec += Number(step.duration || 0);
            timeProfile.push({
              distance_miles: stepDistanceMiles,
              elapsed_sec: stepDurationSec,
            });
          }

          if (stepDistanceMiles > 0 && stepDurationSec > 0) {
            const distanceScale = (route.distance / 1609.344) / stepDistanceMiles;
            const durationScale = route.duration / stepDurationSec;
            for (const point of timeProfile) {
              point.distance_miles *= distanceScale;
              point.elapsed_sec *= durationScale;
            }
          } else {
            timeProfile.push({
              distance_miles: route.distance / 1609.344,
              elapsed_sec: route.duration,
            });
          }

          return {
            duration_sec: route.duration,
            distance_miles: route.distance / 1609.344,
            coordinates: route.geometry.coordinates.map(([lng, lat]) => [lat, lng]),
            time_profile: timeProfile,
          };
        });
      };

      const requestedRoutes = await requestRoutes();

      if (requestedRoutes.length === 0) {
        throw new Error('No driving routes found between these points.');
      }

      const formattedRoutes = [];
      for (const route of requestedRoutes) {
        if (formattedRoutes.every((existing) => routesAreMeaningfullyDifferent(route, existing))) {
          formattedRoutes.push(route);
        }
      }

      const isShortTrip = Math.min(...formattedRoutes.map((route) => route.distance_miles)) <= SHORT_TRIP_MILES;

      // Keep native alternatives, then try different routing preferences to
      // find distinct paths without forcing a short detour through a waypoint.
      // For short trips, the native route is often the only sensible option.
      if (formattedRoutes.length < 3 && !isShortTrip) {
        const routeStrategies = [
          { costing: 'auto_shorter', alternativeCount: 0 },
          {
            costing: 'auto',
            costingOptions: { auto: { use_tolls: 0 } },
            alternativeCount: 0,
          },
          {
            costing: 'auto',
            costingOptions: { auto: { use_highways: 0 } },
            alternativeCount: 0,
          },
          {
            costing: 'auto',
            costingOptions: { auto: { use_tolls: 1 } },
            alternativeCount: 0,
          },
        ];
        const fallbackResults = await Promise.allSettled(
          routeStrategies.map((strategy) => requestRoutes(strategy)),
        );
        for (const result of fallbackResults) {
          if (result.status !== 'fulfilled') continue;
          for (const route of result.value) {
            if (!formattedRoutes.every((existing) => routesAreMeaningfullyDifferent(route, existing))) continue;
            formattedRoutes.push(route);
            if (formattedRoutes.length === 3) break;
          }
          if (formattedRoutes.length === 3) break;
        }
      }

      setRouteNotice(
        formattedRoutes.length < 3
          ? `Showing ${formattedRoutes.length} distinct route${formattedRoutes.length === 1 ? '' : 's'}. Duplicate paths are omitted${isShortTrip ? ' because this is a short trip' : ' because the road network has fewer distinct alternatives'}.`
          : '',
      );

      setRawRoutes(formattedRoutes);
      if (formattedRoutes.some((route) => route.duration_sec > MAX_WEATHER_FORECAST_SECONDS)) {
        throw new Error(WEATHER_RANGE_MESSAGE);
      }

      const djangoRes = await fetch('/analyze/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          departure_time: new Date(departureTime).toISOString(),
          load_weight_lbs: Number(loadWeight),
          sample_interval_miles: Number(intervalMiles),
          routes: formattedRoutes,
        }),
      });

      if (!djangoRes.ok) {
        const errorData = await djangoRes.json().catch(() => ({}));
        throw new Error(errorData.error || `Weather analysis error: ${djangoRes.status}`);
      }

      const djangoData = await djangoRes.json();
      setAnalysis(djangoData);
      setSelectedRouteIdx(djangoData.recommended_route_index ?? 0);
    } catch (err) {
      setError(err.message);
      console.error('Fetch failed:', err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="app-layout">
      {/* LEFT SIDEBAR */}
      <aside className="sidebar">
        <h2>Truck Weather Router</h2>
        <p style={{ fontSize: '0.8rem', color: '#94a3b8' }}>
          Click map or drag marker to set: <strong>{clickMode.toUpperCase()}</strong>
        </p>

        <LocationSearch
          id="origin-search"
          label="Origin"
          value={originName}
          onSelect={(coords, name) => {
            setOrigin(coords);
            setOriginName(name);
            setClickMode('destination');
          }}
        />

        <LocationSearch
          id="destination-search"
          label="Destination"
          value={destinationName}
          onSelect={(coords, name) => {
            setDestination(coords);
            setDestinationName(name);
            setClickMode('origin');
          }}
        />

        <label>
          Departure Date & Time (your local time)
          <input
            type="datetime-local"
            value={departureTime}
            onChange={(e) => setDepartureTime(e.target.value)}
          />
        </label>

        <label>
          Load Weight (lbs)
          <input
            type="number"
            value={loadWeight}
            onChange={(e) => setLoadWeight(e.target.value)}
            step="1000"
          />
        </label>

        <label>
          Checkpoint Interval
          <select
            value={intervalMiles}
            onChange={(e) => setIntervalMiles(Number(e.target.value))}
          >
            <option value={10}>Every 10 miles</option>
            <option value={25}>Every 25 miles</option>
            <option value={50}>Every 50 miles</option>
          </select>
        </label>

        <button className="primary" onClick={handleAnalyze} disabled={loading}>
          {loading ? 'Analyzing Weather...' : 'Analyze Routes'}
        </button>

        {error && <div className="no-travel-banner">{error}</div>}
        {routeNotice && <div className="route-notice">{routeNotice}</div>}

        {/* NO TRAVEL WARNING */}
        {analysis && analysis.recommended_route_index === null && (
          <div className="no-travel-banner">
            ⚠️ NO TRAVEL RECOMMENDED: All routes exceed safe wind, rain, or snow
            thresholds for this load.
          </div>
        )}

        {/* ROUTE COLOR LEGEND */}
        {analysis && (
          <div
            style={{
              fontSize: '0.78rem',
              background: '#0f172a',
              padding: '10px',
              borderRadius: '6px',
              display: 'grid',
              gridTemplateColumns: '1fr 1fr',
              gap: '6px',
            }}
          >
            <div>
              <span style={{ color: '#22c55e' }}>■</span> Recommended (Low Risk)
            </div>
            <div>
              <span style={{ color: '#3b82f6' }}>■</span> Low Risk
            </div>
            <div>
              <span style={{ color: '#eab308' }}>■</span> Moderate Risk
            </div>
            <div>
              <span style={{ color: '#f97316' }}>■</span> High / Severe Risk
            </div>
            <div>
              <span style={{ color: '#ef4444' }}>■</span> No Travel
            </div>
          </div>
        )}

        {/* ROUTE SUMMARY CARDS */}
        {analysis?.routes?.map((route) => {
          const isRec = route.route_index === analysis.recommended_route_index;
          const isSelected = route.route_index === selectedRouteIdx;
          return (
            <div
              key={route.route_index}
              className={`route-card ${isRec ? 'recommended' : ''}`}
              style={{ outline: isSelected ? '2px solid #38bdf8' : 'none' }}
              onClick={() => setSelectedRouteIdx(route.route_index)}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                <strong>
                  Route {route.route_index + 1} {isRec && '✅ (Recommended)'}
                </strong>
                <span>{route.is_drivable ? 'Drivable' : '⛔ No Travel'}</span>
              </div>
              <div
                style={{
                  fontSize: '0.82rem',
                  marginTop: '6px',
                  color: '#cbd5e1',
                }}
              >
                Distance: {route.total_miles} mi | Time:{' '}
                {Math.round(route.duration_sec / 60)} min
                <br />
                Worst Risk: {route.worst_risk} | Severe: {route.severe_miles} mi |
                High: {route.high_miles} mi | Moderate: {route.moderate_miles} mi
                <br />
                Avg Risk: {route.avg_risk_score}
              </div>
            </div>
          );
        })}
      </aside>

      {/* RIGHT MAP PANEL */}
      <main className="map-wrapper">
        <MapContainer center={origin} zoom={8}>
          <MapBounds origin={origin} destination={destination} />
          <TileLayer
            attribution="&copy; OpenStreetMap contributors"
            url="https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png"
          />

          <MapClickHandler
            clickMode={clickMode}
            setOrigin={setOrigin}
            setDestination={setDestination}
            setOriginName={setOriginName}
            setDestinationName={setDestinationName}
            setClickMode={setClickMode}
          />

          <Marker
            position={origin}
            draggable
            eventHandlers={{
              dragend(event) {
                const point = event.target.getLatLng();
                const coords = [Number(point.lat.toFixed(4)), Number(point.lng.toFixed(4))];
                setOrigin(coords);
                setOriginName(`Map point (${coords.join(', ')})`);
                setClickMode('destination');
              },
            }}
          >
            <Popup>{originName}</Popup>
          </Marker>
          <Marker
            position={destination}
            draggable
            eventHandlers={{
              dragend(event) {
                const point = event.target.getLatLng();
                const coords = [Number(point.lat.toFixed(4)), Number(point.lng.toFixed(4))];
                setDestination(coords);
                setDestinationName(`Map point (${coords.join(', ')})`);
                setClickMode('origin');
              },
            }}
          >
            <Popup>{destinationName}</Popup>
          </Marker>

          {/* 48-hour corridor heatmap */}
          <NativeHeatmapLayer
            points={analysis?.heatmap_48h?.[sliderHour]}
            visible={showHeatmap && Boolean(analysis?.heatmap_48h)}
          />

          {/* All available route polylines */}
          {rawRoutes.map((route, idx) => {
            const routeAnalysis = analysis?.routes?.[idx];
            const isRec = analysis?.recommended_route_index === idx;
            const isSelected = selectedRouteIdx === idx;
            const color = getRouteLineColor(routeAnalysis, analysis?.recommended_route_index);

            return (
              <Polyline
                key={idx}
                positions={route.coordinates}
                pathOptions={{
                  color,
                  weight: isRec || isSelected ? 7 : 5,
                  opacity: isRec || isSelected ? 0.95 : 0.75,
                  dashArray: routeAnalysis && !routeAnalysis.is_drivable ? '10, 8' : null,
                }}
                eventHandlers={{ click: () => setSelectedRouteIdx(idx) }}
              >
                <Popup>
                  <strong>Route {idx + 1} {isRec ? '(Recommended)' : ''}</strong>
                  <br />
                  Time: {Math.round(route.duration_sec / 60)} min
                  {routeAnalysis && (
                    <>
                      <br />Distance: {routeAnalysis.total_miles} mi
                      <br />Average risk: {routeAnalysis.avg_risk_score}
                    </>
                  )}
                </Popup>
              </Polyline>
            );
          })}

          {/* Checkpoints across all analyzed routes */}
          {analysis?.routes?.map((route) =>
            route.checkpoints.map((cp, i) => (
              <CircleMarker
                key={`r${route.route_index}-cp${i}`}
                center={[cp.lat, cp.lng]}
                radius={route.route_index === selectedRouteIdx ? 6 : 4}
                pathOptions={{
                  color: '#0f172a',
                  weight: 1.5,
                  fillColor: RISK_COLORS[cp.risk] || '#22c55e',
                  fillOpacity: 0.95,
                }}
              >
                <Popup>
                  <div style={{ fontSize: '0.85rem', lineHeight: 1.4 }}>
                    <strong>Route {route.route_index + 1} — Risk: {cp.risk}</strong>
                    <br />
                    ETA: {new Date(cp.eta).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                    <br />
                    {cp.weather_condition && (
                      <>
                        Condition: {cp.weather_condition}
                        <br />
                      </>
                    )}
                    Wind: {cp.wind_mph} mph | Rain: {cp.rain_in} in/hr | Snow: {cp.snow_in} in/hr
                  </div>
                </Popup>
              </CircleMarker>
            )),
          )}
        </MapContainer>

        {/* Forecast slider outside MapContainer */}
        {analysis?.heatmap_48h && (
          <div className="heatmap-control">
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '6px', fontSize: '0.85rem' }}>
              <span>Corridor Heatmap: +{sliderHour}h</span>
              <label style={{ flexDirection: 'row', alignItems: 'center', gap: '6px' }}>
                <input type="checkbox" checked={showHeatmap} onChange={(e) => setShowHeatmap(e.target.checked)} />
                Show
              </label>
            </div>
            <input
              type="range"
              min={0}
              max={47}
              value={sliderHour}
              onChange={(e) => setSliderHour(Number(e.target.value))}
              style={{ width: '100%' }}
            />
          </div>
        )}
      </main>
    </div>
  );
}

export default App;
