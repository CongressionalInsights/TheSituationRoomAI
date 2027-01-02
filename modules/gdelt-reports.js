const codes = {14: 'Protest', 18: 'Assault', 19: 'Fight', 20: 'Unconventional mass violence'};
const utc = stamp => stamp.replace(/^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)00$/, '$1-$2-$3T$4:$5Z');

function popup(rows) {
  const root = document.createElement('div');
  root.style.cssText = 'max-height:180px;overflow:auto;overflow-wrap:anywhere';
  root.textContent = 'GDELT coded reports · reports may overlap';
  for (const r of rows) {
    const line = document.createElement('p');
    const area = ['2','5'].includes(r.precision) ? 'Region centroid' : 'Locality';
    line.textContent = area + ' · ' + codes[r.code] + ' · event date ' + r.day +
      ' · collected ' + utc(r.collected) + ' ';
    const url = new URL(r.url);
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
      const link = document.createElement('a');
      link.href = url.href;
      link.textContent = url.hostname;
      link.target = '_blank';
      link.rel = 'noopener noreferrer';
      line.append(link);
    }
    root.append(line);
  }
  return root;
}

export function attachReports(map, path) {
  const toggle = document.getElementById('gdeltReports');
  const label = document.getElementById('gdeltCoverage');
  if (!toggle || !label) return;
  toggle.checked = false;
  const group = window.L.layerGroup();
  let generation = 0;
  let timer;
  function display(data) {
    group.clearLayers();
    if (!data.batches.length) {
      label.textContent = 'Unavailable · no verified batches';
      return;
    }
    const newest = utc(data.batches[0]);
    const now = Date.now();
    const ttl = 180 * 60000;
    const visible = data.batches.filter(stamp => {
      const age = now - Date.parse(utc(stamp));
      return age >= 0 && age < ttl;
    });
    const hidden = data.batches.filter(stamp => !visible.includes(stamp));
    if (!visible.length) {
      label.textContent = 'Stale or invalid · last collection ' + newest + ' · hidden';
      return;
    }
    const places = new Map();
    for (const row of data.rows) {
      if (!visible.includes(row.collected)) continue;
      const key = row.lat + ',' + row.lon;
      if (!places.has(key)) places.set(key, []);
      places.get(key).push(row);
    }
    for (const rows of places.values()) {
      const {lat, lon} = rows[0];
      const marker = window.L.circleMarker([lat, lon], {radius: 7, color: '#f97316', fillOpacity: 0.65})
        .addTo(group);
      marker.bindPopup(() => {
        // Leaflet measures content before adding its margins and auto-pan padding.
        const width = map.getContainer().clientWidth;
        marker.getPopup().options.maxWidth = Math.max(1, Math.min(300, width - 72));
        return popup(rows);
      }, { className: 'gdelt-popup', minWidth: 1 });
    }
    label.textContent = 'Sample · ' + visible.length + '/4 quarter-hours · collected ' +
      utc(visible[visible.length - 1]) + ' through ' +
      utc(visible[0]) + ' · dates in the last 7 UTC calendar days at build · ' + places.size + (places.size === 1 ? ' location' : ' locations') +
      (hidden.length ? ' · stale or invalid, hidden ' + hidden.map(utc).join(', ') : '') +
      (data.gaps.length ? ' · missing ' + data.gaps.map(utc).join(', ') : '') +
      (data.dropped ? ' · excluded rows ' + data.dropped : '') +
      (data.truncated ? ' · capped at 500 reports' : '');
    clearTimeout(timer);
    const expiry = Math.min(...visible.map(stamp => Date.parse(utc(stamp)) + ttl));
    timer = setTimeout(() => display(data), Math.max(0, expiry - Date.now()));
  }
  toggle.addEventListener('change', async () => {
    const current = ++generation;
    clearTimeout(timer);
    group.remove();
    group.clearLayers();
    label.textContent = '';
    if (!toggle.checked) return;
    label.textContent = 'Loading sample…';
    try {
      const response = await fetch(path, {
        cache: 'no-store', credentials: 'omit', redirect: 'error', signal: AbortSignal.timeout(8000)
      });
      if (!response.ok) throw new Error();
      const data = await response.json();
      if (current !== generation) return;
      display(data);
      group.addTo(map);
    } catch {
      if (current !== generation) return;
      group.clearLayers();
      label.textContent = 'Recent reports unavailable';
    }
  });
}
