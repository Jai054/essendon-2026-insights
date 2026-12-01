/* Static renderer for the Essendon 2026 Insights dashboard export.
 * Reads dashboard.json (trimmed Lakeview layout) + data/<dataset>.json snapshots,
 * and renders each page's widgets without any Databricks connection.
 */
(function () {
  "use strict";

  const datasetCache = new Map(); // name -> array of row objects (raw columns, coerced types)
  let DASH = null;

  function parseValue(raw) {
    if (raw === null || raw === undefined) return null;
    if (typeof raw === "number" || typeof raw === "boolean") return raw;
    if (typeof raw === "string" && raw !== "" && /^-?\d+(\.\d+)?$/.test(raw)) {
      return Number(raw);
    }
    return raw;
  }

  async function getDatasetRows(name) {
    if (datasetCache.has(name)) return datasetCache.get(name);
    const resp = await fetch(`data/${name}.json`);
    if (!resp.ok) throw new Error(`failed to load dataset ${name}: ${resp.status}`);
    const { columns, rows } = await resp.json();
    const objs = rows.map((r) => {
      const o = {};
      columns.forEach((c, i) => (o[c] = parseValue(r[i])));
      return o;
    });
    datasetCache.set(name, objs);
    return objs;
  }

  // Parses a Lakeview field expression into { col, agg, distinct }.
  // agg is null for a plain passthrough field.
  function parseFieldExpr(expr) {
    let m = expr.match(/^`([^`]+)`$/);
    if (m) return { col: m[1], agg: null };
    m = expr.match(/^(SUM|AVG|COUNT|MIN|MAX)\(DISTINCT `([^`]+)`\)$/i);
    if (m) return { col: m[2], agg: m[1].toUpperCase(), distinct: true };
    m = expr.match(/^(SUM|AVG|COUNT|MIN|MAX)\(`([^`]+)`\)$/i);
    if (m) return { col: m[2], agg: m[1].toUpperCase() };
    // SQL string literal, e.g. a constant series label: 'One Nation'
    m = expr.match(/^'((?:[^']|'')*)'$/);
    if (m) return { literal: m[1].replace(/''/g, "'"), agg: null };
    // Fallback: treat unrecognised expressions as a literal passthrough, best-effort.
    return { literal: expr, agg: null };
  }

  function aggregate(agg, vals, distinct) {
    let v = vals.filter((x) => x !== null && x !== undefined);
    if (distinct) v = Array.from(new Set(v));
    if (v.length === 0) return null;
    switch (agg) {
      case "SUM":
        return v.reduce((a, b) => a + Number(b), 0);
      case "AVG":
        return v.reduce((a, b) => a + Number(b), 0) / v.length;
      case "COUNT":
        return v.length;
      case "MIN":
        return v.reduce((a, b) => (Number(b) < Number(a) ? b : a));
      case "MAX":
        return v.reduce((a, b) => (Number(b) > Number(a) ? b : a));
      default:
        return v[0];
    }
  }

  // Resolves a widget query against its dataset's raw rows, honouring
  // disaggregated (pure projection) vs grouped aggregation, mirroring what
  // the live Lakeview dashboard does for the same query shape.
  async function resolveQueryRows(query) {
    const raw = await getDatasetRows(query.datasetName);
    const fields = query.fields.map((f) => ({ name: f.name, ...parseFieldExpr(f.expression) }));

    const fieldValue = (f, r) => (f.literal !== undefined ? f.literal : r[f.col]);

    if (query.disaggregated) {
      return raw.map((r) => {
        const o = {};
        fields.forEach((f) => (o[f.name] = fieldValue(f, r)));
        return o;
      });
    }

    const groupFields = fields.filter((f) => !f.agg);
    const aggFields = fields.filter((f) => f.agg);
    const groups = new Map();
    raw.forEach((r) => {
      const key = groupFields.map((f) => fieldValue(f, r)).join("\u0001");
      if (!groups.has(key)) groups.set(key, { base: {}, rows: [] });
      const g = groups.get(key);
      groupFields.forEach((f) => (g.base[f.name] = fieldValue(f, r)));
      g.rows.push(r);
    });
    return Array.from(groups.values()).map((g) => {
      const o = { ...g.base };
      aggFields.forEach((f) => {
        o[f.name] = aggregate(f.agg, g.rows.map((r) => r[f.col]), f.distinct);
      });
      return o;
    });
  }

  // ---------- tiny markdown ----------
  function escapeHtml(s) {
    return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function miniMarkdownInline(s) {
    s = escapeHtml(s);
    s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^\w])_([^_]+)_($|[^\w])/g, "$1<em>$2</em>$3");
    s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
    return s;
  }

  function miniMarkdown(src) {
    const lines = src.split("\n");
    const out = [];
    for (const line of lines) {
      const h = line.match(/^(#{1,6})\s+(.*)$/);
      if (h) {
        const level = Math.min(h[1].length, 3);
        out.push(`<h${level}>${miniMarkdownInline(h[2])}</h${level}>`);
      } else if (line.trim() === "") {
        continue;
      } else {
        out.push(`<p>${miniMarkdownInline(line)}</p>`);
      }
    }
    return out.join("\n");
  }

  // ---------- widget shell ----------
  function makeWidgetEl(position, extraClass) {
    const el = document.createElement("div");
    el.className = "widget" + (extraClass ? " " + extraClass : "");
    el.style.setProperty("--gx", position.x);
    el.style.setProperty("--gy", position.y);
    el.style.setProperty("--gw", position.width);
    el.style.setProperty("--gh", position.height);
    return el;
  }

  function addTitle(el, widget) {
    const frame = (widget.spec || {}).frame || {};
    if (frame.showTitle === false) return;
    const title = frame.title;
    if (!title) return;
    const t = document.createElement("div");
    t.className = "widget-title";
    t.textContent = title;
    el.appendChild(t);
  }

  function bodyEl(el) {
    const b = document.createElement("div");
    b.className = "widget-body";
    el.appendChild(b);
    return b;
  }

  function showError(el, err) {
    const e = document.createElement("div");
    e.className = "widget-error";
    e.textContent = "Could not render: " + err.message;
    el.appendChild(e);
    console.error(err);
  }

  // ---------- formatting ----------
  function formatNumber(v) {
    if (v === null || v === undefined) return "";
    if (typeof v !== "number") return String(v);
    return v.toLocaleString(undefined, { maximumFractionDigits: 2 });
  }

  function isPercentField(encodingEntry) {
    return !!(encodingEntry && encodingEntry.format && encodingEntry.format.type === "number-percent");
  }

  // ---------- renderers ----------
  function renderText(container, widget) {
    const el = makeWidgetEl(container.position, "text-widget");
    const md = document.createElement("div");
    md.className = "md";
    md.innerHTML = miniMarkdown(widget.textbox_spec || "");
    el.appendChild(md);
    return el;
  }

  async function renderCounter(container, widget) {
    const el = makeWidgetEl(container.position);
    addTitle(el, widget);
    const body = bodyEl(el);
    try {
      const q = widget.queries[0].query;
      const rows = await resolveQueryRows(q);
      const row = rows[0] || {};
      const enc = widget.spec.encodings.value;
      const target = widget.spec.encodings.target;
      const v = rows.length ? row[enc.fieldName] : null;
      const fmt = (x) => (isPercentField(enc) ? `${formatNumber(x)}%` : formatNumber(x));

      const valDiv = document.createElement("div");
      valDiv.className = "counter-value";
      valDiv.textContent = fmt(v);
      body.appendChild(valDiv);

      if (!(widget.spec.frame || {}).showTitle) {
        const label = document.createElement("div");
        label.className = "counter-label";
        label.textContent = enc.displayName || "";
        body.appendChild(label);
      }

      if (target) {
        const t = row[target.fieldName];
        const compare = document.createElement("div");
        compare.className = "counter-label";
        let line = `${target.displayName || "Comparison"}: ${fmt(t)}`;
        if (typeof v === "number" && typeof t === "number") {
          const delta = v - t;
          const sign = delta > 0 ? "+" : "";
          line += `  (${sign}${formatNumber(delta)}${isPercentField(enc) ? "%" : ""} vs)`;
        }
        compare.textContent = line;
        body.appendChild(compare);
      }
    } catch (err) {
      showError(body, err);
    }
    return el;
  }

  async function renderTable(container, widget) {
    const el = makeWidgetEl(container.position);
    addTitle(el, widget);
    const body = bodyEl(el);
    try {
      const q = widget.queries[0].query;
      const rows = await resolveQueryRows(q);
      const cols = widget.spec.encodings.columns;
      const table = document.createElement("table");
      table.className = "dash-table";
      const thead = document.createElement("thead");
      const trh = document.createElement("tr");
      cols.forEach((c) => {
        const th = document.createElement("th");
        th.textContent = c.displayName || c.fieldName;
        if (cols.length <= 2) th.classList.add("wrap");
        trh.appendChild(th);
      });
      thead.appendChild(trh);
      table.appendChild(thead);
      const tbody = document.createElement("tbody");
      rows.forEach((r) => {
        const tr = document.createElement("tr");
        cols.forEach((c) => {
          const td = document.createElement("td");
          const v = r[c.fieldName];
          td.textContent = typeof v === "number" ? formatNumber(v) : v === null ? "" : String(v);
          if (cols.length <= 2) td.classList.add("wrap");
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      body.appendChild(table);
    } catch (err) {
      showError(body, err);
    }
    return el;
  }

  async function renderPivot(container, widget) {
    const el = makeWidgetEl(container.position);
    addTitle(el, widget);
    const body = bodyEl(el);
    try {
      const q = widget.queries[0].query;
      const rows = await resolveQueryRows(q);
      const enc = widget.spec.encodings;
      const rowFields = enc.rows.map((r) => r.fieldName);
      const colFields = enc.columns.map((c) => c.fieldName);
      const valueField = enc.cell.fields[0].fieldName;
      const colorScale = enc.cell.fields[0].cellType === "color-scale";

      const rowKeys = [];
      const colKeys = [];
      const matrix = new Map();
      rows.forEach((r) => {
        const rk = rowFields.map((f) => r[f]).join(" / ");
        const ck = colFields.map((f) => r[f]).join(" / ");
        if (!rowKeys.includes(rk)) rowKeys.push(rk);
        if (!colKeys.includes(ck)) colKeys.push(ck);
        matrix.set(rk + "\u0001" + ck, r[valueField]);
      });
      colKeys.sort();

      let min = Infinity, max = -Infinity;
      matrix.forEach((v) => {
        if (typeof v === "number") {
          if (v < min) min = v;
          if (v > max) max = v;
        }
      });

      const table = document.createElement("table");
      table.className = "dash-table";
      const thead = document.createElement("thead");
      const trh = document.createElement("tr");
      trh.appendChild(document.createElement("th"));
      colKeys.forEach((ck) => {
        const th = document.createElement("th");
        th.textContent = ck;
        trh.appendChild(th);
      });
      thead.appendChild(trh);
      table.appendChild(thead);
      const tbody = document.createElement("tbody");
      rowKeys.forEach((rk) => {
        const tr = document.createElement("tr");
        const th = document.createElement("th");
        th.textContent = rk;
        th.style.textAlign = "left";
        tr.appendChild(th);
        colKeys.forEach((ck) => {
          const td = document.createElement("td");
          td.className = "pivot-cell";
          const v = matrix.get(rk + "\u0001" + ck);
          td.textContent = v === undefined || v === null ? "" : formatNumber(v);
          if (colorScale && typeof v === "number" && max > min) {
            const t = (v - min) / (max - min);
            const r = Math.round(210 * (1 - t) + 211 * t);
            const g = Math.round(230 * (1 - t) + 47 * t);
            const b = Math.round(255 * (1 - t) + 47 * t);
            td.style.background = `rgba(${r},${g},${b},0.35)`;
          }
          tr.appendChild(td);
        });
        tbody.appendChild(tr);
      });
      table.appendChild(tbody);
      body.appendChild(table);
    } catch (err) {
      showError(body, err);
    }
    return el;
  }

  function vizColor(i) {
    return getComputedStyle(document.documentElement).getPropertyValue(`--viz-${i % 6}`).trim() || "#999";
  }

  function buildVLBaseSpec(widgetType, enc, markOpts) {
    const mark = { bar: "bar", area: "area", scatter: "point", line: "line" }[widgetType] || "point";
    const encoding = {};
    const tooltip = [];

    function axisField(e, typeHint) {
      if (!e) return null;
      const type = e.scale && e.scale.type === "quantitative" ? "quantitative" : typeHint || "nominal";
      const out = { field: e.fieldName, type };
      if (e.axis && e.axis.title) out.title = e.axis.title;
      if (isPercentField(e)) out.axis = { labelExpr: "datum.value + '%'" };
      return out;
    }

    if (enc.x) {
      encoding.x = axisField(enc.x);
      tooltip.push({ field: enc.x.fieldName, type: encoding.x.type, title: enc.x.axis && enc.x.axis.title });
    }
    if (enc.y) {
      encoding.y = axisField(enc.y);
      tooltip.push({ field: enc.y.fieldName, type: encoding.y.type, title: enc.y.axis && enc.y.axis.title });
    }
    if (enc.size) {
      encoding.size = { field: enc.size.fieldName, type: "quantitative" };
      tooltip.push({ field: enc.size.fieldName, type: "quantitative" });
    }
    if (enc.color) {
      const c = enc.color;
      const isQuant = c.scale && c.scale.type === "quantitative";
      encoding.color = { field: c.fieldName, type: isQuant ? "quantitative" : "nominal", title: c.displayName || c.fieldName };
      if (c.scale && c.scale.mappings) {
        encoding.color.scale = {
          domain: c.scale.mappings.map((m) => m.value),
          range: c.scale.mappings.map((m) => m.color),
        };
      } else if (!isQuant) {
        encoding.color.scale = { range: [0, 1, 2, 3, 4, 5].map(vizColor) };
      }
      if (c.legend && c.legend.hide) encoding.color.legend = null;
      tooltip.push({ field: c.fieldName, type: encoding.color.type, title: c.displayName });

      // Lakeview's "group" bar layout means dodged (side-by-side) bars, not the
      // Vega-Lite default of stacking by color -- several bar charts here plot
      // signed values (e.g. swing points), where stacking would be meaningless.
      if (widgetType === "bar" && markOpts && markOpts.layout === "group" && !isQuant) {
        encoding.xOffset = { field: c.fieldName };
        if (encoding.y) encoding.y.stack = null;
      }
    }
    (enc.extra || []).forEach((ex) => tooltip.push({ field: ex.fieldName, title: ex.displayName }));
    encoding.tooltip = tooltip;

    const markSpec = mark === "bar" ? { type: "bar" } : mark === "line" ? { type: "line", point: true } : mark === "area" ? { type: "area", opacity: 0.6 } : { type: "point", filled: true, size: 60, opacity: 0.75 };
    if (!enc.color) markSpec.color = vizColor(0);

    const showLabels = mark === "bar" && enc.label && enc.label.show;
    return { mark: markSpec, encoding, showLabels };
  }

  async function renderChart(container, widget, widgetType) {
    const el = makeWidgetEl(container.position);
    addTitle(el, widget);
    const body = bodyEl(el);
    const chartDiv = document.createElement("div");
    chartDiv.style.width = "100%";
    chartDiv.style.height = "100%";
    body.appendChild(chartDiv);
    try {
      const q = widget.queries[0].query;
      const rows = await resolveQueryRows(q);
      const sp = widget.spec;
      const base = buildVLBaseSpec(widgetType, sp.encodings, sp.mark);
      let inner;
      if (base.showLabels) {
        inner = {
          layer: [
            { mark: base.mark, encoding: base.encoding },
            {
              mark: { type: "text", dy: -8, fontSize: 9 },
              encoding: { ...base.encoding, text: { field: sp.encodings.y.fieldName, type: "quantitative", format: ".1f" } },
            },
          ],
        };
      } else {
        inner = { mark: base.mark, encoding: base.encoding };
      }

      let spec = {
        ...inner,
        data: { values: rows },
        width: "container",
        height: "container",
        config: { autosize: { type: "fit", contains: "padding" } },
      };

      if (sp.facet) {
        spec = {
          facet: { field: sp.facet.fieldName, type: "nominal", title: null },
          columns: (sp.facet.layout && sp.facet.layout.column && sp.facet.layout.column.value) || 2,
          spec: inner,
          data: { values: rows },
          config: { autosize: { type: "fit", contains: "padding" } },
        };
      }

      await vegaEmbed(chartDiv, spec, { actions: false, renderer: "svg" });
    } catch (err) {
      showError(body, err);
    }
    return el;
  }

  async function renderCustomVega(container, widget) {
    const el = makeWidgetEl(container.position);
    addTitle(el, widget);
    const body = bodyEl(el);
    const chartDiv = document.createElement("div");
    chartDiv.style.width = "100%";
    chartDiv.style.height = "100%";
    body.appendChild(chartDiv);
    try {
      const q = widget.queries[0].query;
      const rows = await resolveQueryRows(q);
      const spec = JSON.parse(widget.spec.jsonSpec.spec);
      spec.datasets = spec.datasets || {};
      spec.datasets[spec.data.name] = rows;
      await vegaEmbed(chartDiv, spec, { actions: false, renderer: "svg" });
    } catch (err) {
      showError(body, err);
    }
    return el;
  }

  async function renderMap(container, widget) {
    const el = makeWidgetEl(container.position);
    addTitle(el, widget);
    const body = bodyEl(el);
    const mapDiv = document.createElement("div");
    mapDiv.style.width = "100%";
    mapDiv.style.height = "100%";
    mapDiv.style.minHeight = "200px";
    body.appendChild(mapDiv);
    try {
      const q = widget.queries[0].query;
      const rows = await resolveQueryRows(q);
      const enc = widget.spec.encodings;
      const latF = enc.coordinates.latitude.fieldName;
      const lonF = enc.coordinates.longitude.fieldName;
      const sizeF = enc.size && enc.size.fieldName;
      const colorF = enc.color && enc.color.fieldName;
      const isQuantColor = enc.color && enc.color.scale && enc.color.scale.type === "quantitative";
      const extra = enc.extra || [];

      const sizes = sizeF ? rows.map((r) => r[sizeF]).filter((v) => typeof v === "number") : [];
      const sMin = Math.min(...sizes, 0);
      const sMax = Math.max(...sizes, 1);

      let colorRange = null;
      if (isQuantColor) {
        const vals = rows.map((r) => r[colorF]).filter((v) => typeof v === "number");
        colorRange = [Math.min(...vals), Math.max(...vals)];
      }
      const catMap = {};
      if (enc.color && enc.color.scale && enc.color.scale.mappings) {
        enc.color.scale.mappings.forEach((m) => (catMap[m.value] = m.color));
      }

      function colorFor(r) {
        if (!colorF) return vizColor(0);
        if (isQuantColor) {
          const ramp = (enc.color.scale.colorRamp || {}).colors || {};
          const start = ramp.start || "#1565C0";
          const end = ramp.end || "#D32F2F";
          const [lo, hi] = colorRange;
          const t = hi > lo ? (r[colorF] - lo) / (hi - lo) : 0;
          return lerpColor(start, end, t);
        }
        return catMap[r[colorF]] || vizColor(0);
      }

      const map = L.map(mapDiv, { scrollWheelZoom: false });
      L.tileLayer("https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png", {
        attribution: '&copy; OpenStreetMap contributors &copy; CARTO',
        maxZoom: 19,
      }).addTo(map);

      const pts = [];
      rows.forEach((r) => {
        const lat = r[latF], lon = r[lonF];
        if (typeof lat !== "number" || typeof lon !== "number") return;
        pts.push([lat, lon]);
        const radius = sizeF && sMax > sMin ? 4 + 14 * Math.sqrt((r[sizeF] - sMin) / (sMax - sMin)) : 7;
        const marker = L.circleMarker([lat, lon], {
          radius,
          color: colorFor(r),
          fillColor: colorFor(r),
          fillOpacity: 0.75,
          weight: 1,
        }).addTo(map);
        const label = extra.map((ex) => `<strong>${ex.displayName || ex.fieldName}:</strong> ${r[ex.fieldName]}`).join("<br/>");
        const colorLabel = colorF ? `<br/>${enc.color.displayName || colorF}: ${r[colorF]}` : "";
        marker.bindPopup(label + colorLabel);
      });
      if (pts.length) map.fitBounds(pts, { padding: [16, 16] });
      else map.setView([-37.75, 144.9], 13);

      if (!isQuantColor && Object.keys(catMap).length) {
        const legend = document.createElement("div");
        legend.className = "map-legend";
        legend.innerHTML = Object.entries(catMap)
          .map(([k, c]) => `<div><span class="swatch" style="background:${c}"></span>${k}</div>`)
          .join("");
        body.appendChild(legend);
      }
    } catch (err) {
      showError(body, err);
    }
    return el;
  }

  function lerpColor(a, b, t) {
    const pa = hexToRgb(a), pb = hexToRgb(b);
    const r = Math.round(pa[0] + (pb[0] - pa[0]) * t);
    const g = Math.round(pa[1] + (pb[1] - pa[1]) * t);
    const bch = Math.round(pa[2] + (pb[2] - pa[2]) * t);
    return `rgb(${r},${g},${bch})`;
  }
  function hexToRgb(hex) {
    const h = hex.replace("#", "");
    const n = parseInt(h.length === 3 ? h.split("").map((c) => c + c).join("") : h, 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }

  async function renderSankey(container, widget) {
    const el = makeWidgetEl(container.position);
    addTitle(el, widget);
    const body = bodyEl(el);
    try {
      const q = widget.queries[0].query;
      const rows = await resolveQueryRows(q);
      const enc = widget.spec.encodings;
      const [s0, s1] = enc.stages;
      const valueField = enc.value.fieldName;

      const nodeNames = [];
      const nodeIndex = new Map();
      function idx(stagePrefix, name) {
        const key = stagePrefix + ":" + name;
        if (!nodeIndex.has(key)) {
          nodeIndex.set(key, nodeNames.length);
          nodeNames.push(name);
        }
        return nodeIndex.get(key);
      }
      const links = rows
        .filter((r) => typeof r[valueField] === "number" && r[valueField] > 0)
        .map((r) => ({
          source: idx("s0", r[s0.fieldName]),
          target: idx("s1", r[s1.fieldName]),
          value: r[valueField],
        }));

      const width = body.clientWidth || 500;
      const height = Math.max(body.clientHeight, 260);
      const svg = d3.select(body).append("svg").attr("viewBox", `0 0 ${width} ${height}`).attr("width", "100%").attr("height", "100%");

      const sankeyGen = d3
        .sankey()
        .nodeId((d) => d.index)
        .nodeWidth(14)
        .nodePadding(12)
        .extent([[1, 10], [width - 1, height - 10]]);

      const graph = sankeyGen({
        nodes: nodeNames.map((n, i) => ({ index: i, name: n })),
        links: links.map((l) => ({ ...l })),
      });

      svg
        .append("g")
        .selectAll("rect")
        .data(graph.nodes)
        .join("rect")
        .attr("x", (d) => d.x0)
        .attr("y", (d) => d.y0)
        .attr("width", (d) => d.x1 - d.x0)
        .attr("height", (d) => d.y1 - d.y0)
        .attr("fill", (d, i) => vizColor(i));

      svg
        .append("g")
        .attr("fill", "none")
        .selectAll("path")
        .data(graph.links)
        .join("path")
        .attr("d", d3.sankeyLinkHorizontal())
        .attr("stroke", "#999")
        .attr("stroke-opacity", 0.35)
        .attr("stroke-width", (d) => Math.max(1, d.width));

      svg
        .append("g")
        .style("font-size", "10px")
        .selectAll("text")
        .data(graph.nodes)
        .join("text")
        .attr("x", (d) => (d.x0 < width / 2 ? d.x1 + 6 : d.x0 - 6))
        .attr("y", (d) => (d.y0 + d.y1) / 2)
        .attr("dy", "0.35em")
        .attr("text-anchor", (d) => (d.x0 < width / 2 ? "start" : "end"))
        .attr("fill", "currentColor")
        .text((d) => d.name);
    } catch (err) {
      showError(body, err);
    }
    return el;
  }

  // ---------- dispatch ----------
  async function renderWidgetLayout(layoutItem) {
    const widget = layoutItem.widget;
    const position = layoutItem.position;
    const container = { position };
    if (widget.textbox_spec !== undefined) return renderText(container, widget);

    const type = widget.spec && widget.spec.widgetType;
    switch (type) {
      case "counter":
        return renderCounter(container, widget);
      case "table":
        return renderTable(container, widget);
      case "pivot":
        return renderPivot(container, widget);
      case "bar":
      case "scatter":
      case "area":
      case "line":
        return renderChart(container, widget, type);
      case "custom-vega-viz":
        return renderCustomVega(container, widget);
      case "symbol-map":
        return renderMap(container, widget);
      case "sankey":
        return renderSankey(container, widget);
      default: {
        const el = makeWidgetEl(position);
        addTitle(el, widget);
        const body = bodyEl(el);
        showError(body, new Error(`unsupported widget type: ${type}`));
        return el;
      }
    }
  }

  function applyTheme(theme) {
    const root = document.documentElement;
    const pick = (v) => (v && typeof v === "object" ? v : null);
    const set = (name, key) => {
      const v = pick(theme[key]);
      if (!v) return;
      // inline style wins over the prefers-color-scheme media query in theme.css;
      // emulate both modes by keying off the same media query here.
      const mq = window.matchMedia("(prefers-color-scheme: dark)");
      const apply = () => root.style.setProperty(name, mq.matches ? v.dark : v.light);
      apply();
      mq.addEventListener("change", apply);
    };
    set("--canvas-bg", "canvasBackgroundColor");
    set("--widget-bg", "widgetBackgroundColor");
    set("--font-color", "fontColor");
    set("--selection-color", "selectionColor");
    if (Array.isArray(theme.visualizationColors)) {
      theme.visualizationColors.forEach((c, i) => root.style.setProperty(`--viz-${i}`, c));
    }
    if (theme.widgetHeaderAlignment) {
      root.style.setProperty("--header-align", theme.widgetHeaderAlignment.toLowerCase());
    }
  }

  async function loadDashboard() {
    if (DASH) return DASH;
    const resp = await fetch("dashboard.json");
    DASH = await resp.json();
    applyTheme(DASH.theme || {});
    return DASH;
  }

  window.renderPage = async function renderPage(pageName) {
    const dash = await loadDashboard();
    const page = dash.pages.find((p) => p.name === pageName);
    const root = document.getElementById("page-root");
    if (!page) {
      root.textContent = "Page not found.";
      return;
    }
    const els = await Promise.all(page.layout.map((item) => renderWidgetLayout(item)));
    els.forEach((el) => root.appendChild(el));
  };
})();
