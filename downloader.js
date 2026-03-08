/**
 * lex.uz Word Bulk Downloader (Playwright)
 *
 * Установка:
 *   npm install playwright
 *   npx playwright install chromium
 *
 * Использование:
 *   node downloader.js --data laws.json [--limit 10] [--delay 1500] [--output ./docs] [--headless false] [--verbose]
 *
 * Поддерживает три формата JSON:
 *   1. Категории:  [{ category, subcategories: [{ name, laws: [{ title, url }] }] }]
 *   2. Плоский:    [{ title, url }]
 *   3. Отчёт:      { results: [{ id, title, url }] }
 */

const { chromium } = require('playwright');
const fs   = require('fs');
const path = require('path');

// ─── ЦВЕТА ────────────────────────────────────────────────────────────────────
const R      = '\x1b[0m';
const BOLD   = '\x1b[1m';
const CYAN   = '\x1b[36m';
const GREEN  = '\x1b[32m';
const YELLOW = '\x1b[33m';
const RED    = '\x1b[31m';
const GRAY   = '\x1b[90m';

// ─── АРГУМЕНТЫ ────────────────────────────────────────────────────────────────
function parseArgs(argv) {
  const result = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith('--')) {
      const key = argv[i].slice(2);
      result[key] = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? argv[++i] : true;
    }
  }
  return result;
}

const args = parseArgs(process.argv.slice(2));

const CONFIG = {
  limit:    parseInt(args.limit    ?? 0),
  delay:    parseInt(args.delay    ?? 1500),
  output:   args.output   ?? './docs',
  headless: args.headless !== 'false',
  verbose:  args.verbose  !== undefined,
};

// ─── ЗАГРУЗКА JSON ────────────────────────────────────────────────────────────
const dataFile = args.data ?? 'laws.json';

if (!fs.existsSync(dataFile)) {
  console.error(`${RED}Файл не найден: ${dataFile}${R}`);
  console.error(`Использование: node downloader.js --data laws.json`);
  process.exit(1);
}

const RAW_DATA = JSON.parse(fs.readFileSync(dataFile, 'utf8'));

// ─── ПАРСИНГ ФОРМАТОВ JSON ────────────────────────────────────────────────────
function extractLaws(data) {
  const seen = new Set();
  const laws = [];

  function add(item) {
    const rawUrl = (item.url || '').replace(/\?.*$/, '').trim();
    if (!rawUrl) return;
    if (seen.has(rawUrl)) return;
    seen.add(rawUrl);
    laws.push({
      id:    String(item.id || path.basename(rawUrl)),
      title: item.title || String(item.id) || 'unknown',
      url:   rawUrl,
    });
  }

  // Формат 3: { results: [...] }
  if (data && !Array.isArray(data) && Array.isArray(data.results)) {
    data.results.forEach(add);
    return laws;
  }

  if (Array.isArray(data)) {
    const first = data[0];
    if (!first) return laws;

    // Формат 2: плоский [{ title, url }]
    if (first.url && !first.subcategories) {
      data.forEach(add);
      return laws;
    }

    // Формат 1: категории
    if (first.subcategories) {
      data.forEach(cat =>
        (cat.subcategories || []).forEach(sub =>
          (sub.laws || []).forEach(add)
        )
      );
      return laws;
    }
  }

  console.error(`${RED}Неизвестный формат JSON.${R}`);
  process.exit(1);
}

// ─── HELPERS ──────────────────────────────────────────────────────────────────
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function log(type, msg) {
  const time = new Date().toLocaleTimeString('ru-RU');
  const icons = {
    info:     `${GRAY}·${R}`,
    success:  `${GREEN}✓${R}`,
    warning:  `${YELLOW}⚠${R}`,
    error:    `${RED}✗${R}`,
    download: `${CYAN}↓${R}`,
  };
  console.log(`${GRAY}${time}${R}  ${icons[type] || ' '}  ${msg}`);
}

function sanitizeFilename(str) {
  return str
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '')
    .replace(/\s+/g, '_')
    .substring(0, 80);
}

function toWordUrl(docUrl) {
  return docUrl.replace(/\?.*$/, '') + '?type=doc';
}

function detectExt(buf) {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0x50 && buf[1] === 0x4B) return '.docx';
  if (buf[0] === 0xD0 && buf[1] === 0xCF) return '.doc';
  if (buf.slice(0, 5).toString() === '{\\rtf') return '.rtf';
  return null;
}

// ─── СКАЧАТЬ ОДИН ЗАКОН через Playwright ─────────────────────────────────────
async function downloadOne(page, law, outputDir) {
  // Открываем страницу — браузер устанавливает куки/сессию автоматически
  if (CONFIG.verbose) log('info', `  Открываем: ${law.url}`);

  const response = await page.goto(law.url, { waitUntil: 'domcontentloaded', timeout: 30000 });

  if (!response || response.status() >= 400) {
    throw new Error(`Страница вернула HTTP ${response?.status()}`);
  }

  // Проверяем наличие кнопки скачивания Word
  const hasDownloadBtn = await page.evaluate(() => {
    const html = document.documentElement.innerHTML;
    return html.includes('downloadDoc()') || html.includes("?type=doc");
  });

  if (!hasDownloadBtn) {
    return { status: 'no_doc' };
  }

  if (CONFIG.verbose) log('info', `  Кнопка Word найдена → скачиваем`);

  // Ждём событие download и кликаем кнопку одновременно
  try {
    const [download] = await Promise.all([
      page.waitForEvent('download', { timeout: 30000 }),
      page.evaluate(() => {
        // Вызываем downloadDoc() как это делает кнопка на сайте
        if (typeof downloadDoc === 'function') {
          downloadDoc();
        } else {
          // Fallback: редиректим на ?type=doc
          const base = window.location.origin + window.location.pathname;
          window.location.href = base + '?type=doc';
        }
      }),
    ]);

    // Сохраняем файл
    const tmpPath = path.join(outputDir, `_tmp_${law.id}`);
    await download.saveAs(tmpPath);

    const buf = fs.readFileSync(tmpPath);
    fs.unlinkSync(tmpPath);

    const ext = detectExt(buf);

    if (CONFIG.verbose) {
      log('info', `  suggestedFilename: ${download.suggestedFilename()}, size: ${buf.length}, ext: ${ext}`);
    }

    if (!ext) {
      // Маленький файл = ошибка
      if (buf.length < 500) return { status: 'no_doc' };
      // Берём расширение от сервера
      const serverExt = path.extname(download.suggestedFilename()) || '.docx';
      return { status: 'ok', buffer: buf, size: buf.length, ext: serverExt };
    }

    return { status: 'ok', buffer: buf, size: buf.length, ext };

  } catch (e) {
    if (e.message.toLowerCase().includes('timeout')) {
      return { status: 'no_doc' };
    }
    throw e;
  }
}

// ─── ГЛАВНАЯ ──────────────────────────────────────────────────────────────────
async function main() {
  console.log(`\n${BOLD}${CYAN}━━━ LEX.UZ WORD DOWNLOADER (Playwright) ━━━${R}\n`);

  if (!fs.existsSync(CONFIG.output)) {
    fs.mkdirSync(CONFIG.output, { recursive: true });
  }

  const allLaws = extractLaws(RAW_DATA);
  if (allLaws.length === 0) {
    log('warning', 'В файле нет законов для скачивания');
    process.exit(1);
  }

  const laws = CONFIG.limit > 0 ? allLaws.slice(0, CONFIG.limit) : allLaws;

  console.log(`${CYAN}Файл данных:${R}  ${dataFile}`);
  console.log(`${CYAN}Законов:${R}      ${laws.length} из ${allLaws.length} (уникальных)`);
  console.log(`${CYAN}Лимит:${R}        ${CONFIG.limit === 0 ? 'все' : CONFIG.limit}`);
  console.log(`${CYAN}Задержка:${R}     ${CONFIG.delay}мс`);
  console.log(`${CYAN}Режим:${R}        ${CONFIG.headless ? 'headless' : 'видимый браузер'}`);
  console.log(`${CYAN}Папка:${R}        ${path.resolve(CONFIG.output)}\n`);

  // Запускаем Chromium
  const browser = await chromium.launch({
    headless: CONFIG.headless,
    args: ['--no-sandbox', '--disable-setuid-sandbox'],
  });

  const context = await browser.newContext({
    acceptDownloads: true,
    locale: 'ru-RU',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36',
  });

  const page = await context.newPage();

  // Блокируем лишние ресурсы — быстрее загрузка
  await page.route('**/*.{png,jpg,jpeg,gif,webp,svg,woff,woff2,ttf,eot}', r => r.abort());
  await page.route('**/google-analytics.com/**', r => r.abort());
  await page.route('**/googletagmanager.com/**', r => r.abort());
  await page.route('**/recaptcha/**', r => r.abort());
  await page.route('**/translate.google**', r => r.abort());
  await page.route('**/gstatic.com/**', r => r.abort());

  const stats  = { done: 0, skip: 0, error: 0 };
  const failed = [];
  const report = [];

  for (let i = 0; i < laws.length; i++) {
    const law      = laws[i];
    const prefix   = `${GRAY}[${i + 1}/${laws.length}]${R}`;
    const baseName = `${law.id}_${sanitizeFilename(law.title)}`;

    // Пропускаем уже скачанные
    const alreadyExists = ['.docx', '.doc', '.rtf']
      .map(e => path.join(CONFIG.output, baseName + e))
      .find(f => fs.existsSync(f));

    if (alreadyExists) {
      log('info', `${prefix} ${YELLOW}Пропуск (уже есть):${R} ${path.basename(alreadyExists)}`);
      stats.done++;
      report.push({ id: law.id, title: law.title, url: law.url, status: 'exists', file: path.basename(alreadyExists) });
      continue;
    }

    log('download', `${prefix} ${law.title.substring(0, 65)}${law.title.length > 65 ? '...' : ''}`);

    let success = false;
    let lastErr  = '';

    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        if (attempt > 1) {
          log('info', `  ${YELLOW}Повтор ${attempt}/3...${R}`);
          await sleep(3000);
        }

        const result = await downloadOne(page, law, CONFIG.output);

        if (result.status === 'no_doc') {
          log('warning', `  ${YELLOW}Нет документа — закон без текста на сайте${R}`);
          stats.skip++;
          report.push({ id: law.id, title: law.title, url: law.url, status: 'no_doc' });
          success = true;
          break;
        }

        const fname = baseName + result.ext;
        const fpath = path.join(CONFIG.output, fname);
        fs.writeFileSync(fpath, result.buffer);
        const kb = (result.size / 1024).toFixed(1);
        log('success', `  ${GREEN}Сохранено: ${fname} (${kb} KB)${R}`);
        stats.done++;
        report.push({ id: law.id, title: law.title, url: law.url, status: 'ok', file: fname, size: result.size });
        success = true;
        break;

      } catch (e) {
        lastErr = e.message;
        if (CONFIG.verbose || attempt > 1) log('error', `  Ошибка: ${e.message}`);
      }
    }

    if (!success) {
      log('error', `  ${RED}Не удалось: ${lastErr}${R}`);
      stats.error++;
      failed.push({ id: law.id, title: law.title, url: law.url, error: lastErr });
      report.push({ id: law.id, title: law.title, url: law.url, status: 'error', error: lastErr });
    }

    if (i < laws.length - 1) await sleep(CONFIG.delay);
  }

  await browser.close();

  // ─── ИТОГ ───────────────────────────────────────────────────────────────────
  console.log(`\n${BOLD}${CYAN}━━━ ИТОГ ━━━${R}`);
  console.log(`${GREEN}✓ Скачано:${R}  ${stats.done}`);
  console.log(`${YELLOW}⚠ Без DOC:${R}  ${stats.skip}`);
  console.log(`${RED}✗ Ошибок:${R}   ${stats.error}`);
  console.log(`${CYAN}Папка:${R}      ${path.resolve(CONFIG.output)}`);

  if (failed.length > 0) {
    console.log(`\n${RED}Неудачные:${R}`);
    failed.forEach(f =>
      console.log(`  ${GRAY}${f.id}${R}  ${f.title.substring(0, 55)}  ${RED}${f.error}${R}`)
    );
  }

  const reportPath = path.join(CONFIG.output, 'download_report.json');
  fs.writeFileSync(reportPath, JSON.stringify({
    timestamp: new Date().toISOString(),
    config: CONFIG,
    stats,
    results: report,
  }, null, 2));
  console.log(`\n${GRAY}Отчёт: ${reportPath}${R}\n`);
}

main().catch(e => {
  console.error(`${RED}Критическая ошибка: ${e.message}${R}`);
  process.exit(1);
});