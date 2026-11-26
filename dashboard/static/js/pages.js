(function () {
    const $ = id => document.getElementById(id);
    const fmt = value => Number(value || 0).toLocaleString("en-IN");
    const dateFmt = value => value ? new Date(value).toLocaleString("en-IN") : "?";
    let chart = null;

    async function getJSON(url) {
        const response = await fetch(url);
        const data = await response.json();
        if (!response.ok) throw new Error(data.error || "Request failed: " + response.status);
        return data;
    }
    function status(id, message) { if ($(id)) $(id).textContent = message; }
    function chartMessage(id, message) {
        if ($(id)) $(id).innerHTML = '<div class="empty-state">' + safe(message) + '</div>';
    }
    function safe(value) {
        return String(value == null ? "" : value).replace(/[&<>"']/g, c => ({
            "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"
        })[c]);
    }
    function drawLine(id, labels, values, label) {
        if (!window.Chart || !$(id)) return;
        if (chart) chart.destroy();
        $(id).innerHTML = '<canvas></canvas>';
        chart = new Chart($(id).querySelector("canvas"), {
            type:"line",
            data:{labels:labels,datasets:[{
                label:label,data:values,borderColor:"#1a9b8a",
                backgroundColor:"rgba(26,155,138,.12)",fill:true,
                tension:.25,pointRadius:0,pointHoverRadius:4,borderWidth:2
            }]},
            options:{
                responsive:true,maintainAspectRatio:false,
                interaction:{intersect:false,mode:"index"},
                plugins:{legend:{display:false}},
                scales:{
                    x:{ticks:{maxTicksLimit:8,color:"#82918f"},grid:{display:false}},
                    y:{title:{display:true,text:"PM2.5 (\u00B5g/m\u00B3)"},ticks:{color:"#82918f"},grid:{color:"#edf2ef"}}
                }
            }
        });
    }
    function drawBars(id, labels, values) {
        if (!window.Chart || !$(id)) return;
        if (chart) chart.destroy();
        $(id).innerHTML = '<canvas></canvas>';
        chart = new Chart($(id).querySelector("canvas"), {
            type:"bar",
            data:{labels:labels,datasets:[{
                label:"Average PM2.5",data:values,
                backgroundColor:"#56b99e",borderRadius:4
            }]},
            options:{
                indexAxis:"y",responsive:true,maintainAspectRatio:false,
                plugins:{legend:{display:false}},
                scales:{
                    x:{title:{display:true,text:"Average PM2.5 (\u00B5g/m\u00B3)"},ticks:{color:"#82918f"},grid:{color:"#edf2ef"}},
                    y:{ticks:{color:"#536b6b",font:{size:10}},grid:{display:false}}
                }
            }
        });
    }

    async function loadStationDirectory(selectId) {
        const data = await getJSON("/api/stations");
        const select = $(selectId);
        if (!select) return;
        const stations = data.stations || [];
        select.innerHTML = '<option value="">Choose a station...</option>';
        stations.forEach(s => {
            const option = document.createElement("option");
            option.value = s.station_id;
            option.textContent = s.station_id + (s.city ? " ? " + s.city : "") + (s.state ? ", " + s.state : "");
            select.appendChild(option);
        });
        return stations;
    }

    function drawStationCombinedChart(history, liveRecords) {
        if (!window.Chart || !$("station-chart")) return;
        if (chart) chart.destroy();

        const points = new Map();

        const addPoint = (rawTime, series, rawValue) => {
            const time = new Date(rawTime).getTime();
            const value = Number(rawValue);

            if (!Number.isFinite(time) || !Number.isFinite(value)) return;

            if (!points.has(time)) {
                points.set(time, { historical: null, live: null });
            }

            points.get(time)[series] = value;
        };

        history.forEach(row =>
            addPoint(row.Timestamp, "historical", row.PM2_5_Current)
        );

        liveRecords.forEach(row =>
            addPoint(row.source_time, "live", row.avg_value)
        );

        const ordered = Array.from(points.entries())
            .sort((a, b) => a[0] - b[0]);

        const labels = ordered.map(([time]) => dateFmt(time));
        const historicalValues = ordered.map(([, values]) => values.historical);
        const liveValues = ordered.map(([, values]) => values.live);

        $("station-chart").innerHTML = '<canvas></canvas>';

        chart = new Chart($("station-chart").querySelector("canvas"), {
            type: "line",
            data: {
                labels: labels,
                datasets: [
                    {
                        label: "Historical dataset PM2.5",
                        data: historicalValues,
                        borderColor: "#1a9b8a",
                        backgroundColor: "rgba(26,155,138,.08)",
                        fill: false,
                        tension: .25,
                        pointRadius: 0,
                        pointHoverRadius: 4,
                        borderWidth: 2,
                        spanGaps: false
                    },
                    {
                        label: "Live CPCB PM2.5 (stored observations)",
                        data: liveValues,
                        borderColor: "#4776d0",
                        backgroundColor: "rgba(71,118,208,.08)",
                        fill: false,
                        tension: .25,
                        pointRadius: 3,
                        pointHoverRadius: 5,
                        borderWidth: 2,
                        spanGaps: false
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: { intersect: false, mode: "index" },
                plugins: {
                    legend: { display: true, position: "top" }
                },
                scales: {
                    x: {
                        ticks: { maxTicksLimit: 8, color: "#82918f" },
                        grid: { display: false }
                    },
                    y: {
                        title: {
                            display: true,
                            text: "PM2.5 (\u00B5g/m\u00B3)"
                        },
                        ticks: { color: "#82918f" },
                        grid: { color: "#edf2ef" }
                    }
                }
            }
        });
    }

    async function initStations() {
        try {
            const stations = await loadStationDirectory("station-select");
            status("station-status", stations.length + " stations available. Select one to inspect historical and available CPCB observations.");
        } catch (e) {
            status("station-status", "Could not load stations: " + e.message);
        }

        if ($("load-station")) {
            $("load-station").addEventListener("click", loadStation);
        }
    }

    async function loadStation() {
        const id = $("station-select").value;

        if (!id) {
            status("station-status", "Please choose a station first.");
            return;
        }

        status("station-status", "Loading historical and CPCB station records...");

        try {
            const data = await getJSON("/api/station/" + encodeURIComponent(id));
            const s = data.summary;

            $("station-records").textContent = fmt(s.records_returned);
            $("station-mean").textContent = Number(s.mean_pm25).toFixed(2);
            $("station-max").textContent = Number(s.maximum_pm25).toFixed(2);

            const history = data.history || [];
            let liveData = null;
            let liveError = "";

            try {
                liveData = await getJSON(
                    "/api/station-live-history/" + encodeURIComponent(id)
                );
            } catch (e) {
                liveError = e.message;
            }

            const liveRecords =
                liveData && Array.isArray(liveData.records)
                    ? liveData.records
                    : [];

            drawStationCombinedChart(history, liveRecords);

            let message =
                "Historical: " + history.length +
                " observations; stored CPCB: " + liveRecords.length +
                " observations.";

            if (liveRecords.length && liveData.identity_status !== "verified") {
                message +=
                    " CPCB match is a candidate and has not been independently verified (" +
                    (liveData.candidate_station || "candidate station") + ").";
            } else if (!liveRecords.length && liveError) {
                message += " Live CPCB series unavailable for this station: " +
                    liveError + ".";
            } else if (!liveRecords.length) {
                message += " No stored live CPCB observations are currently available.";
            }

            status("station-status", message);

        } catch (e) {
            status("station-status", "Could not load station: " + e.message);
        }
    }

    async function initCompare() {
        if ($("load-comparison")) $("load-comparison").addEventListener("click", loadCompare);
        await loadCompare();
    }
    async function loadCompare() {
        const level = $("compare-level").value;
        const limit = $("compare-limit").value;
        status("compare-status", "Calculating regional averages...");
        try {
            const data = await getJSON("/api/compare?level=" + level + "&limit=" + limit);
            const rows = data.results || [];
            if (!rows.length) {
                chartMessage("comparison-chart", "No regional records were returned.");
                $("comparison-rows").innerHTML = '<tr><td colspan="4">No results</td></tr>';
                status("compare-status", "No matching regions found.");
                return;
            }
            drawBars("comparison-chart",
                rows.slice().reverse().map(x => x.name),
                rows.slice().reverse().map(x => x.mean_pm25));
            $("comparison-rows").innerHTML = rows.map(x =>
                "<tr><td><strong>" + safe(x.name) + "</strong></td><td>" +
                Number(x.mean_pm25).toFixed(2) + "</td><td>" + fmt(x.records) +
                "</td><td>" + fmt(x.stations) + "</td></tr>"
            ).join("");
            status("compare-status", rows.length + " " + level + " results loaded from historical dataset records.");
        } catch (e) { status("compare-status", "Comparison failed: " + e.message); }
    }


    function drawForecastHistory(history, prediction, targetTime) {
        const container = $("forecast-history-chart");
        if (!container) return;

        if (!window.Chart) {
            container.innerHTML = '<div class="empty-state">Chart.js is unavailable. Historical readings are still shown in the table.</div>';
            return;
        }

        if (chart) chart.destroy();

        const records = (history || [])
            .filter(x => x.Timestamp && Number.isFinite(Number(x.PM2_5_Current)))
            .slice(-30);

        if (!records.length) {
            container.innerHTML = '<div class="empty-state">No historical readings were returned for this station.</div>';
            return;
        }

        const labels = records.map(x => dateFmt(x.Timestamp));
        const actualValues = records.map(x => Number(x.PM2_5_Current));

        labels.push(dateFmt(targetTime));
        actualValues.push(null);

        const predictedValues = records.map(() => null);
        predictedValues.push(Number(prediction));

        container.innerHTML = '<canvas></canvas>';

        chart = new Chart(container.querySelector("canvas"), {
            type: "line",
            data: {
                labels: labels,
                datasets: [
                    {
                        label: "Historical recorded PM2.5",
                        data: actualValues,
                        borderColor: "#1a9b8a",
                        backgroundColor: "rgba(26,155,138,.10)",
                        fill: true,
                        tension: .25,
                        pointRadius: 2,
                        pointHoverRadius: 5,
                        borderWidth: 2,
                        spanGaps: false
                    },
                    {
                        label: "Model prediction",
                        data: predictedValues,
                        borderColor: "#e59b39",
                        backgroundColor: "#e59b39",
                        pointRadius: 6,
                        pointHoverRadius: 8,
                        showLine: false
                    }
                ]
            },
            options: {
                responsive: true,
                maintainAspectRatio: false,
                interaction: { intersect: false, mode: "index" },
                plugins: {
                    legend: { display: true, position: "bottom" }
                },
                scales: {
                    x: {
                        ticks: { maxTicksLimit: 8, color: "#82918f" },
                        grid: { display: false }
                    },
                    y: {
                        title: { display: true, text: "PM2.5 (\u00B5g/m\u00B3)" },
                        ticks: { color: "#82918f" },
                        grid: { color: "#edf2ef" }
                    }
                }
            }
        });
    }

    async function loadForecastHistory(stationId, prediction, targetTime) {
        const data = await getJSON("/api/station/" + encodeURIComponent(stationId));
        const summary = data.summary || {};
        const history = data.history || [];

        const valid = history.filter(x =>
            Number.isFinite(Number(x.PM2_5_Current)) && x.Timestamp
        );

        const latest = valid.length ? valid[valid.length - 1] : null;

        status("historical-last-value",
            latest ? Number(latest.PM2_5_Current).toFixed(2) + " \u00B5g/m\u00B3" : "Unavailable");

        status("historical-last-time",
            latest ? dateFmt(latest.Timestamp) : "No historical observation returned");

        status("historical-average",
            Number.isFinite(Number(summary.mean_pm25))
                ? Number(summary.mean_pm25).toFixed(2) + " \u00B5g/m\u00B3"
                : "Unavailable");

        status("historical-maximum",
            Number.isFinite(Number(summary.maximum_pm25))
                ? Number(summary.maximum_pm25).toFixed(2) + " \u00B5g/m\u00B3"
                : "Unavailable");

        const rows = valid.slice(-12).reverse();

        $("forecast-history-rows").innerHTML = rows.length
            ? rows.map(x =>
                "<tr><td>" + safe(dateFmt(x.Timestamp)) +
                "</td><td><strong>" + Number(x.PM2_5_Current).toFixed(2) +
                "</strong></td><td>Historical observation</td></tr>"
              ).join("")
            : '<tr><td colspan="3">No historical readings available.</td></tr>';

        status("forecast-history-count",
            "Showing the latest " + rows.length +
            " readings in the table. The chart displays up to 30 historical observations.");

        drawForecastHistory(valid, prediction, targetTime);
    }

    async function initForecast() {
        try {
            const stations = await loadStationDirectory("forecast-station");
            status("forecast-status", stations.length + " stations available. Select a station to generate a one-hour estimate.");
        } catch (e) { status("forecast-status", "Could not load stations: " + e.message); }
        if ($("run-forecast")) $("run-forecast").addEventListener("click", runForecast);
        if ($("run-live-forecast")) $("run-live-forecast").addEventListener("click", runLiveForecast);
    }
    async function runForecast() {
        const id = $("forecast-station").value;
        if (!id) { status("forecast-status", "Please select a station first."); return; }
        status("forecast-status", "Running the V4 model...");
        try {
            const data = await getJSON("/api/forecast/" + encodeURIComponent(id));
            $("forecast-value").innerHTML = safe(Number(data.prediction).toFixed(2)) + ' <small>\u00B5g/m\u00B3</small>';
            $("forecast-station-name").textContent = data.station_id;
            $("forecast-observation").textContent = dateFmt(data.latest_observation);
            $("forecast-target").textContent = dateFmt(data.prediction_target_time);
            $("forecast-cadence").textContent = data.cadence_minutes + " minutes";
            $("forecast-model-name").textContent = data.model + " ? " + data.forecast_horizon + " ? " + data.data_type;
            const features = data.input_features || {};
            $("forecast-features").innerHTML = Object.entries(features).map(([key,value]) =>
                "<tr><td>" + safe(key) + "</td><td>" + safe(value) + "</td></tr>"
            ).join("");
            status("forecast-status", data.negative_prediction_warning ?
                "Prediction returned with a negative-value warning. Interpret with caution." :
                "Prediction generated successfully. Loading historical station readings...");

            try {
                await loadForecastHistory(id, data.prediction, data.prediction_target_time);
                status("forecast-status",
                    "Prediction and historical readings loaded. Historical observations are separate from the model estimate.");
            } catch (historyError) {
                status("forecast-status",
                    "Prediction generated, but historical readings could not be loaded: " + historyError.message);
            }
        } catch (e) { status("forecast-status", "Forecast unavailable: " + e.message); }
    }


    async function runLiveForecast() {
        const id = $("forecast-station").value;

        if (!id) {
            status("live-forecast-status", "Please select a station first.");
            return;
        }

        const result = $("live-forecast-result");
        result.hidden = true;
        status("live-forecast-status", "Checking recent CPCB observations...");

        try {
            const response = await fetch(
                "/api/live-experimental-forecast/" + encodeURIComponent(id)
            );

            const data = await response.json();

            if (response.status === 409) {
                status(
                    "live-forecast-status",
                    data.message + " Available: " +
                    (data.readings_available ?? "?") +
                    ". Required: " + (data.readings_required ?? 4) + "."
                );
                return;
            }

            if (!response.ok) {
                throw new Error(data.error || data.message || "Request failed: " + response.status);
            }

            $("live-forecast-value").innerHTML =
                safe(Number(data.prediction).toFixed(2)) +
                ' <small>\u00B5g/m\u00B3</small>';

            $("live-forecast-station").textContent = data.candidate_station;
            $("live-forecast-observation").textContent =
                dateFmt(data.latest_live_observation);
            $("live-forecast-target").textContent =
                dateFmt(data.prediction_target_time);
            $("live-forecast-inputs").textContent =
                "4 consecutive hourly readings";

            $("live-forecast-warning").textContent =
                data.identity_warning + " Prediction accuracy has not been independently validated.";

            result.hidden = false;

            status(
                "live-forecast-status",
                "Experimental estimate generated. Do not treat it as an official forecast."
            );

        } catch (e) {
            status("live-forecast-status", "Live estimate unavailable: " + e.message);
        }
    }

    async function initPerformance() {
        try {
            const data = await getJSON("/api/performance");
            const metrics = data.metrics || [];
            $("metrics-rows").innerHTML = metrics.map(m =>
                "<tr><td>" + safe(m.dataset) + "</td><td>" + safe(m.group) +
                "</td><td>" + safe(m.model) + "</td><td>" + fmt(m.rows) +
                "</td><td>" + Number(m.MAE).toFixed(3) + "</td><td>" +
                Number(m.RMSE).toFixed(3) + "</td><td>" + Number(m.R2).toFixed(4) +
                "</td></tr>"
            ).join("");
            $("report-summary").innerHTML = "<pre>" + safe(JSON.stringify(data.report, null, 2)) + "</pre>";
            status("performance-status", metrics.length + " evaluation metric rows loaded from the project report.");
        } catch (e) {
            status("performance-status", "Could not load model performance: " + e.message);
        }
    }

    document.addEventListener("DOMContentLoaded", () => {
        if ($("station-select")) initStations();
        if ($("compare-level")) initCompare();
        if ($("forecast-station")) initForecast();
        if ($("metrics-rows")) initPerformance();
    });
})();
