const { chromium } = require("playwright");
const fs = require("fs");

// ========== CONFIG ==========
const BASE_URL = "https://lex.uz";
const START_URL = "https://lex.uz/uz/search/unique";
const OUTPUT_FILE = "laws.json";
const DELAY_MS = 1500;
// ============================

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

async function getLawsFromCurrentPage(page) {
  return await page.evaluate((baseUrl) => {
    const links = document.querySelectorAll("a[href*='/docs/']");
    const items = [];
    const seen = new Set();
    links.forEach((a) => {
      const href = a.getAttribute("href")?.trim();
      const title = a.textContent?.trim();
      if (href && title && title.length > 5 && !seen.has(href)) {
        seen.add(href);
        items.push({
          title,
          url: href.startsWith("http") ? href : baseUrl + href,
        });
      }
    });
    return items;
  }, BASE_URL);
}

async function getPaginationInfo(page) {
  return await page.evaluate(() => {
    const btns = document.querySelectorAll(
      "#ucFoundActsControl_rptPaging .btn_pgn_extend"
    );
    let maxVisible = 1;
    let activePage = 1;

    btns.forEach((btn) => {
      const n = parseInt(btn.textContent?.trim());
      if (!isNaN(n)) {
        if (n > maxVisible) maxVisible = n;
        if (btn.classList.contains("aspNetDisabled")) activePage = n;
      }
    });

    // "Кейингиси" = Следующая
    const nextBtn = document.querySelector("#ucFoundActsControl_LinkButton1");
    const hasNext =
      !!nextBtn &&
      !nextBtn.classList.contains("aspNetDisabled") &&
      !!nextBtn.getAttribute("href");

    return { maxVisible, activePage, hasNext };
  });
}

async function goToNextPage(page, currentPage) {
  const targetPage = currentPage + 1;

  try {
    // Сначала пробуем кликнуть на конкретный номер
    const clickedNumber = await page.evaluate((target) => {
      const btns = document.querySelectorAll(
        "#ucFoundActsControl_rptPaging .btn_pgn_extend"
      );
      for (const btn of btns) {
        if (
          parseInt(btn.textContent?.trim()) === target &&
          !btn.classList.contains("aspNetDisabled") &&
          btn.getAttribute("href")
        ) {
          btn.click();
          return true;
        }
      }
      return false;
    }, targetPage);

    if (!clickedNumber) {
      // Кликаем "Кейингиси" (Следующая)
      const clicked = await page.evaluate(() => {
        const btn = document.querySelector("#ucFoundActsControl_LinkButton1");
        if (btn && !btn.classList.contains("aspNetDisabled") && btn.getAttribute("href")) {
          btn.click();
          return true;
        }
        return false;
      });
      if (!clicked) return false;
    }

    // Ждём полного postback ASP.NET
    await page.waitForLoadState("networkidle", { timeout: 20000 });
    await delay(DELAY_MS);

    // Проверяем что страница изменилась
    const { activePage } = await getPaginationInfo(page);
    return activePage === targetPage;
  } catch (err) {
    console.error(`\n❌ Ошибка перехода на стр ${targetPage}: ${err.message}`);
    return false;
  }
}

async function main() {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();

  await page.setExtraHTTPHeaders({
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122.0.0.0 Safari/537.36",
    "Accept-Language": "uz-UZ,uz;q=0.9,ru;q=0.8",
  });

  console.log("🌐 Открываем страницу...");
  await page.goto(START_URL, { waitUntil: "networkidle", timeout: 30000 });
  await delay(2000);

  const laws = [];
  const seen = new Set();
  let pageNum = 1;

  while (true) {
    const items = await getLawsFromCurrentPage(page);

    for (const item of items) {
      if (!seen.has(item.url)) {
        seen.add(item.url);
        laws.push(item);
      }
    }

    const { maxVisible, activePage, hasNext } = await getPaginationInfo(page);
    const displayMax = hasNext ? `${maxVisible}+` : String(maxVisible);

    process.stdout.write(
      `\r📄 Стр ${pageNum}/${displayMax} — собрано законов: ${laws.length}   `
    );

    // Сохраняем каждые 10 страниц
    if (pageNum % 10 === 0) {
      fs.writeFileSync(OUTPUT_FILE, JSON.stringify(laws, null, 2));
    }

    if (items.length === 0) {
      console.log("\n⚠️  Пустая страница, останавливаемся");
      break;
    }
    if (!hasNext && pageNum >= maxVisible) {
      console.log("\n✅ Достигнута последняя страница");
      break;
    }

    const ok = await goToNextPage(page, pageNum);
    if (!ok) {
      console.log(`\n⚠️  Не удалось перейти на стр ${pageNum + 1}, останавливаемся`);
      break;
    }

    pageNum++;
  }

  fs.writeFileSync(OUTPUT_FILE, JSON.stringify(laws, null, 2));
  await browser.close();

  console.log(`\n✅ ГОТОВО!`);
  console.log(`📋 Законов всего: ${laws.length}`);
  console.log(`💾 Файл: ${OUTPUT_FILE}`);
  console.log(`\nПример (первые 3):`);
  console.log(JSON.stringify(laws.slice(0, 3), null, 2));
}

main().catch(console.error);