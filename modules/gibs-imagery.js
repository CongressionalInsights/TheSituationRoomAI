// Product ranges and retirement dates: https://forum.earthdata.nasa.gov/viewtopic.php?t=5228
export const GIBS_LAYERS = {
  'gibs-viirs': {
    id: 'VIIRS_NOAA20_CorrectedReflectance_TrueColor',
    label: 'NOAA-20 VIIRS True Color',
    dateStart: '2018-01-05',
    format: 'jpg',
    maxZoom: 9,
    matrixSet: 'GoogleMapsCompatible_Level9'
  },
  'gibs-modis-terra': {
    id: 'MODIS_Terra_CorrectedReflectance_TrueColor',
    label: 'MODIS Terra True Color (archive)',
    archiveStart: '2000-02-24',
    archiveEnd: '2026-12-01',
    format: 'jpg',
    maxZoom: 9,
    matrixSet: 'GoogleMapsCompatible_Level9'
  },
  'gibs-modis-aqua': {
    id: 'MODIS_Aqua_CorrectedReflectance_TrueColor',
    label: 'MODIS Aqua True Color',
    format: 'jpg',
    maxZoom: 9,
    matrixSet: 'GoogleMapsCompatible_Level9'
  },
  'gibs-nightlights': {
    id: 'VIIRS_Black_Marble',
    label: 'VIIRS Black Marble',
    format: 'png',
    maxZoom: 8,
    matrixSet: 'GoogleMapsCompatible_Level8',
    defaultDate: '2016-01-01'
  },
  'gibs-daynight': {
    id: 'VIIRS_NOAA20_DayNightBand_At_Sensor_Radiance',
    label: 'NOAA-20 VIIRS Day/Night Band',
    dateStart: '2024-03-25',
    format: 'png',
    maxZoom: 8,
    matrixSet: 'GoogleMapsCompatible_Level8'
  },
  'gibs-viirs-snpp-archive': {
    id: 'VIIRS_SNPP_CorrectedReflectance_TrueColor',
    label: 'Suomi NPP VIIRS True Color (archive)',
    archiveStart: '2015-11-24',
    archiveEnd: '2026-11-02',
    format: 'jpg',
    maxZoom: 9,
    matrixSet: 'GoogleMapsCompatible_Level9'
  },
  'gibs-daynight-snpp-archive': {
    id: 'VIIRS_SNPP_DayNightBand_At_Sensor_Radiance',
    label: 'Suomi NPP VIIRS Day/Night Band (archive)',
    archiveStart: '2020-11-18',
    archiveEnd: '2026-11-02',
    format: 'png',
    maxZoom: 8,
    matrixSet: 'GoogleMapsCompatible_Level8'
  }
};


export function getGibsLayer(key) {
  return Object.hasOwn(GIBS_LAYERS, key) ? GIBS_LAYERS[key] : GIBS_LAYERS['gibs-viirs'];
}

export function getGibsDefaultDate(layer, yesterday) {
  return layer.archiveEnd || layer.defaultDate || yesterday;
}

export function getGibsDateBounds(layer, today) {
  return { min: layer.archiveStart || layer.dateStart || '2014-10-01', max: layer.archiveEnd || today };
}

export function storedGibsDate(layer, sourceId, date, today) {
  const { min, max } = getGibsDateBounds(layer, today);
  return sourceId === layer.id && /^\d{4}-\d{2}-\d{2}$/.test(date) && date >= min && date <= max ? date : '';
}

export async function findRecentGibsDate(yesterday, probe, isCurrent) {
  const date = new Date(`${yesterday}T00:00:00Z`);
  for (let i = 0; i < 8 && isCurrent(); i += 1) {
    const candidate = date.toISOString().slice(0, 10);
    const available = await probe(candidate);
    if (!isCurrent()) return '';
    if (available) return candidate;
    date.setUTCDate(date.getUTCDate() - 1);
  }
  return '';
}
