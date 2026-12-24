import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '..');

function timeToMinutes(timeStr) {
  const [h, m] = (timeStr || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function addMinutesToTime(timeStr, minutesToAdd) {
  const totalMin = (timeToMinutes(timeStr) + minutesToAdd + 1440) % 1440;
  const newH = Math.floor(totalMin / 60);
  const newM = totalMin % 60;
  return `${newH.toString().padStart(2, '0')}:${newM.toString().padStart(2, '0')}`;
}

function getParisDate(ref = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Europe/Paris',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(ref);
  const get = (t) => Number(parts.find((p) => p.type === t)?.value || 0);
  return new Date(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
}

function computeRolledOverTimesFromCalendar(calendarData, fallbackTimes) {
  if (!calendarData || !Array.isArray(calendarData)) return fallbackTimes;

  const parisNow = getParisDate();
  const currentMin = parisNow.getHours() * 60 + parisNow.getMinutes();
  const tomorrow = new Date(parisNow.getFullYear(), parisNow.getMonth(), parisNow.getDate() + 1, 12, 0, 0);

  const todayArr = calendarData[parisNow.getMonth()]?.[String(parisNow.getDate())];
  const tomorrowArr = calendarData[tomorrow.getMonth()]?.[String(tomorrow.getDate())] || todayArr;

  if (!todayArr || todayArr.length < 6) return fallbackTimes;

  // Reset all prayer times to tomorrow's schedule ONLY after Isha finishes (Adhan + 10m Iqama + 10m prayer)
  const ishaEndMin = timeToMinutes(todayArr[5]) + 20;
  const activeArr = currentMin > ishaEndMin ? tomorrowArr : todayArr;

  return {
    fajr: activeArr[0],
    shuruk: activeArr[1],
    dhuhr: activeArr[2],
    asr: activeArr[3],
    maghrib: activeArr[4],
    isha: activeArr[5],
  };
}

function readJsonSafe(filePath) {
  try {
    if (fs.existsSync(filePath)) {
      return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    }
  } catch {
    // ignore invalid cache
  }
  return null;
}

async function syncLiveData() {
  console.log('🔄 Synchronisation des données en direct (CotizUp & Mawaqit)...');

  const publicApiDir = path.join(projectRoot, 'public', 'api');
  fs.mkdirSync(publicApiDir, { recursive: true });
  const cotizupFilePath = path.join(publicApiDir, 'cotizup.json');
  const mawaqitFilePath = path.join(publicApiDir, 'mawaqit.json');

  const existingCotizup = readJsonSafe(cotizupFilePath);
  const existingMawaqit = readJsonSafe(mawaqitFilePath);

  // 1. Sync CotizUp Live Campaign (preserve existing valid figures if fetch fails)
  let currentAmount = existingCotizup?.currentAmount || 1452;
  let donorsCount = existingCotizup?.donorsCount || 31;
  const targetAmount = existingCotizup?.targetAmount || 50000;
  let cotizupSource = existingCotizup?.source || 'fallback-cache';

  try {
    const cotizupUrl = 'https://www.cotizup.com/@association-salem-1/grand-projet-financement-du-parking-de-la-mosquee-salem';
    const res = await fetch(cotizupUrl, {
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Accept': 'text/html,application/xhtml+xml',
        'Cache-Control': 'no-cache',
      },
    });

    if (res.ok) {
      const html = await res.text();
      const amountMatch =
        html.match(/data-current-amount="([0-9.]+)"/i) ||
        html.match(/class="count-anim"\s+data-to="([0-9.]+)"/i) ||
        html.match(/data-to="([0-9.]+)"/i);
      const donorsMatch =
        html.match(/icon-users-profiles-01-thin[^>]*><\/i>\s*<span>\s*([0-9]+)\s*<\/span>/i) ||
        html.match(/data-total-donors="([0-9]+)"/i) ||
        html.match(/Donateurs\s*\((\d+)\)/i) ||
        html.match(/(\d+)\s*participants/i);

      if (amountMatch) {
        currentAmount = parseFloat(amountMatch[1]);
        cotizupSource = 'live-cotizup';
      }
      if (donorsMatch) {
        donorsCount = parseInt(donorsMatch[1], 10);
        cotizupSource = 'live-cotizup';
      }
      console.log(`✅ CotizUp (${cotizupSource}) : ${currentAmount}€ récoltés · ${donorsCount} donateurs`);
    } else {
      console.warn(`⚠️ CotizUp a retourné le statut HTTP ${res.status}, conservation des données existantes.`);
    }
  } catch (err) {
    console.warn('⚠️ Impossible de joindre CotizUp en direct, conservation des données existantes.', err.message);
  }

  const cotizupPayload = {
    success: true,
    source: cotizupSource,
    currentAmount,
    targetAmount,
    donorsCount,
    updatedAt: new Date().toISOString(),
  };

  // 2. Fetch live Mawaqit data from the mobile/embed page (/fr/m/) which contains the full official calendar
  let calendarData =
    Array.isArray(existingMawaqit?.calendar) && existingMawaqit.calendar.length === 12
      ? existingMawaqit.calendar
      : null;
  let iqamaCalendarData =
    Array.isArray(existingMawaqit?.iqamaCalendar) && existingMawaqit.iqamaCalendar.length === 12
      ? existingMawaqit.iqamaCalendar
      : null;
  let mawaqitTimes = computeRolledOverTimesFromCalendar(
    calendarData,
    existingMawaqit?.times || {
      fajr: '07:01',
      shuruk: '08:25',
      dhuhr: '12:55',
      asr: '15:05',
      maghrib: '17:26',
      isha: '19:20',
    }
  );
  let jumuaTime = existingMawaqit?.jumua || '13:00';
  let announcement =
    existingMawaqit?.announcement ||
    "Salam Aleïkoum, chers fidèles, l'Iqama de la prière du Fajr a lieu 10 minutes après l'Adhan.";
  let mawaqitSource = calendarData ? 'cached-calendar' : 'fallback-official';

  const mawaqitCandidateUrls = [
    'https://mawaqit.net/fr/m/mosquee-salem-de-st-sulpice-la-pointe-saint-sulpice-la-pointe-81370-france-1',
    'https://mawaqit.net/fr/mosquee-salem-de-st-sulpice-la-pointe-saint-sulpice-la-pointe-81370-france-1',
  ];

  for (const targetUrl of mawaqitCandidateUrls) {
    try {
      const res = await fetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml',
          'Cache-Control': 'no-cache',
        },
      });

      if (!res.ok) continue;

      const html = await res.text();
      const calendarMatch = html.match(/"calendar":\s*(\[\{[\s\S]*?\}\])/);
      const iqamaCalMatch = html.match(/"iqamaCalendar":\s*(\[\{[\s\S]*?\}\])/);
      const timesMatch = html.match(/"times":\s*(\[[^\]]+\])/);
      const shuruqMatch = html.match(/"shuruq":\s*"([^"]+)"/);
      const jumuaMatch = html.match(/"jumua":\s*"([^"]+)"/);
      const flashMatch = html.match(/"flash":\s*(\{.*?\})/);
      const noticeMatch = html.match(/Salam Aleïkoum[^<"]+/);

      let parsedLive = false;

      if (calendarMatch) {
        try {
          const parsedCal = JSON.parse(calendarMatch[1]);
          if (Array.isArray(parsedCal) && parsedCal.length === 12) {
            calendarData = parsedCal;
            parsedLive = true;
          }
        } catch {
          // keep previous calendarData
        }
      }

      if (iqamaCalMatch) {
        try {
          const parsedIqamaCal = JSON.parse(iqamaCalMatch[1]);
          if (Array.isArray(parsedIqamaCal) && parsedIqamaCal.length === 12) {
            iqamaCalendarData = parsedIqamaCal;
          }
        } catch {
          // ignore
        }
      }

      let baseTimes = mawaqitTimes;
      if (timesMatch) {
        try {
          const rawTimes = JSON.parse(timesMatch[1]);
          const shuruq = shuruqMatch ? shuruqMatch[1] : baseTimes.shuruk;
          if (Array.isArray(rawTimes) && rawTimes.length >= 5) {
            baseTimes = {
              fajr: rawTimes[0],
              shuruk: shuruq,
              dhuhr: rawTimes[1],
              asr: rawTimes[2],
              maghrib: rawTimes[3],
              isha: rawTimes[4],
            };
          }
        } catch {
          // keep previous baseTimes
        }
      }

      if (parsedLive) {
        // Always derive today's active prayer times from the official 12-month calendar
        // (because Mawaqit's top-level "times" array can lag behind in cache)
        mawaqitTimes = computeRolledOverTimesFromCalendar(calendarData, baseTimes);
        mawaqitSource = 'live-mawaqit';
      } else if (timesMatch) {
        // Only use top-level times if we don't have a valid calendar
        if (!calendarData) {
          mawaqitTimes = baseTimes;
          mawaqitSource = 'live-mawaqit-times-only';
        }
      }

      if (jumuaMatch && jumuaMatch[1]) {
        jumuaTime = jumuaMatch[1];
      }

      if (flashMatch) {
        try {
          const flashObj = JSON.parse(flashMatch[1]);
          if (flashObj?.content && typeof flashObj.content === 'string') {
            announcement = flashObj.content.trim();
          }
        } catch {
          // ignore flash parse error
        }
      } else if (noticeMatch) {
        announcement = noticeMatch[0].replace(/&#039;/g, "'");
      }

      if (parsedLive) {
        console.log(
          `✅ Mawaqit en direct (${targetUrl}) : Fajr ${mawaqitTimes.fajr} · Chourouq ${mawaqitTimes.shuruk} · Dhuhr ${mawaqitTimes.dhuhr} · Asr ${mawaqitTimes.asr} · Maghrib ${mawaqitTimes.maghrib} · Isha ${mawaqitTimes.isha}`
        );
        break;
      }
    } catch (err) {
      console.warn(`⚠️ Impossible de joindre ${targetUrl} :`, err.message);
    }
  }

  if (mawaqitSource !== 'live-mawaqit') {
    console.warn(
      `⚠️ Données Mawaqit en direct incomplètes (${mawaqitSource}) — conservation du calendrier officiel enregistré.`
    );
  }

  const mawaqitIqama = {
    fajr: addMinutesToTime(mawaqitTimes.fajr, 10),
    shuruk: '-',
    dhuhr: addMinutesToTime(mawaqitTimes.dhuhr, 10),
    asr: addMinutesToTime(mawaqitTimes.asr, 10),
    maghrib: addMinutesToTime(mawaqitTimes.maghrib, 5),
    isha: addMinutesToTime(mawaqitTimes.isha, 10),
  };

  const mawaqitPayload = {
    success: true,
    source: mawaqitSource,
    updatedAt: new Date().toISOString(),
    times: mawaqitTimes,
    iqama: mawaqitIqama,
    jumua: jumuaTime,
    announcement,
    calendar: calendarData,
    iqamaCalendar: iqamaCalendarData,
  };

  fs.writeFileSync(cotizupFilePath, JSON.stringify(cotizupPayload, null, 2), 'utf8');
  fs.writeFileSync(mawaqitFilePath, JSON.stringify(mawaqitPayload, null, 2), 'utf8');

  console.log('✅ Fichiers public/api/cotizup.json et public/api/mawaqit.json mis à jour avec succès !');
}

syncLiveData();
