import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { findRecentGibsDate, getGibsDateBounds, getGibsDefaultDate, getGibsLayer, storedGibsDate } from '../../public/modules/gibs-imagery.js';

const today = '2026-12-10';
const yesterday = '2026-12-09';
const live = getGibsLayer('gibs-viirs');
const night = getGibsLayer('gibs-daynight');
const terra = getGibsLayer('gibs-modis-terra');
const suomi = getGibsLayer('gibs-viirs-snpp-archive');

test('daily choices resolve NOAA-20 with provider-compatible tile formats', async () => {
  assert.deepEqual([live.id, live.format, live.matrixSet], [
    'VIIRS_NOAA20_CorrectedReflectance_TrueColor', 'jpg', 'GoogleMapsCompatible_Level9'
  ]);
  assert.deepEqual([night.id, night.format, night.matrixSet], [
    'VIIRS_NOAA20_DayNightBand_At_Sensor_Radiance', 'png', 'GoogleMapsCompatible_Level8'
  ]);
  assert.equal(getGibsDefaultDate(live, yesterday), yesterday);
  assert.deepEqual(getGibsDateBounds(live, today), { min: '2018-01-05', max: today });
  assert.deepEqual(getGibsDateBounds(night, today), { min: '2024-03-25', max: today });
  assert.equal(storedGibsDate(night, night.id, '2024-03-24', today), '');
  const dates = [];
  const date = await findRecentGibsDate(yesterday, async day => {
    dates.push(day);
    return day === '2026-12-08';
  }, () => true);
  assert.equal(date, '2026-12-08');
  assert.deepEqual(dates, ['2026-12-09', '2026-12-08']);
});

test('archive selection starts within coverage after the live probe can no longer reach it', () => {
  for (const [key, id, min, max] of [
    ['gibs-modis-terra', 'MODIS_Terra_CorrectedReflectance_TrueColor', '2000-02-24', '2026-12-01'],
    ['gibs-viirs-snpp-archive', 'VIIRS_SNPP_CorrectedReflectance_TrueColor', '2015-11-24', '2026-11-02'],
    ['gibs-daynight-snpp-archive', 'VIIRS_SNPP_DayNightBand_At_Sensor_Radiance', '2020-11-18', '2026-11-02']
  ]) {
    const layer = getGibsLayer(key);
    assert.equal(layer.id, id);
    assert.equal(getGibsDefaultDate(layer, yesterday), max);
    assert.deepEqual(getGibsDateBounds(layer, today), { min, max });
    assert.equal(storedGibsDate(layer, id, min, today), min);
    assert.equal(storedGibsDate(layer, id, yesterday, today), '');
    const html = readFileSync(new URL('../../public/index.html', import.meta.url), 'utf8');
    for (const attr of ['data-basemap', 'data-imagery-basemap']) {
      assert.match(html.split('\n').find(line => line.includes(`${attr}="${key}"`)), /archive through|archive \(through/i);
    }
  }
});

test('cached dates cannot cross from an archive, old setting, or other instrument to a live layer', () => {
  assert.equal(storedGibsDate(live, '', '2026-11-02', today), '');
  assert.equal(storedGibsDate(live, suomi.id, '2026-11-02', today), '');
  assert.equal(storedGibsDate(live, terra.id, '2026-12-01', today), '');
  assert.equal(storedGibsDate(live, night.id, '2026-12-09', today), '');
  assert.equal(storedGibsDate(live, live.id, '2026-12-08', today), '2026-12-08');
});

test('the latest imagery lookup stops after eight consecutive unavailable dates', async () => {
  const dates = [];
  const date = await findRecentGibsDate('2026-12-04', async day => {
    dates.push(day);
    return day === '2026-11-26';
  }, () => true);

  assert.equal(date, '');
  assert.deepEqual(dates, [
    '2026-12-04', '2026-12-03', '2026-12-02', '2026-12-01',
    '2026-11-30', '2026-11-29', '2026-11-28', '2026-11-27'
  ]);
});

test('an async tile response cannot apply after a basemap or manual date change', async () => {
  let current = true;
  let finish;
  const calls = [];
  const pending = findRecentGibsDate(yesterday, day => {
    calls.push(day);
    return new Promise(resolve => { finish = resolve; });
  }, () => current);
  current = false;
  finish(true);
  assert.equal(await pending, '');
  assert.deepEqual(calls, [yesterday]);
});
