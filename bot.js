// bot.js
require("dotenv").config();
const { Telegraf } = require("telegraf");
const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");
const questions = require("./questions");

const bot = new Telegraf(process.env.BOT_TOKEN);
const ADMIN_ID = 733046567;

const SAVE_PATH = "./answers.json";
const FONT_FILE = path.join(__dirname, "Montserrat-Regular.ttf");

// ---------- state persistence ----------
let userState = {}; // in-memory, persisted to SAVE_PATH

function saveUserState() {
  try {
    fs.writeFileSync(SAVE_PATH, JSON.stringify(userState, null, 2));
  } catch (e) {
    console.error("Save state error:", e);
  }
}
function loadUserState() {
  if (fs.existsSync(SAVE_PATH)) {
    try {
      userState = JSON.parse(fs.readFileSync(SAVE_PATH, "utf8")) || {};
    } catch (e) {
      console.error("Load state error:", e);
      userState = {};
    }
  }
}
function resetUser(userId) {
  userState[userId] = {
    step: 0,
    answers: {},
    // tinder helpers
    tinderIndex: 0,
    tinderStarted: false,
    // message ids
    lastMsgId: null,
    lastTinderMsgId: null
  };
  saveUserState();
}
function ensureUser(userId) {
  if (!userState[userId]) resetUser(userId);
}
function findQuestionByKey(key) {
  return questions.find(q => q.key === key);
}

// sanitize file name (keep Cyrillic & Latin & digits, replace spaces by _)
function sanitizeFileName(name) {
  if (!name) return null;
  // remove slashes and control chars
  const s = String(name).trim();
  const cleaned = s.replace(/[\/\\<>:"|?*\x00-\x1F]/g, "");
  return cleaned.replace(/\s+/g, "_");
}

// ---------- Start / start-button (вместо авто-запуска) ----------
async function sendStartMenu(chatId) {
  // Send simple welcome with inline button "Начать анкету"
  const text = "Привет! Нажмите кнопку ниже, чтобы начать заполнение анкеты. " +
    "Если хотите повторно заполнить — нажмите «Запустить заново».";
  await bot.telegram.sendMessage(chatId, text, {
    reply_markup: {
      inline_keyboard: [
        [{ text: "🚀 Начать анкету", callback_data: "start_survey" }],
        [{ text: "🔁 Перезапустить анкету", callback_data: "start_survey" }]
      ]
    }
  });
}

// /start — показывает кнопку запуска (вместо немедленного старта)
bot.start(async (ctx) => {
  const id = ctx.from.id;
  ensureUser(id);
  await sendStartMenu(id);
});

// Обработчик для кнопки запуска
bot.action("start_survey", async (ctx) => {
  const id = ctx.from.id;
  resetUser(id);
  await ctx.answerCbQuery(); // Убираем "часики"
  // удаляем сообщение с кнопкой старта, чтобы не мозолило (опционально)
  try { await ctx.deleteMessage(); } catch (e) {}
  await askQuestion(id);
});

// ---------- askQuestion (основная логика показа вопросов) ----------
async function askQuestion(userId) {
  ensureUser(userId);
  const state = userState[userId];

  // conditional skip: пропустить replanningDetails если replanning === 'Нет'
  while (true) {
    const qtmp = questions[state.step];
    if (!qtmp) break;
    if (qtmp.key === "replanningDetails" && state.answers["replanning"] === "Нет") {
      state.step++;
      continue;
    }
    break;
  }

  const q = questions[state.step];
  if (!q) {
    // анкета окончена — формируем PDF и сбрасываем
    await sendPDFAndFinish(userId, state.answers);
    resetUser(userId);
    return;
  }

  // --- IMPORTANT: мы больше НЕ удаляем все предыдущие сообщения.
  // Мы показываем новый вопрос и сохраняем его message_id в state.lastMsgId
  // Исключение: Tinder images мы удаляем по мере перехода на следующую картинку (см. ниже).

  // Base row (назад/сбросить) — показываем в каждой клавиатуре
  const baseRow = [{ text: "⬅️ Назад", callback_data: "back" }, { text: "🔄 Сбросить", callback_data: "reset" }];

  // Если вопрос — tinder и ещё не запускали этап референсов, показываем предупреждение
  if (q.type === "tinder" && !state.tinderStarted) {
    const warnText =
      "Сейчас будут показаны референсы — серия ~50 изображений. " +
      "Это быстрый этап: лайкайте то, что нравится, пропускайте остальное. " +
      "Нажмите «Показать референсы», когда будете готовы (можно пропустить).";
    const msg = await bot.telegram.sendMessage(userId, warnText, {
      reply_markup: {
        inline_keyboard: [
          [{ text: "📸 Показать референсы", callback_data: "start_tinder" }],
          [{ text: "⏭ Пропустить референсы", callback_data: "skip_tinder" }]
        ]
      }
    });
    state.lastMsgId = msg.message_id;
    saveUserState();
    return;
  }

  // Если мы уже вошли в tinder-режим, показываем картинку (и при этом будем удалять предыдущую картинку)
  if (q.type === "tinder" && state.tinderStarted) {
    const idx = state.tinderIndex || 0;
    if (idx >= q.options.length) {
      // закончились картинки — завершаем tinder
      state.tinderStarted = false;
      state.tinderIndex = 0;
      state.lastTinderMsgId = null;
      state.step++;
      saveUserState();
      return askQuestion(userId);
    }

    const url = q.options[idx];
    // delete previous tinder image only (если есть)
    if (state.lastTinderMsgId) {
      try { await bot.telegram.deleteMessage(userId, state.lastTinderMsgId); } catch (e) {}
      state.lastTinderMsgId = null;
    }

    const photoMsg = await bot.telegram.sendPhoto(userId, url, {
      caption: q.question,
      reply_markup: {
        inline_keyboard: [
          [{ text: "❤️", callback_data: "tinder_like" }, { text: "⏭", callback_data: "tinder_skip" }]
        ]
      }
    });
    // keep only tinder image id so we can delete it next time
    state.lastTinderMsgId = photoMsg.message_id;
    saveUserState();
    return;
  }

  // Обычный вопрос (text / choice / multi / photo)
  if (q.type === "choice" || q.type === "buttons") {
    const ik = q.options.map((opt, i) => [{ text: opt, callback_data: `ans::${q.key}::${i}` }]);
    ik.push(baseRow);
    const msg = await bot.telegram.sendMessage(userId, q.question, { reply_markup: { inline_keyboard: ik } });
    state.lastMsgId = msg.message_id;
    saveUserState();
    return;
  }

  if (q.type === "multi") {
    const selected = state.answers[q.key] || [];
    const ik = q.options.map((opt, i) => [{
      text: selected.includes(opt) ? `✅ ${opt}` : opt,
      callback_data: `tog::${q.key}::${i}`
    }]);
    ik.push([{ text: "✅ Готово", callback_data: `done::${q.key}` }], baseRow);
    const msg = await bot.telegram.sendMessage(userId, q.question, { reply_markup: { inline_keyboard: ik } });
    state.lastMsgId = msg.message_id;
    saveUserState();
    return;
  }

  if (q.type === "photo") {
    const msg = await bot.telegram.sendMessage(userId, q.question, {
      reply_markup: { inline_keyboard: [[{ text: "✅ Готово", callback_data: `done::${q.key}` }], baseRow] }
    });
    state.lastMsgId = msg.message_id;
    saveUserState();
    return;
  }

  // text
  if (q.type === "text") {
    const msg = await bot.telegram.sendMessage(userId, q.question, { reply_markup: { inline_keyboard: [baseRow] } });
    state.lastMsgId = msg.message_id;
    saveUserState();
    return;
  }

  // fallback
  const msg = await bot.telegram.sendMessage(userId, q.question);
  state.lastMsgId = msg.message_id;
  saveUserState();
}

// ---------- handlers ----------
bot.on("text", async (ctx) => {
  const userId = ctx.from.id;
  ensureUser(userId);
  const state = userState[userId];
  const q = questions[state.step];
  if (!q) return;

  if (q.type === "text") {
    state.answers[q.key] = ctx.message.text;
    state.step++;
    saveUserState();
    await askQuestion(userId);
  }
});

bot.on("photo", async (ctx) => {
  const userId = ctx.from.id;
  ensureUser(userId);
  const state = userState[userId];
  const q = questions[state.step];
  if (!q || q.type !== "photo") return;

  const photo = ctx.message.photo?.[ctx.message.photo.length - 1];
  if (!photo) return;

  if (!state.answers[q.key]) state.answers[q.key] = [];
  if (state.answers[q.key].length >= 10) {
    await ctx.reply("⚠️ Максимум 10 фотографий!");
    return;
  }

  state.answers[q.key].push(photo.file_id);
  saveUserState();
  // небольшой ack, но не оставляем его навсегда
  const ack = await ctx.reply(`📷 Фото получено. (${state.answers[q.key].length}/10)`);
  setTimeout(() => {
    try { bot.telegram.deleteMessage(userId, ack.message_id).catch(() => {}); } catch(e) {}
  }, 2000);
});

// callback handler
bot.on("callback_query", async (ctx) => {
  const userId = ctx.from.id;
  ensureUser(userId);
  const state = userState[userId];
  const data = ctx.callbackQuery.data;
  const q = questions[state.step];

  // --- START / RESTART handled earlier by start_survey action
  if (data === "start_survey") {
    resetUser(userId);
    await ctx.answerCbQuery();
    try { await ctx.deleteMessage(); } catch (e) {}
    return askQuestion(userId);
  }

  // --- Tinder control: start / skip
  if (data === "start_tinder") {
    state.tinderStarted = true;
    state.tinderIndex = 0;
    saveUserState();
    // remove the warning's buttons but keep the warning text
    try { await ctx.editMessageReplyMarkup(null); } catch (e) {}
    await ctx.answerCbQuery();
    return askQuestion(userId); // will show first image
  }
  if (data === "skip_tinder") {
    // edit warning message to remove keyboard
    try { await ctx.editMessageReplyMarkup(null); } catch (e) {}
    state.tinderStarted = false;
    state.tinderIndex = 0;
    state.step++;
    saveUserState();
    await ctx.answerCbQuery("Референсы пропущены");
    return askQuestion(userId);
  }

  // --- base actions
  if (data === "back") {
    // Special: if current is tinder, go back inside tinder if possible
    if (q?.type === "tinder") {
      if (state.tinderIndex > 0) {
        state.tinderIndex = Math.max(0, state.tinderIndex - 1);
        // delete last shown tinder image (if any) and show previous
        try { await bot.telegram.deleteMessage(userId, state.lastTinderMsgId); } catch (e) {}
        state.lastTinderMsgId = null;
        saveUserState();
        await ctx.answerCbQuery();
        return askQuestion(userId);
      } else {
        // we're at start of tinder, go to previous question
        state.step = Math.max(0, state.step - 1);
        saveUserState();
        await ctx.answerCbQuery();
        return askQuestion(userId);
      }
    } else {
      // normal back behaviour
      state.step = Math.max(0, state.step - 1);
      // if we moved back onto replanningDetails incorrectly, adjust
      if (questions[state.step]?.key === "replanningDetails" && state.answers["replanning"] === "Нет") {
        state.step = Math.max(0, state.step - 1);
      }
      saveUserState();
      await ctx.answerCbQuery();
      return askQuestion(userId);
    }
  }

  if (data === "reset") {
    resetUser(userId);
    await ctx.answerCbQuery("Анкета сброшена");
    // Optionally delete the current message that had buttons (but not required)
    try { await ctx.deleteMessage(); } catch (e) {}
    return askQuestion(userId);
  }

  // If q is undefined (somehow), just ack
  if (!q) {
    await ctx.answerCbQuery();
    return;
  }

  // --- Multi: toggle option
  if (data.startsWith("tog::")) {
    // callback originates from same question message -> we can edit it in-place
    const [, key, idxStr] = data.split("::");
    const idx = Number(idxStr);
    const qq = findQuestionByKey(key) || q;
    const val = qq.options?.[idx];
    if (!val) {
      await ctx.answerCbQuery();
      return;
    }
    if (!state.answers[key]) state.answers[key] = [];
    const arr = state.answers[key];
    const pos = arr.indexOf(val);
    if (pos >= 0) arr.splice(pos, 1);
    else arr.push(val);
    state.answers[key] = arr;
    saveUserState();

    // rebuild keyboard with checkmarks and edit message
    const newIks = qq.options.map((opt, i) => [{
      text: arr.includes(opt) ? `✅ ${opt}` : opt,
      callback_data: `tog::${key}::${i}`
    }]);
    newIks.push([{ text: "✅ Готово", callback_data: `done::${key}` }], [{ text: "⬅️ Назад", callback_data: "back" }, { text: "🔄 Сбросить", callback_data: "reset" }]);
    try {
      await ctx.editMessageReplyMarkup({ inline_keyboard: newIks });
    } catch (e) {
      // может случиться, если сообщение удалено; просто игнорируем
    }
    await ctx.answerCbQuery(arr.includes(val) ? `Добавлено: ${val}` : `Удалено: ${val}`);
    return;
  }

  // Multi: done
  if (data.startsWith("done::")) {
    // remove inline keyboard from the question message to "закончить"
    try { await ctx.editMessageReplyMarkup(null); } catch (e) {}
    state.step++;
    saveUserState();
    await ctx.answerCbQuery("Готово");
    return askQuestion(userId);
  }

  // Single choice answer (ans::key::index)
  if (data.startsWith("ans::")) {
    const [, key, idxStr] = data.split("::");
    const idx = Number(idxStr);
    const qq = findQuestionByKey(key) || q;
    const value = qq.options?.[idx];

    // clear keyboard of that message
    try { await ctx.editMessageReplyMarkup(null); } catch (e) {}

    // save answer
    state.answers[key] = value;

    // special conditional for replanning
    if (key === "replanning" && value === "Нет") {
      if (questions[state.step + 1]?.key === "replanningDetails") {
        state.step += 2;
      } else state.step++;
    } else {
      state.step++;
    }

    saveUserState();
    await ctx.answerCbQuery(`Вы выбрали: ${value}`);
    return askQuestion(userId);
  }

  // Single done for photo/question (if user pressed done on photo question)
  // (we treat done earlier for multi, and photo done === done::<key>)
  // covered above by done:: but in case:
  if (data.startsWith("done::")) {
    try { await ctx.editMessageReplyMarkup(null); } catch (e) {}
    state.step++;
    saveUserState();
    await ctx.answerCbQuery("Готово");
    return askQuestion(userId);
  }

  // Tinder like / skip (the callback originates from the photo message)
  if (q.type === "tinder" && (data === "tinder_like" || data === "tinder_skip")) {
    const idx = state.tinderIndex || 0;
    const url = q.options[idx];
    if (data === "tinder_like") {
      if (!state.answers[q.key]) state.answers[q.key] = [];
      state.answers[q.key].push(url);
    }
    // delete the photo that had buttons (callback's message)
    try { await ctx.deleteMessage(); } catch (e) {}
    state.lastTinderMsgId = null;

    // increment index
    state.tinderIndex = idx + 1;
    // if finished, move to next question
    if (state.tinderIndex >= q.options.length) {
      state.tinderStarted = false;
      state.tinderIndex = 0;
      state.step++;
    }
    saveUserState();
    await ctx.answerCbQuery(data === "tinder_like" ? "Добавлено в избранное" : "Пропущено");
    return askQuestion(userId);
  }

  // Fallback
  await ctx.answerCbQuery();
});

// ---------- PDF generation & send (имя файла из ФИО) ----------
async function sendPDFAndFinish(userId, answers) {
  // create filename from name (sanitize)
  const rawName = (answers["name"] || "").toString().trim();
  const safeName = sanitizeFileName(rawName) || `user_${userId}`;
  const fileName = `${safeName}_anketa_${userId}_${Date.now()}.pdf`;
  const filePath = path.join(__dirname, fileName);

  const doc = new PDFDocument({ autoFirstPage: false });

  // register Montserrat if present
  const hasFont = fs.existsSync(FONT_FILE);
  if (hasFont) {
    try { doc.registerFont("mont", FONT_FILE); doc.font("mont"); } catch (e) {}
  }

  const stream = fs.createWriteStream(filePath);
  doc.pipe(stream);

  // small helper: section title + divider
  function addSectionTitle(title) {
    doc.addPage();
    if (hasFont) doc.font("mont");
    doc.fontSize(18).text(title, { align: "center" });
    const y = doc.y + 6;
    doc.moveTo(50, y).lineTo(545, y).lineWidth(1).stroke();
    doc.moveDown(1);
  }

  // helper to place an image from buffer on its own page
  async function addImageBuffer(buf) {
    const tmp = path.join(__dirname, `__tmp_${Date.now()}_${Math.random().toString(36).slice(2)}.jpg`);
    fs.writeFileSync(tmp, Buffer.from(buf));
    try {
      doc.addPage();
      if (hasFont) doc.font("mont");
      doc.image(tmp, { fit: [520, 700], align: "center", valign: "center" });
    } catch (e) {
      doc.addPage();
      if (hasFont) doc.font("mont");
      doc.fontSize(12).text("[Ошибка вставки изображения]");
    } finally {
      try { fs.unlinkSync(tmp); } catch (e) {}
    }
  }

  // Title / intro page
  doc.addPage();
  if (hasFont) doc.font("mont");
  doc.fontSize(22).text("Анкета пользователя", { align: "center", underline: true });
  doc.moveDown(1);

  // Text answers (skip photo & tinder — we'll add them as sections below)
  for (const q of questions) {
    const a = answers[q.key];
    if (a == null || (Array.isArray(a) && a.length === 0)) continue;
    if (q.type === "photo" || q.type === "tinder") continue;

    doc.addPage();
    if (hasFont) doc.font("mont");
    doc.fontSize(14).text(q.question);
    doc.moveDown(0.3);
    doc.fontSize(12).text(Array.isArray(a) ? a.join(", ") : String(a));
  }

  // Section 1: user-uploaded photos (existingObjects)
  if (Array.isArray(answers["existingObjects"]) && answers["existingObjects"].length) {
    addSectionTitle("📷 Фото, присланные пользователем");
    for (const fid of answers["existingObjects"]) {
      try {
        // get file link from telegram
        const fileLink = await bot.telegram.getFileLink(fid);
        const res = await fetch(String(fileLink));
        if (!res.ok) throw new Error("fetch fail");
        const ab = await res.arrayBuffer();
        await addImageBuffer(Buffer.from(ab));
      } catch (e) {
        doc.addPage();
        if (hasFont) doc.font("mont");
        doc.fontSize(12).text("[Ошибка загрузки изображения]");
      }
    }
  }

  // Section 2: likedImages (URLs chosen in Tinder)
  if (Array.isArray(answers["likedImages"]) && answers["likedImages"].length) {
    addSectionTitle("❤️ Выбранные изображения (референсы)");
    for (const url of answers["likedImages"]) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error("fetch fail");
        const ab = await res.arrayBuffer();
        await addImageBuffer(Buffer.from(ab));
      } catch (e) {
        doc.addPage();
        if (hasFont) doc.font("mont");
        doc.fontSize(12).text("[Ошибка загрузки изображения референса]");
      }
    }
  }

  // Final contacts page
  doc.addPage();
  if (hasFont) doc.font("mont");
  doc.fontSize(16).text("Контакты для срочной связи:", { underline: true });
  doc.moveDown(0.5);
  doc.fontSize(12).text("Арина: +7 977 858 2293");
  doc.text("Михаил: +7 964 363 0628");
  doc.moveDown(0.5);
  doc.text("Спасибо! Мы обработаем ваши ответы и свяжемся в течение двух рабочих дней.");

  doc.end();

  // wait for write finish
  await new Promise((res) => stream.on("finish", res));

  // send to admin with human-friendly filename derived from FIO
  try {
    const readStream = fs.createReadStream(filePath);
    await bot.telegram.sendDocument(ADMIN_ID, { source: readStream, filename: `${safeName}_anketa.pdf` });
  } catch (e) {
    console.error("Send PDF to admin failed:", e);
  } finally {
    try { fs.unlinkSync(filePath); } catch (e) {}
  }

  // notify user (this notification is already sent in askQuestion finish earlier in older flows,
  // but let's send a final polite message here as well)
  try {
    await bot.telegram.sendMessage(userId,
      "🎉 Супер! Мы обработаем ваши ответы и свяжемся с вами в течение двух рабочих дней!\n\n" +
      "📞 Срочная связь:\n+7 977 858 2293 (Арина)\n+7 964 363 0628 (Михаил)"
    );
  } catch (e) {}
}

// ---------- init ----------
loadUserState();
bot.launch().then(() => console.log("Bot launched"));
