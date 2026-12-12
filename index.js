require('dotenv').config();
const express = require('express');
const { google } = require('googleapis');

const app = express();
app.use(express.json());
app.use(express.urlencoded({ extended: false }));

const {
  PORT = 3000,
  VERIFY_TOKEN,
  WHATSAPP_TOKEN,
  PHONE_NUMBER_ID,
  GEMINI_API_KEY,
  GOOGLE_SHEET_ID,
  GOOGLE_SERVICE_ACCOUNT_JSON,
  CRON_SECRET,
  TELEGRAM_BOT_TOKEN,
} = process.env;

// Google Sheets client
function getSheetsClient() {
  if (!GOOGLE_SERVICE_ACCOUNT_JSON || !GOOGLE_SHEET_ID) return null;
  const credentials = JSON.parse(GOOGLE_SERVICE_ACCOUNT_JSON);
  const auth = new google.auth.GoogleAuth({
    credentials,
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  return google.sheets({ version: 'v4', auth });
}

// Fetch student row by parent phone number (last 10 digits match)
async function findStudent(phone) {
  const sheets = getSheetsClient();
  if (!sheets) return null;

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: 'Students!A2:F',
  });
  const rows = res.data.values || [];
  const clean = (p) => String(p || '').replace(/\D/g, '').slice(-10);
  const target = clean(phone);

  const idx = rows.findIndex((r) => clean(r[0]) === target);
  if (idx === -1) return null;

  const [parentPhone, name, batchTiming, feeStatus, feeAmount, absentToday] = rows[idx];
  return { rowNumber: idx + 2, parentPhone, name, batchTiming, feeStatus, feeAmount, absentToday };
}

// Mark student absent in Google Sheet
async function markStudentAbsent(rowNumber) {
  const sheets = getSheetsClient();
  if (!sheets) return;
  await sheets.spreadsheets.values.update({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: `Students!F${rowNumber}`,
    valueInputOption: 'USER_ENTERED',
    requestBody: { values: [['YES']] },
  });
}

// Fetch TuitionInfo tab as plain text for Gemini
async function getTuitionInfo() {
  const sheets = getSheetsClient();
  if (!sheets) return 'No tuition info configured.';
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: GOOGLE_SHEET_ID,
    range: 'TuitionInfo!A1:B50',
  });
  const rows = res.data.values || [];
  return rows.map((r) => r.join(': ')).join('\n');
}

// 0. Health & Privacy Policy (for Meta App Review / Publish)
app.get(['/', '/privacy'], (req, res) => {
  res.status(200).send('<h1>TuitionBot Privacy Policy</h1><p>This WhatsApp bot only uses your phone number to reply to your tuition centre queries.</p>');
});

// 1. Meta Webhook Verification (GET)
app.get('/webhook', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === VERIFY_TOKEN) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

// 2. Receive WhatsApp Messages (POST)
app.post('/webhook', async (req, res) => {
  res.sendStatus(200);

  const message = req.body.entry?.[0]?.changes?.[0]?.value?.messages?.[0];
  if (!message) return;

  const from = message.from;

  try {
    if (message.type === 'interactive') {
      const buttonId = message.interactive?.button_reply?.id;
      await handleButton(from, buttonId);
    } else if (message.type === 'text') {
      const text = message.text.body.trim();
      if (['hi', 'hello', 'menu', 'start'].includes(text.toLowerCase())) {
        await sendMenuButtons(from);
      } else {
        const aiReply = await askGemini(text);
        await sendText(from, aiReply);
      }
    }
  } catch (err) {
    console.error('Error handling message:', err.message);
  }
});

// 2b. Twilio WhatsApp Sandbox Webhook (POST)
function escapeXml(str) {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

app.post('/twilio', async (req, res) => {
  const text = String(req.body?.Body || '').trim();
  const from = String(req.body?.From || '').replace(/^whatsapp:/, '');
  let reply = '';

  try {
    const lower = text.toLowerCase();
    if (['hi', 'hello', 'menu', 'start'].includes(lower)) {
      reply = 'Welcome! How can I help you today?\n\n1. Timetable\n2. Fees\n3. Mark Absent\n\nReply with 1, 2, 3, or any question.';
    } else if (lower === '1' || lower === 'timetable') {
      reply = await resolveButtonReply(from, 'TIMETABLE');
    } else if (lower === '2' || lower === 'fees') {
      reply = await resolveButtonReply(from, 'FEES');
    } else if (lower === '3' || lower === 'mark absent' || lower === 'absent') {
      reply = await resolveButtonReply(from, 'ABSENT');
    } else {
      reply = await askGemini(text);
    }
  } catch (err) {
    console.error('Twilio error:', err.message);
    reply = 'Sorry, something went wrong. Please try again.';
  }

  res.type('text/xml').send(`<Response><Message>${escapeXml(reply)}</Message></Response>`);
});

// 2c. Telegram Bot Webhook (POST)
async function sendTelegram(chatId, text, replyMarkup) {
  if (!TELEGRAM_BOT_TOKEN) return;
  await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    }),
  });
}

app.post('/telegram', async (req, res) => {
  res.sendStatus(200);
  try {
    const cb = req.body?.callback_query;
    if (cb) {
      const chatId = cb.message?.chat?.id;
      const reply = await resolveButtonReply(String(chatId), cb.data);
      await sendTelegram(chatId, reply);
      return;
    }
    const msg = req.body?.message;
    if (!msg?.text) return;
    const chatId = msg.chat.id;
    const text = msg.text.trim();
    if (['/start', 'hi', 'hello', 'menu', 'start'].includes(text.toLowerCase())) {
      await sendTelegram(chatId, 'Welcome! How can I help you today?', {
        inline_keyboard: [
          [{ text: 'Timetable', callback_data: 'TIMETABLE' }],
          [{ text: 'Fees', callback_data: 'FEES' }],
          [{ text: 'Mark Absent', callback_data: 'ABSENT' }],
        ],
      });
    } else {
      const aiReply = await askGemini(text);
      await sendTelegram(chatId, aiReply);
    }
  } catch (err) {
    console.error('Telegram error:', err.message);
  }
});

// 3. Button Handlers (backed by Google Sheets)
async function resolveButtonReply(to, buttonId) {
  const student = await findStudent(to);
  if (!student) {
    return "We couldn't find your number in our student list. Please type your question and the teacher will help.";
  }

  if (buttonId === 'TIMETABLE') {
    return `${student.name}'s batch timing: ${student.batchTiming}`;
  }
  if (buttonId === 'FEES') {
    return `Fee status for ${student.name}: ${student.feeStatus} (Amount: ${student.feeAmount})`;
  }
  if (buttonId === 'ABSENT') {
    await markStudentAbsent(student.rowNumber);
    return `Marked ${student.name} absent for today. The teacher has been notified.`;
  }
  return 'Please choose Timetable, Fees, or Mark Absent.';
}

async function handleButton(to, buttonId) {
  const reply = await resolveButtonReply(to, buttonId);
  return sendText(to, reply);
}

// 4. Send Interactive Menu Buttons
async function sendMenuButtons(to) {
  await callWhatsAppAPI({
    messaging_product: 'whatsapp',
    to,
    type: 'interactive',
    interactive: {
      type: 'button',
      body: { text: 'Welcome! How can I help you today?' },
      action: {
        buttons: [
          { type: 'reply', reply: { id: 'TIMETABLE', title: 'Timetable' } },
          { type: 'reply', reply: { id: 'FEES', title: 'Fees' } },
          { type: 'reply', reply: { id: 'ABSENT', title: 'Mark Absent' } },
        ],
      },
    },
  });
}

// 5. Gemini AI Handler
async function askGemini(question) {
  if (!GEMINI_API_KEY) return 'AI is not configured yet. Please tap a menu button.';

  const tuitionInfo = await getTuitionInfo();
  const prompt = `You are a helpful assistant for a tuition centre.
Answer ONLY using the info below. If the answer is not there, say: "I'll ask the teacher to get back to you."
Keep your reply under 3 short lines.

Tuition Info:
${tuitionInfo}

Parent Question: ${question}`;

  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${GEMINI_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
    }
  );
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.[0]?.text || "I'll ask the teacher to get back to you.";
}

// 6. Daily Reminders Endpoint (for cron-job.org)
app.get('/send-reminders', async (req, res) => {
  if (CRON_SECRET && req.query.secret !== CRON_SECRET) {
    return res.sendStatus(403);
  }

  const sheets = getSheetsClient();
  if (!sheets) return res.status(500).json({ error: 'Google Sheets not configured' });

  try {
    const sheetRes = await sheets.spreadsheets.values.get({
      spreadsheetId: GOOGLE_SHEET_ID,
      range: 'Students!A2:F',
    });
    const rows = sheetRes.data.values || [];
    let sent = 0;

    for (const row of rows) {
      const [parentPhone, name, , feeStatus, feeAmount] = row;
      if (parentPhone && ['due', 'pending'].includes(String(feeStatus || '').toLowerCase())) {
        await sendTemplate(parentPhone, 'fee_reminder', [name, feeAmount]);
        sent++;
      }
    }

    res.json({ ok: true, remindersSent: sent });
  } catch (err) {
    console.error('Reminder error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// 7. Send Plain Text & Templates via Meta Cloud API
async function sendTemplate(to, templateName, params = []) {
  await callWhatsAppAPI({
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: templateName,
      language: { code: 'en' },
      components: params.length
        ? [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text: String(text) })) }]
        : [],
    },
  });
}

async function sendText(to, body) {
  await callWhatsAppAPI({
    messaging_product: 'whatsapp',
    to,
    type: 'text',
    text: { body },
  });
}

async function callWhatsAppAPI(payload) {
  const res = await fetch(`https://graph.facebook.com/v21.0/${PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${WHATSAPP_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });
  if (!res.ok) {
    const err = await res.text();
    console.error('WhatsApp API error:', err);
  }
}

app.listen(PORT, () => console.log(`Bot running on port ${PORT}`));
