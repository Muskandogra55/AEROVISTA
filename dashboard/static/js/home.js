(function () {
    "use strict";

    const number = value => Number(value || 0).toLocaleString("en-IN");

    const setText = (id, value) => {
        const element = document.getElementById(id);
        if (element) element.textContent = value == null || value === "" ? "?" : value;
    };

    const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    })[char]);

    let map = null;
    let clusterGroup = null;
    let allStations = [];
    let selectedStation = null;
    let initialBounds = null;

    async function loadOverview() {
        const status = document.getElementById("overview-status");

        try {
            const response = await fetch("/api/overview");
            if (!response.ok) throw new Error("Overview API returned HTTP " + response.status);

            const data = await response.json();
            const summary = data.summary || {};

            setText("stat-records", number(summary.records));
            setText("stat-stations", number(summary.stations));
            setText("stat-states", number(summary.states));
            setText("stat-mean",
                summary.mean_pm25 == null ? "?" : Number(summary.mean_pm25).toFixed(2)
            );

            setText("map-count", number(data.map_station_count) + " mapped stations");

            if (status) {
                const first = summary.first_timestamp
                    ? new Date(summary.first_timestamp).toLocaleDateString("en-IN")
                    : "unknown";
                const latest = summary.latest_timestamp
                    ? new Date(summary.latest_timestamp).toLocaleDateString("en-IN")
                    : "unknown";

                status.textContent =
                    "Dataset coverage: " + first + " - " + latest + " - Historical observations";
            }

            allStations = (data.map_stations || []).filter(isValidStation);

            populateSearchOptions(allStations);
            renderMap(allStations);

        } catch (error) {
            if (status) status.textContent = "Could not load overview data: " + error.message;
            console.error("AEROVISTA overview:", error);
            setText("map-count", "Map data unavailable");
        }
    }

    function isValidStation(station) {
        const lat = Number(station.latitude);
        const lng = Number(station.longitude);

        return Number.isFinite(lat) &&
            Number.isFinite(lng) &&
            lat >= 6 && lat <= 38 &&
            lng >= 67 && lng <= 98;
    }

    function populateSearchOptions(stations) {
        const list = document.getElementById("station-search-options");
        if (!list) return;

        list.innerHTML = stations.map(station => {
            const label = [
                station.station_id,
                station.city,
                station.state
            ].filter(Boolean).join(" | ");

            return '<option value="' + escapeHtml(label) + '"></option>';
        }).join("");
    }

    function markerColor(value) {
        if (!Number.isFinite(value)) return "#368eaa";
        if (value < 30) return "#32a889";
        if (value < 60) return "#e3a64e";
        return "#d46c5e";
    }

    function renderMap(stations) {
        const element = document.getElementById("india-map");

        if (!element || !window.L) {
            console.error("Leaflet is unavailable.");
            return;
        }

        if (!L.markerClusterGroup) {
            element.innerHTML =
                '<div class="map-error">The station clustering library could not load. Check your internet connection and refresh.</div>';
            return;
        }

        if (map) {
            map.remove();
            map = null;
        }

        map = L.map(element, {
            scrollWheelZoom: true,
            zoomControl: true,
            preferCanvas: true
        }).setView([22.8, 79.0], 4.6);

        L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", {
            attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
            maxZoom: 18
        }).addTo(map);

        clusterGroup = L.markerClusterGroup({
            showCoverageOnHover: false,
            spiderfyOnMaxZoom: true,
            zoomToBoundsOnClick: true,
            removeOutsideVisibleBounds: false,
            animate: true,
            maxClusterRadius: 48,
            chunkedLoading: true,
            iconCreateFunction: function (cluster) {
                const count = cluster.getChildCount();
                let size = "small";

                if (count >= 50) size = "large";
                else if (count >= 15) size = "medium";

                return L.divIcon({
                    html: '<div class="station-cluster-inner"><span>' +
                        number(count) + '</span></div>',
                    className: "station-cluster station-cluster-" + size,
                    iconSize: L.point(46, 46)
                });
            }
        });

        stations.forEach(station => {
            const lat = Number(station.latitude);
            const lng = Number(station.longitude);
            const value = Number(station.pm25);
            const color = markerColor(value);

            const marker = L.circleMarker([lat, lng], {
                radius: 7,
                color: "#ffffff",
                weight: 2,
                fillColor: color,
                fillOpacity: 0.95
            });

            marker.stationData = station;

            marker.bindTooltip(
                escapeHtml(station.station_id || "Monitoring station") +
                (station.city ? " ? " + escapeHtml(station.city) : ""),
                { direction: "top", offset: [0, -7] }
            );

            marker.on("click", function () {
                selectStation(station, marker, true);
            });

            clusterGroup.addLayer(marker);
        });

        map.addLayer(clusterGroup);

        if (stations.length) {
            initialBounds = L.latLngBounds(
                stations.map(s => [Number(s.latitude), Number(s.longitude)])
            );

            map.fitBounds(initialBounds, {
                padding: [24, 24],
                maxZoom: 5
            });
        }

        setTimeout(() => map.invalidateSize(), 250);
    }


    let liveHistoryRequest = 0;

    function clearStationLiveHistory(message) {
        liveHistoryRequest += 1;

        const chart = document.getElementById("live-history-chart");
        const status = document.getElementById("live-history-status");
        const count = document.getElementById("live-history-count");
        const identity = document.getElementById("live-history-identity");
        const range = document.getElementById("live-history-range");

        if (chart) {
            chart.hidden = true;
            chart.innerHTML = "";
        }
        if (status) status.textContent = message || "Select a station to load its CPCB history.";
        if (count) count.textContent = "?";
        if (identity) {
            identity.textContent =
                "Candidate station identity has not been independently verified.";
        }
        if (range) range.textContent = "";
    }

    function renderStationLiveHistory(data) {
        const chart = document.getElementById("live-history-chart");
        const status = document.getElementById("live-history-status");
        const count = document.getElementById("live-history-count");
        const identity = document.getElementById("live-history-identity");
        const range = document.getElementById("live-history-range");

        if (!chart || !status || !count || !identity || !range) return;

        const records = Array.isArray(data.records) ? data.records : [];

        count.textContent = records.length + " readings";
        identity.textContent =
            "Candidate CPCB station: " + (data.candidate_station || "Unknown") +
            " - identity not independently verified.";

        if (!records.length) {
            chart.hidden = true;
            chart.innerHTML = "";
            status.textContent = "No stored CPCB history is available for this station yet.";
            range.textContent = "";
            return;
        }

        const points = records.map((record, index) => ({
            index,
            value: Number(record.avg_value),
            time: String(record.source_time || "Time unavailable")
        })).filter(point => Number.isFinite(point.value));

        if (!points.length) {
            chart.hidden = true;
            chart.innerHTML = "";
            status.textContent = "The stored readings do not contain valid PM2.5 values.";
            range.textContent = "";
            return;
        }

        const width = 640;
        const height = 190;
        const left = 42;
        const right = 16;
        const top = 18;
        const bottom = 30;
        const plotWidth = width - left - right;
        const plotHeight = height - top - bottom;

        const values = points.map(point => point.value);
        const minValue = Math.min(...values);
        const maxValue = Math.max(...values);
        const spread = Math.max(maxValue - minValue, 1);
        const low = Math.max(0, minValue - spread * 0.2);
        const high = maxValue + spread * 0.2;

        const x = index => points.length === 1
            ? left + plotWidth / 2
            : left + (index / (points.length - 1)) * plotWidth;

        const y = value =>
            top + ((high - value) / (high - low)) * plotHeight;

        const polyline = points.map((point, index) =>
            x(index).toFixed(1) + "," + y(point.value).toFixed(1)
        ).join(" ");

        const circles = points.map((point, index) =>
            '<circle cx="' + x(index).toFixed(1) +
            '" cy="' + y(point.value).toFixed(1) +
            '" r="4.5" fill="#27856c" stroke="#ffffff" stroke-width="2">' +
            '<title>' + point.value.toFixed(1) + ' µg/m³</title></circle>'
        ).join("");

        const grid = [0, 0.5, 1].map(fraction => {
            const gy = top + fraction * plotHeight;
            const value = high - fraction * (high - low);
            return '<line x1="' + left + '" y1="' + gy.toFixed(1) +
                '" x2="' + (width - right) + '" y2="' + gy.toFixed(1) +
                '" stroke="#e5eee9" stroke-width="1"/>' +
                '<text x="' + (left - 8) + '" y="' + (gy + 4).toFixed(1) +
                '" text-anchor="end" fill="#71838a" font-size="10">' +
                value.toFixed(0) + '</text>';
        }).join("");

        chart.innerHTML =
            '<svg viewBox="0 0 ' + width + ' ' + height +
            '" role="img" aria-label="Stored CPCB PM2.5 readings line chart">' +
            grid +
            '<polyline points="' + polyline +
            '" fill="none" stroke="#27856c" stroke-width="2.8" ' +
            'stroke-linecap="round" stroke-linejoin="round"/>' +
            circles +
            '<text x="' + left + '" y="' + (height - 7) +
            '" fill="#71838a" font-size="10">Older</text>' +
            '<text x="' + (width - right) + '" y="' + (height - 7) +
            '" text-anchor="end" fill="#71838a" font-size="10">Latest</text>' +
            '</svg>';

        chart.hidden = false;
        status.textContent =
            "Showing " + points.length + " stored CPCB PM2.5 observations.";

        range.textContent =
            "First: " + points[0].time +
            " | Latest: " + points[points.length - 1].time +
            " | Latest value: " +
            points[points.length - 1].value.toFixed(1) + " µg/m³";
    }

    async function loadStationLiveHistory(stationId) {
        const requestId = ++liveHistoryRequest;
        const status = document.getElementById("live-history-status");
        const chart = document.getElementById("live-history-chart");
        const count = document.getElementById("live-history-count");
        const range = document.getElementById("live-history-range");

        if (!stationId) {
            clearStationLiveHistory();
            return;
        }

        if (chart) {
            chart.hidden = true;
            chart.innerHTML = "";
        }
        if (count) count.textContent = "Loading";
        if (range) range.textContent = "";
        if (status) status.textContent = "Loading stored CPCB observations...";

        try {
            const response = await fetch(
                "/api/station-live-history/" + encodeURIComponent(stationId),
                { cache: "no-store" }
            );

            const data = await response.json();

            if (requestId !== liveHistoryRequest) return;

            if (response.status === 404) {
                renderStationLiveHistory(data);
                return;
            }

            if (!response.ok) {
                throw new Error(data.message || "History request failed.");
            }

            renderStationLiveHistory(data);

        } catch (error) {
            if (requestId !== liveHistoryRequest) return;

            if (chart) {
                chart.hidden = true;
                chart.innerHTML = "";
            }
            if (count) count.textContent = "Unavailable";
            if (status) {
                status.textContent =
                    "Could not load CPCB history: " + error.message;
            }
            if (range) range.textContent = "";
        }
    }

    function selectStation(station, marker, moveMap) {
        selectedStation = station;
        loadStationLiveHistory(station.station_id);

        const value = Number(station.pm25);
        const city = station.city || "City not available";
        const state = station.state || "State not available";

        document.getElementById("station-empty-state").hidden = true;
        document.getElementById("station-detail-content").hidden = false;

        setText("detail-heading", "Selected station");
        setText("detail-station-id", station.station_id || "Unknown station");
        setText("detail-location", city + ", " + state);
        setText("detail-pm25", Number.isFinite(value) ? value.toFixed(2) : "?");
        setText("detail-id-small", station.station_id);
        setText("detail-city", city);
        setText("detail-state", state);
        setText(
            "detail-coordinates",
            Number(station.latitude).toFixed(4) + ", " +
            Number(station.longitude).toFixed(4)
        );

        const link = document.getElementById("open-station-page");
        if (link) {
            link.href = "/stations?station=" +
                encodeURIComponent(station.station_id || "");
        }

        if (moveMap && map) {
            const targetZoom = Math.max(map.getZoom(), 9);

            if (marker && clusterGroup) {
                clusterGroup.zoomToShowLayer(marker, function () {
                    map.flyTo(marker.getLatLng(), targetZoom, {
                        duration: 0.8
                    });
                    marker.openTooltip();
                });
            } else {
                map.flyTo(
                    [Number(station.latitude), Number(station.longitude)],
                    targetZoom,
                    { duration: 0.8 }
                );
            }
        }

        document.querySelectorAll(".station-cluster-selected").forEach(el =>
            el.classList.remove("station-cluster-selected")
        );
    }

    function findStation() {
        const input = document.getElementById("station-map-search");
        const query = (input.value || "").trim().toLowerCase();

        if (!query) {
            input.focus();
            return;
        }

        const station = allStations.find(s =>
            String(s.station_id || "").toLowerCase() === query
        ) || allStations.find(s =>
            [
                s.station_id,
                s.city,
                s.state
            ].some(value => String(value || "").toLowerCase().includes(query))
        );

        if (!station) {
            setText("detail-heading", "No matching station");
            setText("detail-location", "Try another station ID, city or state.");
            return;
        }

        const marker = findMarker(station);
        selectStation(station, marker, true);
    }

    function findMarker(station) {
        if (!clusterGroup) return null;

        let found = null;

        clusterGroup.eachLayer(marker => {
            if (marker.stationData &&
                String(marker.stationData.station_id) === String(station.station_id)) {
                found = marker;
            }
        });

        return found;
    }

    function resetMap() {
        if (!map || !initialBounds) return;

        map.flyToBounds(initialBounds, {
            padding: [24, 24],
            maxZoom: 5,
            duration: 0.8
        });

        selectedStation = null;
        clearStationLiveHistory();

        document.getElementById("station-detail-content").hidden = true;
        document.getElementById("station-empty-state").hidden = false;
        setText("detail-heading", "Explore a station");
    }


    // --------------------------------------------------------
    // CPCB PM2.5 READINGS ? INDEPENDENT LIVE DATA SECTION
    // --------------------------------------------------------

    let cpcbReadings = [];

    function formatCpcbTime(value) {
        if (!value) return "Not available";
        return String(value);
    }

    function renderCpcbReadings() {
        const body = document.getElementById("cpcb-readings-body");
        const search = document.getElementById("cpcb-search");
        const resultCount = document.getElementById("cpcb-result-count");

        if (!body) return;

        const query = (search?.value || "").trim().toLowerCase();

        const filtered = cpcbReadings.filter(item => [
            item.station,
            item.city,
            item.state
        ].some(value => String(value || "").toLowerCase().includes(query)));

        if (resultCount) {
            resultCount.textContent =
                "Showing " + number(filtered.length) + " of " +
                number(cpcbReadings.length) + " stations";
        }

        if (!filtered.length) {
            body.innerHTML =
                '<tr><td colspan="5" class="cpcb-table-message">' +
                (cpcbReadings.length
                    ? "No stations match your search."
                    : "No PM2.5 readings are currently available.") +
                '</td></tr>';
            return;
        }

        body.innerHTML = filtered.map(item => {
            const value = Number(item.avg_value);

            return `
                <tr>
                    <td class="cpcb-station-name">${escapeHtml(item.station)}</td>
                    <td>${escapeHtml(item.city || "?")}</td>
                    <td>${escapeHtml(item.state || "?")}</td>
                    <td><span class="cpcb-reading-value">${
                        Number.isFinite(value) ? value.toFixed(1) : "?"
                    }</span><small class="cpcb-unit">\u00B5g/m\u00B3</small></td>
                    <td class="cpcb-time-cell">${escapeHtml(
                        formatCpcbTime(item.last_update)
                    )}</td>
                </tr>
            `;
        }).join("");
    }

    async function loadLiveReadings() {
        const body = document.getElementById("cpcb-readings-body");
        const refresh = document.getElementById("cpcb-refresh");

        if (!body) return;

        if (refresh) {
            refresh.disabled = true;
            refresh.classList.add("is-loading");
        }

        body.innerHTML =
            '<tr><td colspan="5" class="cpcb-table-message">' +
            'Fetching the latest available CPCB readings...' +
            '</td></tr>';

        try {
            const response = await fetch("/api/live-air-quality", {
                cache: "no-store"
            });

            const data = await response.json();

            if (!response.ok || data.status !== "ok") {
                throw new Error(data.message || "CPCB feed unavailable.");
            }

            cpcbReadings = Array.isArray(data.records) ? data.records : [];

            setText("cpcb-station-count", number(data.station_count));
            setText(
                "cpcb-source-update",
                formatCpcbTime(data.latest_source_update)
            );
            setText(
                "cpcb-fetch-time",
                " Last fetched: " + formatCpcbTime(data.fetched_at)
            );

            renderCpcbReadings();

        } catch (error) {
            body.innerHTML =
                '<tr><td colspan="5" class="cpcb-table-message cpcb-error">' +
                'CPCB readings could not be loaded. ' +
                escapeHtml(error.message) +
                ' Historical AEROVISTA data is still available.' +
                '</td></tr>';

            setText("cpcb-result-count", "Feed temporarily unavailable");
            console.error("AEROVISTA CPCB feed:", error);

        } finally {
            if (refresh) {
                refresh.disabled = false;
                refresh.classList.remove("is-loading");
            }
        }
    }

    document.addEventListener("DOMContentLoaded", function () {
        loadOverview();
        loadLiveReadings();

        const searchButton = document.getElementById("station-search-btn");
        const searchInput = document.getElementById("station-map-search");
        const resetButton = document.getElementById("reset-map");
        const locateButton = document.getElementById("locate-selected-station");
        const cpcbRefresh = document.getElementById("cpcb-refresh");
        const cpcbSearch = document.getElementById("cpcb-search");

        if (cpcbRefresh) {
            cpcbRefresh.addEventListener("click", loadLiveReadings);
        }

        if (cpcbSearch) {
            cpcbSearch.addEventListener("input", renderCpcbReadings);
        }


        if (searchButton) searchButton.addEventListener("click", findStation);

        if (searchInput) {
            searchInput.addEventListener("keydown", event => {
                if (event.key === "Enter") findStation();
            });
        }

        if (resetButton) resetButton.addEventListener("click", resetMap);

        if (locateButton) {
            locateButton.addEventListener("click", function () {
                if (!selectedStation) return;
                const marker = findMarker(selectedStation);
                selectStation(selectedStation, marker, true);
            });
        }
    });
})();
