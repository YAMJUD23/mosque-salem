import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import path from 'path';
import fs from 'fs';
import { defineConfig, Plugin } from 'vite';

let cachedMawaqitData: any = null;
let lastMawaqitCacheTime = 0;
const MAWAQIT_CACHE_TTL_MS = 60 * 1000; // 1 minute

let cachedCotizupData: any = null;
let lastCotizupCacheTime = 0;
const COTIZUP_CACHE_TTL_MS = 60 * 1000; // 1 minute live sync

function timeToMinutes(timeStr: string): number {
  const [h, m] = (timeStr || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function addMinutesToTime(timeStr: string, minutesToAdd: number): string {
  const totalMin = (timeToMinutes(timeStr) + minutesToAdd + 1440) % 1440;
  const newH = Math.floor(totalMin / 60);
  const newM = totalMin % 60;
  return `${newH.toString().padStart(2, '0')}:${newM.toString().padStart(2, '0')}`;
}

function getParisDate(ref: Date = new Date()): Date {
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
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value || 0);
  return new Date(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
}

function computeRolledOverTimesFromCalendar(
  calendarData: Array<Record<string, string[]>> | null,
  fallbackTimes: Record<string, string>
): Record<string, string> {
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

function mosquesDataApiPlugin(): Plugin {
  return {
    name: 'mosques-data-api-plugin',
    configureServer(server) {
      // 1. Mawaqit Live Prayer Times & Full 12-Month Calendar
      server.middlewares.use('/api/mawaqit', async (req, res) => {
        const now = Date.now();
        const forceRefresh = req.url?.includes('refresh=1');
        if (!forceRefresh && cachedMawaqitData && now - lastMawaqitCacheTime < MAWAQIT_CACHE_TTL_MS) {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(cachedMawaqitData));
          return;
        }

        const publicApiFile = path.resolve(__dirname, 'public/api/mawaqit.json');
        let existingMawaqit: any = null;
        try {
          if (fs.existsSync(publicApiFile)) {
            existingMawaqit = JSON.parse(fs.readFileSync(publicApiFile, 'utf8'));
          }
        } catch {
          existingMawaqit = null;
        }

        const mawaqitCandidateUrls = [
          'https://mawaqit.net/fr/m/mosquee-salem-de-st-sulpice-la-pointe-saint-sulpice-la-pointe-81370-france-1',
          'https://mawaqit.net/fr/mosquee-salem-de-st-sulpice-la-pointe-saint-sulpice-la-pointe-81370-france-1',
        ];

        let calendar: Array<Record<string, string[]>> | null =
          Array.isArray(existingMawaqit?.calendar) && existingMawaqit.calendar.length === 12
            ? existingMawaqit.calendar
            : null;
        let iqamaCalendar: Array<Record<string, string[]>> | null =
          Array.isArray(existingMawaqit?.iqamaCalendar) && existingMawaqit.iqamaCalendar.length === 12
            ? existingMawaqit.iqamaCalendar
            : null;
        let jumua = existingMawaqit?.jumua || '13:00';
        let notice =
          existingMawaqit?.announcement ||
          "Salam Aleïkoum, chers fidèles, l'Iqama de la prière du Fajr a lieu 10 minutes après l'Adhan.";
        let baseTimes: Record<string, string> = existingMawaqit?.times || {
          fajr: '07:01',
          shuruk: '08:25',
          dhuhr: '12:55',
          asr: '15:05',
          maghrib: '17:26',
          isha: '19:20',
        };
        let source = calendar ? 'cached-calendar' : 'fallback-official';

        for (const targetUrl of mawaqitCandidateUrls) {
          try {
            const response = await fetch(targetUrl, {
              headers: {
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                'Accept': 'text/html,application/xhtml+xml',
                'Cache-Control': 'no-cache',
              },
            });
            if (!response.ok) continue;

            const html = await response.text();
            const calendarMatch = html.match(/"calendar":\s*(\[\{[\s\S]*?\}\])/);
            const iqamaCalMatch = html.match(/"iqamaCalendar":\s*(\[\{[\s\S]*?\}\])/);
            const timesMatch = html.match(/"times":\s*(\[[^\]]+\])/);
            const shuruqMatch = html.match(/"shuruq":\s*"([^"]+)"/);
            const jumuaMatch = html.match(/"jumua":\s*"([^"]+)"/);
            const flashMatch = html.match(/"flash":\s*(\{.*?\})/);
            const noticeMatch = html.match(/Salam Aleïkoum[^<"]+/);

            let parsedCalendar = false;
            if (calendarMatch) {
              try {
                const parsed = JSON.parse(calendarMatch[1]);
                if (Array.isArray(parsed) && parsed.length === 12) {
                  calendar = parsed;
                  parsedCalendar = true;
                  source = 'live-mawaqit';
                }
              } catch {
                // keep existing calendar
              }
            }

            if (iqamaCalMatch) {
              try {
                const parsedIq = JSON.parse(iqamaCalMatch[1]);
                if (Array.isArray(parsedIq) && parsedIq.length === 12) {
                  iqamaCalendar = parsedIq;
                }
              } catch {
                // ignore
              }
            }

            if (timesMatch) {
              try {
                const rawTimes = JSON.parse(timesMatch[1]);
                if (Array.isArray(rawTimes) && rawTimes.length >= 5) {
                  baseTimes = {
                    fajr: rawTimes[0] || baseTimes.fajr,
                    shuruk: shuruqMatch ? shuruqMatch[1] : baseTimes.shuruk,
                    dhuhr: rawTimes[1] || baseTimes.dhuhr,
                    asr: rawTimes[2] || baseTimes.asr,
                    maghrib: rawTimes[3] || baseTimes.maghrib,
                    isha: rawTimes[4] || baseTimes.isha,
                  };
                }
              } catch {
                // ignore
              }
            }

            if (jumuaMatch && jumuaMatch[1]) {
              jumua = jumuaMatch[1];
            }

            if (flashMatch) {
              try {
                const flashObj = JSON.parse(flashMatch[1]);
                if (flashObj?.content && typeof flashObj.content === 'string') {
                  notice = flashObj.content.trim();
                }
              } catch {
                // ignore
              }
            } else if (noticeMatch) {
              notice = noticeMatch[0].replace(/&#039;/g, "'");
            }

            if (parsedCalendar) break;
          } catch {
            // try next candidate URL
          }
        }

        const rolledTimes = computeRolledOverTimesFromCalendar(calendar, baseTimes);

        cachedMawaqitData = {
          success: true,
          source,
          updatedAt: new Date().toISOString(),
          times: rolledTimes,
          iqama: {
            fajr: addMinutesToTime(rolledTimes.fajr, 10),
            shuruk: '-',
            dhuhr: addMinutesToTime(rolledTimes.dhuhr, 10),
            asr: addMinutesToTime(rolledTimes.asr, 10),
            maghrib: addMinutesToTime(rolledTimes.maghrib, 5),
            isha: addMinutesToTime(rolledTimes.isha, 10),
          },
          jumua,
          announcement: notice,
          calendar,
          iqamaCalendar,
        };
        lastMawaqitCacheTime = now;

        if (source === 'live-mawaqit') {
          try {
            fs.mkdirSync(path.dirname(publicApiFile), { recursive: true });
            fs.writeFileSync(publicApiFile, JSON.stringify(cachedMawaqitData, null, 2), 'utf8');
          } catch {
            // ignore write error
          }
        }

        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify(cachedMawaqitData));
      });

      // 2. CotizUp Live Campaign Automatic Sync
      server.middlewares.use('/api/cotizup', async (req, res) => {
        const now = Date.now();
        const forceRefresh = req.url?.includes('refresh=1');
        if (!forceRefresh && cachedCotizupData && now - lastCotizupCacheTime < 10000) {
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(cachedCotizupData));
          return;
        }

        try {
          const cotizupUrl = 'https://www.cotizup.com/@association-salem-1/grand-projet-financement-du-parking-de-la-mosquee-salem';
          const response = await fetch(cotizupUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Accept': 'text/html,application/xhtml+xml',
              'Cache-Control': 'no-cache',
            },
          });
          const html = await response.text();

          const amountMatch =
            html.match(/data-current-amount="([0-9.]+)"/i) ||
            html.match(/class="count-anim"\s+data-to="([0-9.]+)"/i) ||
            html.match(/data-to="([0-9.]+)"/i);
          const donorsMatch =
            html.match(/icon-users-profiles-01-thin[^>]*><\/i>\s*<span>\s*([0-9]+)\s*<\/span>/i) ||
            html.match(/data-total-donors="([0-9]+)"/i) ||
            html.match(/Donateurs\s*\((\d+)\)/i) ||
            html.match(/(\d+)\s*participants/i);

          const currentAmount = amountMatch ? parseFloat(amountMatch[1]) : (cachedCotizupData?.currentAmount || 1452);
          const donorsCount = donorsMatch ? parseInt(donorsMatch[1], 10) : (cachedCotizupData?.donorsCount || 31);

          cachedCotizupData = {
            success: true,
            source: 'live-cotizup',
            currentAmount: currentAmount || 1452,
            targetAmount: 50000,
            donorsCount: donorsCount || 31,
            updatedAt: new Date().toISOString(),
          };
          lastCotizupCacheTime = now;

          try {
            const publicApiFile = path.resolve(__dirname, 'public/api/cotizup.json');
            fs.mkdirSync(path.dirname(publicApiFile), { recursive: true });
            fs.writeFileSync(publicApiFile, JSON.stringify(cachedCotizupData, null, 2), 'utf8');
          } catch {
            // ignore write error
          }

          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(cachedCotizupData));
        } catch (err) {
          const fallback = {
            success: true,
            source: 'fallback-cache',
            currentAmount: cachedCotizupData?.currentAmount || 1452,
            targetAmount: 50000,
            donorsCount: cachedCotizupData?.donorsCount || 31,
            updatedAt: new Date().toISOString(),
          };
          res.setHeader('Content-Type', 'application/json');
          res.setHeader('Cache-Control', 'no-store');
          res.end(JSON.stringify(fallback));
        }
      });

      // 3. Robust binary static file server for /assets/aistudio/* and /documents/*
      const serveStaticAsset = (baseDir: string, reqPath: string, res: any) => {
        const decodedPath = decodeURIComponent(reqPath.split('?')[0] || '');
        const filePath = path.join(path.resolve(__dirname, baseDir), decodedPath);
        if (fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
          const stat = fs.statSync(filePath);
          const ext = path.extname(filePath).toLowerCase();
          const contentType =
            ext === '.jpg' || ext === '.jpeg'
              ? 'image/jpeg'
              : ext === '.png'
              ? 'image/png'
              : 'application/pdf';
          res.setHeader('Content-Type', contentType);
          res.setHeader('Content-Length', stat.size);
          res.setHeader('Cache-Control', 'no-store');
          fs.createReadStream(filePath).pipe(res);
          return true;
        }
        return false;
      };

      server.middlewares.use('/mosque-salem/assets/aistudio', (req, res, next) => {
        if (serveStaticAsset('public/assets/aistudio', req.url || '', res)) return;
        next();
      });

      server.middlewares.use('/assets/aistudio', (req, res, next) => {
        if (serveStaticAsset('public/assets/aistudio', req.url || '', res)) return;
        next();
      });

      server.middlewares.use('/mosque-salem/documents', (req, res, next) => {
        if (serveStaticAsset('public/documents', req.url || '', res)) return;
        next();
      });

      server.middlewares.use('/documents', (req, res, next) => {
        if (serveStaticAsset('public/documents', req.url || '', res)) return;
        next();
      });
    },
  };
}

export default defineConfig(() => {
  return {
    base: '/mosque-salem/',
    plugins: [react(), tailwindcss(), mosquesDataApiPlugin()],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      hmr: process.env.DISABLE_HMR !== 'true',
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
